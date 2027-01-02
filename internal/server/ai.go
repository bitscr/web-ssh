package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"html/template"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/bitscr/web-ssh/assets"
	"github.com/bitscr/web-ssh/internal/sshx"
)

const (
	aiLifetime = 30 * time.Minute
	maxAILinks = 4 // Each link can run one independent command on this transport.
	aiLinkGone = "AI 协作链接无效、已过期或底层连接已断开。请停止重试，联系终端所有者。"
)

var aiPage = template.Must(template.ParseFS(assets.FS, "ai.html"))

// Only the verified transport and its quota slot are shared. Each invitation
// has its own owner cookie, pairing, command, results and expiry.
type aiLease struct {
	links    map[int]*aiLink
	detached bool // PTY ended; the owner can still review existing links via HTTPS
}

// Called under reg.mu. An expired link with work in flight still occupies its
// slot until the command returns. Keep the transport while any slot needs it.
func (lease *aiLease) retainActive(now time.Time) bool {
	for slot, l := range lease.links {
		if !now.Before(l.expires) && !l.running() {
			delete(lease.links, slot)
		}
	}
	return len(lease.links) != 0
}

// One paired client per link. The public link, pairing code and result
// receipt never authorize shell access.
type aiLink struct {
	id            string
	session       *sshx.Session
	expires       time.Time
	limit         time.Time
	managerID     string
	managerDigest [sha256.Size]byte
	checks        bool
	pairMode      bool
	keyDigest     [sha256.Size]byte // only the client keeps the actual bearer key
	granted       bool
	pairCode      string // pending until independently confirmed by the owner
	nextCheck     time.Time
	job, previous *aiJob
	changed       chan struct{} // waiters for the current approval or command, under reg.mu
}

type aiJob struct {
	Pairing bool                 `json:"pairing,omitempty"`
	Receipt string               `json:"receipt"`
	Command string               `json:"command"`
	State   string               `json:"state"`
	Result  *sshx.ReviewedResult `json:"result,omitempty"`
}

func (l *aiLink) running() bool { return l.job != nil && l.job.State == "running" }

func (l *aiLink) active() bool { return l != nil && time.Now().Before(l.expires) }

func (l *aiLink) paired() bool { return l.pairMode && l.granted }

func (l *aiLink) notify() {
	if l.changed != nil {
		close(l.changed)
		l.changed = nil
	}
}

func (reg *Registry) aiRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/ai/manage", reg.manageAI)
	mux.HandleFunc("GET /ai/{link}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Robots-Tag", "noindex, nofollow, noarchive")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		reg.mu.RLock()
		link := reg.findAI(r.PathValue("link"))
		reg.mu.RUnlock()
		if link == nil {
			http.Error(w, aiLinkGone, http.StatusGone)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_ = aiPage.Execute(w, struct{ Checks, PairMode, TTYD bool }{link.checks, link.pairMode, link.session.Spec.AuthType == "ttyd"})
	})
	mux.HandleFunc("POST /ai/{link}", func(w http.ResponseWriter, r *http.Request) {
		var req map[string]string
		if !decodeAI(w, r, &req) {
			return
		}
		// Keep the immediate receipt API for clients that do not opt in.
		var wait time.Duration
		if value, ok := strings.CutPrefix(r.Header.Get("Prefer"), "wait="); ok {
			if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
				seconds = min(seconds, 5)
				wait = time.Duration(seconds) * time.Second
				w.Header().Set("Preference-Applied", "wait="+strconv.Itoa(seconds))
			}
		}
		status, body := reg.aiGuest(r, req, wait)
		writeJSON(w, status, body)
	})
	mux.HandleFunc("POST /api/ai", func(w http.ResponseWriter, r *http.Request) {
		var req aiDecision
		if !decodeAI(w, r, &req) {
			return
		}
		status, body := reg.aiOwner(w, r, req)
		writeJSON(w, status, body)
	})
}

func decodeAI(w http.ResponseWriter, r *http.Request, dst any) bool {
	if origin := r.Header.Get("Origin"); origin != "" {
		if host, err := parseOrigin(origin); err != nil || host != r.Host {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "不允许跨站请求"})
			return false
		}
	}
	if typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || typ != "application/json" {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "请使用 application/json"})
		return false
	}
	return decodeRequest(w, r, 8<<10, dst)
}

// Caller holds reg.mu. At most MaxSessions * maxAILinks invitations.
func (reg *Registry) findAI(id string) *aiLink {
	for _, lease := range reg.assists {
		for _, l := range lease.links {
			if l.id == id && l.active() {
				return l
			}
		}
	}
	return nil
}

func aiError(status int, msg string) (int, any) {
	return status, map[string]string{"error": msg}
}

