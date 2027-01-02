// Package server 提供 HTTP 路由、会话注册表和 WebSocket 泵。
// 设计取向:无状态 API(连接凭据只存在于内存,会话结束后即失)、
// 同源校验(防 CSWSH)、认证前核对主机指纹、空闲+总寿命双超时。
package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/bitscr/web-ssh/assets"
	"github.com/bitscr/web-ssh/internal/sshx"
)

// Config 服务配置。
type Config struct {
	IdleTimeout time.Duration
	MaxLifetime time.Duration
	// MaxSessions limits the number of concurrently active terminal SSH
	// sessions. A gateway must have a hard ceiling here: otherwise a public
	// endpoint can be exhausted simply by opening connections and never
	// attaching a WebSocket.
	MaxSessions int
}

const defaultMaxSessions = 64

// ErrSessionLimit is returned before dialing when the gateway has no free
// terminal-session slot left.
var ErrSessionLimit = errors.New("网关 SSH 会话数已达上限")

// ErrRegistryClosed prevents a connection that finishes dialing during
// shutdown from being inserted into a registry that is no longer reaped.
var ErrRegistryClosed = errors.New("网关会话注册表已关闭")

// Registry 活跃 SSH 会话注册表。
type Registry struct {
	cfg          Config
	mu           sync.RWMutex
	m            map[string]*sshx.Session
	assists      map[string]*aiLease // keyed by terminal token, guarded by mu
	done         chan struct{}
	wg           sync.WaitGroup
	shutdownOnce sync.Once
	slots        chan struct{}
}

// NewRegistry 创建注册表并启动巡检协程(空闲/总寿命到期即回收)。
func NewRegistry(cfg Config) *Registry {
	maxSessions := cfg.MaxSessions
	if maxSessions <= 0 {
		maxSessions = defaultMaxSessions
	}
	r := &Registry{
		cfg:     cfg,
		m:       make(map[string]*sshx.Session),
		assists: make(map[string]*aiLease),
		done:    make(chan struct{}),
		slots:   make(chan struct{}, maxSessions),
	}
	r.wg.Add(1)
	go r.reaper()
	return r
}

// Create 按 spec 拨号,注册并返回会话。
func (r *Registry) Create(spec sshx.ConnSpec) (*sshx.Session, error) {
	select {
	case <-r.done:
		return nil, ErrRegistryClosed
	default:
	}
	select {
	case r.slots <- struct{}{}:
		// Reserve before dialing. SSH handshakes are expensive and must not
		// allow an attacker to create an unbounded number of in-flight dials.
	default:
		return nil, ErrSessionLimit
	}
	s, err := sshx.Dial(spec, r.cfg.IdleTimeout, r.cfg.MaxLifetime)
	if err != nil {
		<-r.slots
		return nil, err
	}
	r.mu.Lock()
	select {
	case <-r.done:
		r.mu.Unlock()
		s.Close()
		<-r.slots
		return nil, ErrRegistryClosed
	default:
		r.m[s.Token] = s
		r.mu.Unlock()
		if s.Client != nil {
			// A browser or PTY may leave a live AI lease behind. The loss of
			// the underlying SSH transport invalidates every link on it.
			go func() {
				_ = s.Client.Wait()
				r.Remove(s.Token)
			}()
		}
		return s, nil
	}
}

// Get 按令牌取会话。
func (r *Registry) Get(token string) (*sshx.Session, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if lease := r.assists[token]; lease != nil && lease.detached {
		return nil, false // the leased transport is not a resumable PTY
	}
	s, ok := r.m[token]
	return s, ok
}

// Remove 删除会话(幂等)。
func (r *Registry) Remove(token string) {
	r.release(token, false)
}

// Losing a browser WebSocket only ends the PTY while any AI invitation or
// in-flight command needs the verified transport (and its single quota slot).
func (r *Registry) release(token string, endPTY bool) {
	r.mu.Lock()
	s, ok := r.m[token]
	if lease := r.assists[token]; endPTY && ok && lease != nil && lease.retainActive(time.Now()) {
		lease.detached = true
		r.mu.Unlock()
		s.CloseTerminal()
		return
	}
	if ok {
		delete(r.m, token)
		delete(r.assists, token)
	}
	r.mu.Unlock()
	if ok {
		s.Close()
		<-r.slots
	}
}

