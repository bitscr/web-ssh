package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"net"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/bitscr/web-ssh/internal/sshx"
)

func (l *aiLink) nextExpiry() time.Time {
	next := l.expires.Add(aiLifetime)
	if next.After(l.limit) {
		return l.limit
	}
	return next
}

// Compare the exact timestamp last displayed by the owner. Retrying a lost
// response or clicking from two tabs cannot accidentally grant two renewals.
func (l *aiLink) extend(expected time.Time) string {
	if !expected.Equal(l.expires) {
		return "到期时间已变化，请刷新核对"
	}
	if !l.expires.Before(l.limit) {
		return "已到原终端会话的最长有效期"
	}
	l.expires = l.nextExpiry()
	return ""
}

// Per-link owner capability for lease management and pending reviews.
// It is never sent to the guest page or terminal API.
func (l *aiLink) managerCookie(r *http.Request) *http.Cookie {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	local := host == "localhost" || host == "127.0.0.1" || host == "::1"
	return &http.Cookie{Name: "webssh_ai_" + l.managerID, Path: "/api/ai/manage", HttpOnly: true, Secure: !local || r.TLS != nil, SameSite: http.SameSiteStrictMode}
}

func (l *aiLink) issueManager(w http.ResponseWriter, r *http.Request) {
	c := l.managerCookie(r)
	c.Value = sshx.NewToken()
	c.MaxAge = int(time.Until(l.limit)/time.Second) + 1
	l.managerDigest = sha256.Sum256([]byte(c.Value))
	http.SetCookie(w, c)
}

func (reg *Registry) revokeAI(w http.ResponseWriter, r *http.Request, l *aiLink) {
	c := l.managerCookie(r)
	c.MaxAge = -1
	http.SetCookie(w, c)
	// An already approved operation cannot be rolled back. Its quota slot
	// remains reserved until completion, but no new access is allowed.
	l.expires = time.Time{}
	l.granted, l.pairCode, l.keyDigest = false, "", [sha256.Size]byte{}
	l.managerDigest = [sha256.Size]byte{}
	l.notify()
	reg.finishAI(l.session.Token)
}

type managedAI struct {
	ID         string    `json:"id"`
	Target     string    `json:"target"`
	Mode       string    `json:"mode"`
	Expires    time.Time `json:"expires"`
	NextExpiry time.Time `json:"nextExpiry"`
	Pending    *aiJob    `json:"pending,omitempty"`
}

func (l *aiLink) summary() managedAI {
	s := l.session.Spec
	port := s.Port
	if port == 0 {
		port = 22
	}
	mode := "逐条审批"
	switch {
	case l.paired():
		mode = "已授权 · 当前账号全部权限"
	case l.pairMode:
		mode = "等待 AI 申请配对"
	case l.checks:
		mode = "已预批只读检查"
	}
	target := s.User + "@" + net.JoinHostPort(s.Host, strconv.Itoa(port))
	if s.AuthType == "ttyd" {
		target = "ttyd · " + s.Host
	}
	row := managedAI{ID: l.managerID, Target: target, Mode: mode, Expires: l.expires, NextExpiry: l.nextExpiry()}
	if job := l.job; job != nil && job.State == "pending" {
		// Snapshot before unlocking; never send execution results or history.
		pending := *job
		row.Pending = &pending
		if job.Pairing {
			row.Mode = "配对待审批"
		}
	}
	return row
}

func (reg *Registry) manageAI(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Action         string    `json:"action"`
		ID             string    `json:"id"`
		Receipt        string    `json:"receipt"`
		PairCode       string    `json:"pairCode"`
		ExpectedExpiry time.Time `json:"expectedExpiry"`
	}
	if !decodeAI(w, r, &req) {
		return
	}
	review := req.Action == "approve" || req.Action == "reject" || req.Action == "grant"
	allowed := req.Action == "list" || req.Action == "extend" || req.Action == "revoke" || (review && req.Receipt != "")
	if r.Header.Get("X-WebSSH-Manage") != "1" || !allowed {
		writeJSON(w, 403, map[string]string{"error": "管理请求无效"})
		return
	}
	keys := make(map[string][sha256.Size]byte)
	for _, c := range r.Cookies() {
		keys[c.Name] = sha256.Sum256([]byte(c.Value))
	}
	list := make([]managedAI, 0)
	found := false
	status, problem := http.StatusConflict, ""
	reg.mu.Lock()
	for _, lease := range reg.assists {
		for _, l := range lease.links {
			if !l.active() {
				continue
			}
			key, ok := keys["webssh_ai_"+l.managerID]
			if !ok || subtle.ConstantTimeCompare(l.managerDigest[:], key[:]) != 1 {
				continue
			}
			if req.ID == l.managerID {
				found = true
				switch {
				case review:
					status, problem = reg.reviewAI(l, req.Action, req.Receipt, req.PairCode)
				case req.Action == "extend":
					problem = l.extend(req.ExpectedExpiry)
				case req.Action == "revoke":
					reg.revokeAI(w, r, l)
					continue
				}
			}
			list = append(list, l.summary())
		}
	}
	reg.mu.Unlock()
	if req.Action != "list" && !found {
		writeJSON(w, 410, map[string]string{"error": "链接已失效或不是此浏览器创建的"})
		return
	}
	if problem != "" {
		writeJSON(w, status, map[string]string{"error": problem})
		return
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Expires.Before(list[j].Expires) })
	writeJSON(w, 200, map[string]any{"links": list, "serverTime": time.Now()})
}