func (reg *Registry) aiGuest(r *http.Request, req map[string]string, wait time.Duration) (int, any) {
	id := r.PathValue("link")
	reg.mu.Lock()
	defer reg.mu.Unlock()
	l := reg.findAI(id)
	if l == nil {
		return aiError(http.StatusGone, aiLinkGone)
	}
	// Subscribe before unlocking so even a very short exec cannot race the
	// waiter. Disconnecting the HTTP client never cancels or replays the job.
	reply := func(job *aiJob, status int) (int, any) {
		if wait > 0 && (job.State == "pending" || job.State == "running") {
			if l.changed == nil {
				l.changed = make(chan struct{})
			}
			changed := l.changed
			reg.mu.Unlock()
			select {
			case <-changed:
			case <-time.After(wait):
			case <-r.Context().Done():
			}
			reg.mu.Lock()
			if reg.findAI(id) != l {
				return aiError(http.StatusGone, aiLinkGone)
			}
		}
		if job.State == "done" {
			status = http.StatusOK
		}
		return status, *job
	}
	if receipt, ok := req["receipt"]; ok {
		if len(req) != 1 {
			return aiError(http.StatusBadRequest, "查询时请只提供 receipt")
		}
		// Keep the last result readable if another proposal arrives before
		// the submitting agent has had time to collect its response.
		for _, job := range []*aiJob{l.job, l.previous} {
			if job != nil && job.Receipt == receipt {
				return reply(job, http.StatusOK)
			}
		}
		return aiError(http.StatusNotFound, "回执无效或已被后续请求替换")
	}
	if req["pair"] == "request" && len(req) == 1 {
		if !l.pairMode {
			return aiError(http.StatusForbidden, "此链接未启用会话配对")
		}
		if l.granted || l.pairCode != "" {
			return aiError(http.StatusConflict, "已有配对申请或已完成配对")
		}
		key := sshx.NewToken()
		l.keyDigest = sha256.Sum256([]byte(key))
		l.pairCode = strings.ToUpper(sshx.NewToken()[:8])
		l.previous = l.job
		l.job = &aiJob{Pairing: true, Receipt: sshx.NewToken(), State: "pending"}
		// The receipt can be polled but cannot be exchanged for the key again.
		return http.StatusAccepted, map[string]any{"pairing": true, "state": l.job.State, "receipt": l.job.Receipt, "pairCode": l.pairCode, "clientKey": key}
	}
	if l.pairMode {
		presented := sha256.Sum256([]byte(req["clientKey"]))
		if !l.paired() || subtle.ConstantTimeCompare(l.keyDigest[:], presented[:]) != 1 {
			return aiError(http.StatusForbidden, "需要已获授权的配对客户端")
		}
		if len(req) != 2 {
			return aiError(http.StatusBadRequest, "只提供 command 和 clientKey")
		}
	} else if len(req) != 1 {
		return aiError(http.StatusBadRequest, "只提供 command 或 receipt 之一")
	}
	command := req["command"]
	if len(command) > 2048 || strings.TrimSpace(command) == "" || strings.IndexFunc(command, func(r rune) bool { return !unicode.IsPrint(r) }) >= 0 {
		return aiError(http.StatusBadRequest, "请提交 1 至 2048 字节的单行可打印命令")
	}
	if l.job != nil && (l.job.State == "pending" || l.running()) {
		return aiError(http.StatusConflict, "上一条命令仍在等待审批或执行中")
	}
	// Exact bytes only: no prefixes, additional arguments or shell expansion.
	check := l.checks && (command == "uptime" || command == "free -h" || command == "df -h /")
	if check && time.Now().Before(l.nextCheck) {
		return aiError(http.StatusTooManyRequests, "只读检查间隔至少 2 秒")
	}
	l.previous = l.job
	l.job = &aiJob{Receipt: sshx.NewToken(), Command: command, State: "pending"}
	if check || l.paired() {
		if check {
			l.nextCheck = time.Now().Add(2 * time.Second)
		}
		reg.startAI(l)
		return reply(l.job, http.StatusAccepted)
	}
	// Return the receipt immediately when human approval is still required.
	return http.StatusAccepted, *l.job
}

type aiDecision struct {
	Token          string    `json:"token"`
	ReviewKey      string    `json:"reviewKey"`
	Action         string    `json:"action"`
	Slot           int       `json:"slot"`
	Link           string    `json:"link"`
	Receipt        string    `json:"receipt"`
	Checks         bool      `json:"checks"`
	PairMode       bool      `json:"pairMode"`
	PairCode       string    `json:"pairCode"`
	ExpectedExpiry time.Time `json:"expectedExpiry"`
}