// Shutdown 停止巡检并清理所有会话。
func (r *Registry) Shutdown() {
	r.shutdownOnce.Do(func() {
		close(r.done)
		r.wg.Wait()
		r.mu.Lock()
		clear(r.assists)
		for t, s := range r.m {
			delete(r.m, t)
			s.Close()
			<-r.slots
		}
		r.mu.Unlock()
	})
}

func (r *Registry) reaper() {
	defer r.wg.Done()
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-r.done:
			return
		case now := <-tick.C:
			r.reapAt(now)
		}
	}
}

func (r *Registry) reapAt(now time.Time) {
	var stale []*sshx.Session
	r.mu.Lock()
	for t, s := range r.m {
		lease := r.assists[t]
		leased := lease != nil && lease.retainActive(now)
		if lease != nil && !leased {
			delete(r.assists, t)
		}
		// A lease outlives normal terminal idleness, never the SSH lifetime.
		idle := s.IdleTimeout > 0 && s.IdleFor() >= s.IdleTimeout
		orphan := lease != nil && lease.detached
		if s.AwaitingAttach(now) || (!leased && (idle || orphan)) ||
			(s.MaxLifetime > 0 && now.Sub(s.AliveStart()) >= s.MaxLifetime) {
			// Drop the registration atomically with the expiry decision. A
			// concurrent renewal cannot succeed on a transport about to close.
			delete(r.m, t)
			delete(r.assists, t)
			stale = append(stale, s)
		}
	}
	r.mu.Unlock()
	for _, s := range stale {
		log.Printf("[reap] closing idle/expired session %s", shortToken(s.Token))
		s.Close()
		<-r.slots
	}
}

// HTTP 层 ----------------------------------------------------------------

var baseUpgrader = websocket.Upgrader{
	HandshakeTimeout: 10 * time.Second,
	ReadBufferSize:   4096,
	WriteBufferSize:  65536,
	CheckOrigin: func(r *http.Request) bool {
		// 严格同源:浏览器必须带 Origin 且与 Host 一致;非浏览器(无 Origin)允许。
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		u, err := parseOrigin(origin)
		if err != nil {
			return false
		}
		return u == r.Host
	},
}

// parseOrigin 提取 Origin 的 host[:port],与请求 Host 精确比较。
func parseOrigin(o string) (string, error) {
	if !strings.HasPrefix(o, "http://") && !strings.HasPrefix(o, "https://") {
		return "", errors.New("bad origin scheme")
	}
	rest := o[strings.Index(o, "//")+2:]
	host := rest
	if i := strings.IndexAny(rest, "/?"); i >= 0 {
		host = rest[:i]
	}
	if host == "" {
		return "", errors.New("empty origin host")
	}
	return host, nil
}

const defaultMaxConcurrentRequests = 128

// LimitRequests bounds all in-flight HTTP/WebSocket handlers. WebSocket
// requests intentionally hold a slot for their lifetime; this prevents a
// public gateway from being exhausted by a flood of half-open workspaces.
func LimitRequests(next http.Handler, max int) http.Handler {
	if max <= 0 {
		max = defaultMaxConcurrentRequests
	}
	sem := make(chan struct{}, max)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": "网关请求数已达上限,请稍后重试"})
			return
		}
		if next != nil {
			next.ServeHTTP(w, r)
		}
	})
}

