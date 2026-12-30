// Package ttyd adapts the upstream ttyd web terminal protocol. Only the gateway
// talks to ttyd; no upstream headers, credentials or tokens reach AI guests.
package ttyd

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const setupTimeout = 8 * time.Second

// Endpoint is immutable. Resolve once for both the token and WS requests and
// all subsequent commands. TLS and Host still use the original hostname.
type Endpoint struct {
	base, addr, user, password string
}

func parseBase(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || len(raw) > 2048 || u.Hostname() == "" || u.User != nil ||
		(u.Scheme != "https" && u.Scheme != "http") || strings.ContainsAny(raw, "?#%\\") ||
		strings.HasSuffix(u.Host, ":") || strings.Contains(u.Path, "//") || u.EscapedPath() != u.Path {
		return nil, errors.New("请填写 ttyd 页面地址，不含账号、密码、查询参数或锚点")
	}
	if p := u.Port(); p != "" {
		if port, err := strconv.ParseUint(p, 10, 16); err != nil || port == 0 {
			return nil, errors.New("ttyd 端口无效")
		}
	}
	for _, part := range strings.Split(u.Path, "/") {
		if part == "." || part == ".." {
			return nil, errors.New("ttyd 路径无效")
		}
	}
	u.Path = strings.TrimSuffix(u.Path, "/")
	return u, nil
}

// Default to public HTTPS. A nonempty operator list restricts ALL targets to
// exact base URLs, also allowing explicitly provisioned private deployments.
func allowTarget(u *url.URL, list string) (bool, error) {
	if strings.TrimSpace(list) != "" {
		for _, entry := range strings.Split(list, ",") {
			if v, err := parseBase(strings.TrimSpace(entry)); err == nil && v.String() == u.String() {
				return true, nil
			}
		}
		return false, errors.New("ttyd 地址未列入 WEBSSH_TTYD_ALLOW")
	}
	if u.Scheme != "https" {
		return false, errors.New("ttyd 默认要求 HTTPS；内网 HTTP 需管理员显式配置 WEBSSH_TTYD_ALLOW")
	}
	return false, nil
}

var special = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("64:ff9b::/96"),
	netip.MustParsePrefix("64:ff9b:1::/48"), netip.MustParsePrefix("2002::/16"),
}

func publicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, block := range special {
		if block.Contains(ip) {
			return false
		}
	}
	return true
}

func Connect(raw, user, password string) (*Endpoint, *Conn, error) {
	u, err := parseBase(raw)
	if err != nil {
		return nil, nil, err
	}
	if strings.ContainsAny(user, ":\r\n") || (user == "" && password != "") || len(user)+len(password) > 4096 {
		return nil, nil, errors.New("ttyd Basic 认证信息无效；不需要认证时请将用户名和密码都留空")
	}
	explicit, err := allowTarget(u, os.Getenv("WEBSSH_TTYD_ALLOW"))
	if err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), setupTimeout)
	defer cancel()
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", u.Hostname())
	if err != nil || len(ips) == 0 {
		return nil, nil, errors.New("无法解析 ttyd 主机名")
	}
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	for _, ip := range ips {
		if !explicit && !publicIP(ip) {
			return nil, nil, errors.New("非公网 ttyd 地址需管理员显式配置 WEBSSH_TTYD_ALLOW")
		}
	}
	ep := &Endpoint{base: u.String(), addr: net.JoinHostPort(ips[0].String(), port), user: user, password: password}
	c, err := ep.open(ctx)
	if err != nil {
		return nil, nil, err
	}
	return ep, c, nil
}

// One gorilla reader, serialized writes for terminal input and window changes.
type Conn struct {
	ws      *websocket.Conn
	writeMu sync.Mutex
	pending []byte
}

func (e *Endpoint) open(ctx context.Context) (*Conn, error) {
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", e.addr)
	}
	// No ambient proxy, cookies, cross-host redirects or TLS exceptions.
	transport := &http.Transport{DialContext: dial, DisableKeepAlives: true, MaxResponseHeaderBytes: 32 << 10}
	defer transport.CloseIdleConnections()
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.base+"/token", nil)
	if err != nil {
		return nil, errors.New("ttyd 地址无效")
	}
	if e.user != "" {
		req.SetBasicAuth(e.user, e.password)
	}
	resp, err := client.Do(req)
	if err != nil {
		var cert *tls.CertificateVerificationError
		if errors.As(err, &cert) {
			return nil, errors.New("ttyd TLS 证书校验失败，请检查域名和证书链")
		}
		return nil, errors.New("无法访问 ttyd /token，请检查网关网络和地址")
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return nil, errors.New("ttyd 认证失败，请核对 Basic 用户名和密码")
	}
	var auth struct {
		Token *string `json:"token"`
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8193))
	if resp.StatusCode != 200 || err != nil || len(data) > 8192 || json.Unmarshal(data, &auth) != nil || auth.Token == nil {
		return nil, errors.New("ttyd /token 响应无效，请检查页面路径和反代认证（不支持网页跳转登录）")
	}
	req.Header.Set("Origin", req.URL.Scheme+"://"+req.URL.Host)
	d := websocket.Dialer{NetDialContext: dial, Subprotocols: []string{"tty"}, HandshakeTimeout: setupTimeout}
	ws, reply, err := d.DialContext(ctx, "ws"+e.base[4:]+"/ws", req.Header)
	if reply != nil {
		reply.Body.Close()
	}
	if err != nil {
		return nil, errors.New("ttyd WebSocket 连接失败，请检查 /ws 反代和并发连接上限")
	}
	c := &Conn{ws: ws}
	ws.SetReadLimit(1 << 20)
	deadline, _ := ctx.Deadline()
	_ = ws.SetReadDeadline(deadline)
	_ = ws.SetWriteDeadline(deadline)
	init, _ := json.Marshal(map[string]any{"AuthToken": *auth.Token, "columns": 150, "rows": 35})
	if ws.Subprotocol() != "tty" || ws.WriteMessage(websocket.BinaryMessage, init) != nil {
		ws.Close()
		return nil, errors.New("ttyd 未协商 tty 协议或初始化失败")
	}
	// A successful HTTP upgrade alone does not confirm ttyd accepted the token.
	_, first, err := ws.ReadMessage()
	if err != nil || len(first) == 0 || (first[0] != '0' && first[0] != '1' && first[0] != '2') {
		ws.Close()
		return nil, errors.New("ttyd 终端未就绪，请核对认证及启动命令")
	}
	if first[0] == '0' {
		c.pending = first[1:]
	}
	_ = ws.SetReadDeadline(time.Time{})
	return c, nil
}

func (c *Conn) Read(p []byte) (int, error) {
	for len(c.pending) == 0 {
		_, frame, err := c.ws.ReadMessage()
		if err != nil {
			return 0, err
		}
		if len(frame) > 1 && frame[0] == '0' {
			c.pending = frame[1:]
		} // ignore title/preferences
	}
	n := copy(p, c.pending)
	c.pending = c.pending[n:]
	return n, nil
}

func (c *Conn) send(kind byte, data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	return c.ws.WriteMessage(websocket.BinaryMessage, append([]byte{kind}, data...))
}

func (c *Conn) Write(p []byte) (int, error) {
	if err := c.send('0', p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (c *Conn) Resize(rows, cols int) error {
	data, _ := json.Marshal(map[string]int{"columns": min(cols, 65535), "rows": min(rows, 65535)})
	return c.send('1', data)
}

func (c *Conn) Close() error { return c.ws.Close() }