func (reg *Registry) aiOwner(w http.ResponseWriter, r *http.Request, req aiDecision) (int, any) {
	reg.mu.Lock()
	defer reg.mu.Unlock()
	s := reg.m[req.Token]
	if s == nil && req.Action != "create" {
		return aiError(http.StatusGone, "AI 协作链接已失效")
	}
	if s == nil || req.ReviewKey == "" || s.ReviewKey != req.ReviewKey || !s.HasAttached() {
		return aiError(http.StatusForbidden, "请在原终端连接后操作")
	}
	lease := reg.assists[req.Token]
	var l *aiLink
	if lease != nil {
		l = lease.links[req.Slot]
	}
	if req.Action == "create" {
		if req.Slot < 0 || req.Slot >= maxAILinks {
			return aiError(http.StatusBadRequest, "超出当前终端的协作链接数量上限")
		}
		if req.Checks && req.PairMode {
			return aiError(http.StatusBadRequest, "请选择一种授权方式")
		}
		// Retrying a create recovers only that slot. All other owner actions
		// also require the exact link ID, even after a slot has been reused.
		if !l.active() {
			if (lease != nil && lease.detached) || (l != nil && l.running()) {
				return aiError(http.StatusConflict, "上个协作已结束或正在收尾，请稍后在连接中的终端创建")
			}
			s.Touch()
			now := time.Now()
			limit := now.Add(3 * time.Hour)
			if s.MaxLifetime > 0 {
				limit = s.AliveStart().Add(s.MaxLifetime)
			}
			if !limit.After(now) {
				return aiError(http.StatusGone, "终端已过期")
			}
			l = &aiLink{id: sshx.NewToken(), session: s, limit: limit, expires: now, checks: req.Checks, pairMode: req.PairMode, managerID: sshx.NewToken()[:16]}
			l.expires = l.nextExpiry()
			if lease == nil {
				lease = &aiLease{links: make(map[int]*aiLink)}
				reg.assists[req.Token] = lease
			}
			lease.links[req.Slot] = l
		}
	} else if !l.active() || l.id != req.Link {
		return aiError(http.StatusGone, "AI 协作链接已失效")
	}
	switch req.Action {
	case "create":
		l.issueManager(w, r)
	case "status":
	case "extend":
		if msg := l.extend(req.ExpectedExpiry); msg != "" {
			return aiError(http.StatusConflict, msg)
		}
	case "revoke":
		reg.revokeAI(w, r, l)
		return http.StatusOK, map[string]bool{"revoked": true}
	case "approve", "reject", "grant":
		if status, msg := reg.reviewAI(l, req.Action, req.Receipt, req.PairCode); msg != "" {
			return aiError(status, msg)
		}
	default:
		return aiError(http.StatusBadRequest, "未知操作")
	}
	body := map[string]any{"link": l.id, "expires": l.expires, "nextExpiry": l.nextExpiry(), "serverTime": time.Now(), "checks": l.checks, "pairMode": l.pairMode, "paired": l.paired()}
	body["managerID"] = l.managerID
	body["maxLinks"] = maxAILinks
	// In session mode the owner reviews the pairing, not the client's commands.
	if l.job != nil && (!l.pairMode || l.job.Pairing) {
		body["job"] = *l.job
	}
	return http.StatusOK, body
}

// Both owner views authenticate the link first, then decide on the exact
// pending request under reg.mu. Neither can supply a replacement command.
func (reg *Registry) reviewAI(l *aiLink, action, receipt, pairCode string) (int, string) {
	job := l.job
	if job == nil || job.State != "pending" || job.Receipt != receipt {
		return http.StatusConflict, "请求已变化，请重新核对"
	}
	switch action {
	case "reject":
		job.State = "rejected"
		if job.Pairing {
			l.keyDigest, l.pairCode = [sha256.Size]byte{}, ""
		}
	case "grant":
		if !job.Pairing {
			return http.StatusBadRequest, "普通命令不能授予会话权限"
		}
		if !l.pairMode || l.pairCode == "" || l.pairCode != pairCode {
			return http.StatusConflict, "配对码不匹配，未授权"
		}
		job.State, l.pairCode, l.granted = "paired", "", true
	case "approve":
		if job.Pairing {
			return http.StatusBadRequest, "配对申请必须单独授权"
		}
		reg.startAI(l)
	}
	l.notify()
	return http.StatusOK, ""
}

// Commit exactly the approved proposal under reg.mu, then run independently
// of the HTTP request and WebSocket. Never hold reg.mu during SSH I/O.
func (reg *Registry) startAI(l *aiLink) {
	job := l.job
	job.State = "running"
	go func() {
		result := l.session.RunReviewed(job.Command)
		reg.mu.Lock()
		defer reg.mu.Unlock()
		job.State, job.Result = "done", &result
		l.notify()
		if !l.active() {
			reg.finishAI(l.session.Token)
		}
	}()
}

// Called with reg.mu held. Only the last link can release a detached transport.
func (reg *Registry) finishAI(token string) {
	lease := reg.assists[token]
	if lease == nil || lease.retainActive(time.Now()) {
		return
	}
	if lease.detached {
		go reg.Remove(token)
	} else {
		delete(reg.assists, token)
	}
}