// Handler 组装全部路由。
func Handler(reg *Registry, fileReg *FileRegistry, version string, checkOrigin bool) http.Handler {
	upgrader := baseUpgrader
	if !checkOrigin {
		upgrader.CheckOrigin = nil
	} // 使用 gorilla 默认同源校验
	mux := http.NewServeMux()

	// 静态资源(单二进制 embed):带 ?v= 的资源 gzip 压缩 + 7 天缓存,
	// 不带版本参数的保持 no-store。
	assetsFS, _ := fs.Sub(assets.FS, ".")
	mux.Handle("GET /assets/", http.StripPrefix("/assets/",
		staticHandler(http.FileServer(http.FS(assetsFS)))))

	// SFTP 文件浏览器 API
	fileAPI := NewFileAPI(fileReg)
	fileAPI.Routes(mux)
	reg.aiRoutes(mux)
	mux.HandleFunc("POST /api/session/close", closeSession(reg.Remove))
	mux.HandleFunc("POST /api/sftp/close", closeSession(fileReg.Remove))

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		// 单页首页
		b, err := assets.FS.ReadFile("index.html")
		if err != nil {
			http.Error(w, "index.html missing", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		// 首页带版本号引用静态资源,HTML 本身必须每次回源,否则用户会卡在旧版本上
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(b)
	})

	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"ok":true,"version":%q}`, version)
	})

	// GET /api/session:快捷链接入口。?host=&user=&port=&pass=b64&cmd=
	// 密码 base64 编码(防肉眼),与 eooce/webssh 快捷链接语义一致。
	mux.HandleFunc("GET /api/session", func(w http.ResponseWriter, r *http.Request) {
		q, parseErr := url.ParseQuery(r.URL.RawQuery)
		if parseErr != nil || len(q["fp"]) > 1 || (q.Has("fp") && q.Get("fp") == "") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "快捷链接参数或主机指纹无效"})
			return
		}
		host := q.Get("host")
		user := q.Get("user")
		if host == "" || user == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "快捷链接缺少 host 或 user 参数"})
			return
		}
		port := 22
		if q.Get("port") != "" {
			n, err := strconv.Atoi(q.Get("port"))
			if err != nil || n < 1 || n > 65535 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "端口无效"})
				return
			}
			port = n
		}
		pass, hasPass := q["pass"]
		if !hasPass {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "快捷链接需要 host/user/pass 参数"})
			return
		}
		passValue := ""
		if len(pass) > 0 {
			passValue = pass[0]
		}
		if passValue != "" {
			// base64 解码
			if b, err := base64.StdEncoding.DecodeString(passValue); err == nil {
				passValue = string(b)
			}
		}
		spec := sshx.ConnSpec{
			Name:        q.Get("name"),
			Host:        host,
			Port:        port,
			User:        user,
			AuthType:    "password",
			Password:    passValue,
			Fingerprint: q.Get("fp"),
			Command:     q.Get("cmd"),
		}
		s, err := reg.Create(spec)
		if err != nil {
			writeJSON(w, sessionErrorStatus(err, http.StatusUnprocessableEntity), sessionErrorBody("SSH 连接失败: ", err))
			return
		}
		log.Printf("[session] created(link) %s host=%s user=%s fp=%s", s.Token[:8], s.Spec.Host, s.Spec.User, s.Fingerprint)
		writeJSON(w, http.StatusOK, map[string]any{
			"token":       s.Token,
			"fingerprint": s.Fingerprint,
			"host":        s.Spec.Host,
			"user":        s.Spec.User,
		})
	})

	// POST /api/session:创建 SSH 或 ttyd 会话。凭据只在请求体内,不落 URL、不落盘。
	mux.HandleFunc("POST /api/session", func(w http.ResponseWriter, r *http.Request) {
		var spec sshx.ConnSpec
		if !decodeRequest(w, r, 1<<20, &spec) {
			return
		}
		kind := "SSH"
		if spec.AuthType == "ttyd" {
			kind = "ttyd"
			if spec.Host == "" || spec.Port != 0 || spec.PrivateKey != "" || spec.Passphrase != "" || spec.Fingerprint != "" || spec.Command != "" {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "ttyd 只接受页面地址和可选的 Basic 用户名、密码"})
				return
			}
		} else if !validConnSpec(spec) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "host/user 不能为空，或认证方式/私钥无效"})
			return
		}
		s, err := reg.Create(spec)
		if err != nil {
			writeJSON(w, sessionErrorStatus(err, http.StatusUnprocessableEntity), sessionErrorBody(kind+" 连接失败: ", err))
			return
		}
		if kind == "ttyd" {
			log.Printf("[session] created ttyd %s", s.Token[:8])
		} else {
			log.Printf("[session] created %s host=%s user=%s fp=%s", s.Token[:8], s.Spec.Host, s.Spec.User, s.Fingerprint)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"transport":   kind,
			"reviewKey":   s.ReviewKey,
			"token":       s.Token,
			"fingerprint": s.Fingerprint,
			"host":        s.Spec.Host,
			"user":        s.Spec.User,
		})
	})

	// GET /ws/term?token=  :WebSocket 终端泵。二进制帧=输入,文本帧=控制。
	mux.HandleFunc("GET /ws/term", func(w http.ResponseWriter, r *http.Request) {
		token := r.URL.Query().Get("token")
		if token == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing token"})
			return
		}
		s, ok := reg.Get(token)
		if !ok || s == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "会话不存在或已过期"})
			return
		}
		if !s.TryAttach() {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "终端已连接或已关闭"})
			return
		}
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			reg.Remove(token)
			return
		}
		log.Printf("[term] attach %s", token[:8])
		Pump(ws, s, reg)
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The embedded workbench is also served under /assets/. Protect both
		// entry points from framing and never send shortcut URLs as referrers.
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
		w.Header().Set("Referrer-Policy", "strict-origin")
		mux.ServeHTTP(w, r)
	})
}

func validConnSpec(spec sshx.ConnSpec) bool {
	if strings.TrimSpace(spec.Host) == "" || strings.TrimSpace(spec.User) == "" || spec.Port < 0 || spec.Port > 65535 {
		return false
	}
	switch spec.AuthType {
	case "", "password":
		return true // 空密码是有效的密码认证凭据。
	case "key":
		return spec.PrivateKey != ""
	default:
		return false
	}
}

func sessionErrorBody(prefix string, err error) map[string]any {
	body := map[string]any{"error": prefix + err.Error()}
	var required *sshx.HostKeyRequired
	if errors.As(err, &required) && required != nil && required.Fingerprint != "" {
		body["fingerprint"] = required.Fingerprint
	}
	return body
}

func sessionErrorStatus(err error, fallback int) int {
	var required *sshx.HostKeyRequired
	if errors.As(err, &required) && required != nil {
		return http.StatusPreconditionRequired
	}
	if errors.Is(err, ErrSessionLimit) {
		return http.StatusTooManyRequests
	}
	if errors.Is(err, ErrRegistryClosed) {
		return http.StatusServiceUnavailable
	}
	return fallback
}

// encoding/json normally accepts duplicate (even case-insensitive) keys and
// treats null as an absent string. Never let those semantics select a pin.
func validatePinField(data []byte) error {
	d := json.NewDecoder(bytes.NewReader(data))
	first, err := d.Token()
	if err != nil || first != json.Delim('{') {
		return errors.New("连接参数必须是 JSON 对象")
	}
	found := false
	for d.More() {
		key, err := d.Token()
		if err != nil {
			return err
		}
		var raw json.RawMessage
		if err := d.Decode(&raw); err != nil {
			return err
		}
		field, ok := key.(string)
		if !ok {
			return errors.New("连接参数字段无效")
		}
		if strings.EqualFold(field, "fingerprint") {
			if found || len(raw) == 0 || raw[0] != '"' {
				return errors.New("主机指纹重复或非字符串")
			}
			found = true
		}
	}
	return nil
}

// Read the entire bounded body, including trailing data after the first JSON value.
func decodeRequest(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(30 * time.Second))
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if _, ok := dst.(*sshx.ConnSpec); ok && err == nil {
		err = validatePinField(data)
	}
	if err == nil {
		err = json.Unmarshal(data, dst)
	}
	if err == nil {
		return true
	}
	writeBodyError(w, err)
	return false
}

func writeBodyError(w http.ResponseWriter, err error) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) || errors.Is(err, sshx.ErrSizeLimit) {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "请求或文件超过大小限制"})
		return
	}
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
}

func closeSession(remove func(string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Token string `json:"token"`
		}
		if !decodeRequest(w, r, 1024, &req) {
			return
		}
		if req.Token == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "缺少会话令牌"})
			return
		}
		remove(req.Token)
		w.WriteHeader(http.StatusNoContent)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// IntEnv 读取环境整数,非法时回退默认值。
func IntEnv(key string, def int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}
