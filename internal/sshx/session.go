// Package sshx 负责 SSH 侧:拨号、主机密钥校验、PTY 会话管理。
// WebSocket 泵在 server 层驱动,这里只暴露纯 SSH 流,职责单一。
package sshx

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/bitscr/web-ssh/internal/ttyd"
	"golang.org/x/crypto/ssh"
)

// ConnSpec 连接参数。前端 POST /api/session 提交,凭据只走请求体,绝不进 URL。
type ConnSpec struct {
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	User        string `json:"user"`
	AuthType    string `json:"authType"` // password | key | ttyd (Host 为页面 URL，User/Password 为可选 Basic 认证)
	Password    string `json:"password,omitempty"`
	PrivateKey  string `json:"privateKey,omitempty"`
	Passphrase  string `json:"passphrase,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"` // SHA256: 主机指纹;空则中止握手并要求核对
	Command     string `json:"command,omitempty"`     // 连接后自动执行(前端在 WS 建立后单独发送)
}

func (c *ConnSpec) addr() string {
	port := c.Port
	if port == 0 {
		port = 22
	}
	return net.JoinHostPort(c.Host, strconv.Itoa(port))
}

// Session 一条活跃的 SSH 会话。只关心 SSH 侧;WS 泵由 server 层驱动。
type Session struct {
	Token       string
	ReviewKey   string `json:"-"` // Independent of the token used in the WebSocket URL.
	Spec        ConnSpec
	Client      *ssh.Client
	SSHSess     *ssh.Session
	webTerminal *ttyd.Conn
	endpoint    *ttyd.Endpoint
	lifetime    context.Context
	cancel      context.CancelFunc
	Stdin       io.WriteCloser
	Stdout      io.Reader
	StderrPipe  io.Reader
	Fingerprint string

	IdleTimeout time.Duration
	MaxLifetime time.Duration

	mu       sync.Mutex
	lastSeen time.Time
	started  time.Time
	closed   bool
	attached bool
}

// TryAttach reserves the sole WebSocket reader/writer for this PTY.
func (s *Session) TryAttach() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.attached {
		return false
	}
	s.attached = true
	return true
}

// HasAttached stays true while the verified transport is leased after a PTY
// disconnect. It never permits a second WebSocket to attach.
func (s *Session) HasAttached() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attached && !s.closed
}

// An authenticated terminal should attach promptly. A lost HTTP response or
// blocked WebSocket upgrade must not hold its slot for the full idle timeout.
func (s *Session) AwaitingAttach(now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.attached && now.Sub(s.started) >= time.Minute
}

func (s *Session) Touch() {
	s.mu.Lock()
	s.lastSeen = time.Now()
	s.mu.Unlock()
}

func (s *Session) IdleFor() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lastSeen.IsZero() {
		return 0
	}
	return time.Since(s.lastSeen)
}

func (s *Session) AliveFor() time.Duration {
	return time.Since(s.started)
}

// AliveStart 返回会话创建时间。
func (s *Session) AliveStart() time.Time {
	return s.started
}

// Stderr 返回 stderr 读取器(可能为 nil)。
func (s *Session) Stderr() (io.Reader, bool) {
	if s.StderrPipe == nil {
		return nil, false
	}
	return s.StderrPipe, true
}

// CloseTerminal releases only the interactive channel, not a leased AI endpoint.
func (s *Session) CloseTerminal() {
	if s.webTerminal != nil {
		_ = s.webTerminal.Close()
	}
	if s.SSHSess != nil {
		_ = s.SSHSess.Close()
	}
}

// Close 幂等关闭全部资源。
func (s *Session) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()

	// Close the transport first. StdinPipe is the SSH channel, not a separate
	// descriptor: calling CloseWrite concurrently with the input pump races Write.
	if s.Client != nil {
		_ = s.Client.Close()
	}
	if s.cancel != nil {
		s.cancel()
	}
	s.CloseTerminal()
}

// WindowChange 同步 PTY 尺寸。
func (s *Session) WindowChange(rows, cols int) error {
	if rows < 1 {
		rows = 1
	}
	if cols < 1 {
		cols = 1
	}
	if s.webTerminal != nil {
		return s.webTerminal.Resize(rows, cols)
	}
	if s.SSHSess == nil {
		return errors.New("session not initialized")
	}
	return s.SSHSess.WindowChange(rows, cols)
}

// NewToken 生成会话令牌(安全随机)。
func NewToken() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

const (
	setupTimeout = 6 * time.Second
	// 终端首次连接和重试共用同一截止时间，给前端 15 秒超时留出响应时间。
	terminalSetupTimeout = 12 * time.Second
)

func dialSSHClient(spec ConnSpec, deadline time.Time) (*ssh.Client, net.Conn, string, error) {
	check, fp, err := makeHostKeyCallback(spec, nil)
	if err != nil {
		return nil, nil, "", err
	}
	var auths []ssh.AuthMethod

	switch spec.AuthType {
	case "", "password":
		auths = append(auths, ssh.Password(spec.Password))
		auths = append(auths, ssh.KeyboardInteractive(
			func(user, instruction string, questions []string, echos []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = spec.Password
				}
				return answers, nil
			}))
	case "key":
		var signer ssh.Signer
		var err error
		if spec.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(spec.PrivateKey), []byte(spec.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(spec.PrivateKey))
		}
		if err != nil {
			return nil, nil, "", fmt.Errorf("私钥解析失败: %v", err)
		}
		auths = append(auths, ssh.PublicKeys(signer))
	default:
		return nil, nil, "", errors.New("未知认证方式")
	}

	cfg := &ssh.ClientConfig{User: spec.User, Auth: auths, HostKeyCallback: check}
	dialer := net.Dialer{Timeout: setupTimeout, Deadline: deadline}
	raw, err := dialer.Dial("tcp", spec.addr())
	if err != nil {
		return nil, nil, "", err
	}
	if err := raw.SetDeadline(deadline); err != nil {
		raw.Close()
		return nil, nil, "", err
	}
	conn, chans, requests, err := ssh.NewClientConn(raw, spec.addr(), cfg)
	if err != nil {
		raw.Close()
		return nil, nil, "", err
	}
	return ssh.NewClient(conn, chans, requests), raw, fp, nil
}

// 认证完成后，注册表只需保留目标元数据。
func (c ConnSpec) metadata(fp string) ConnSpec {
	c.Fingerprint = fp
	c.Password, c.PrivateKey, c.Passphrase = "", "", ""
	return c
}

// Dial 建立 SSH 或 ttyd 交互终端。
func Dial(spec ConnSpec, idle, lifetime time.Duration) (*Session, error) {
	if spec.AuthType == "ttyd" {
		ep, terminal, err := ttyd.Connect(spec.Host, spec.User, spec.Password)
		if err != nil {
			return nil, err
		}
		now := time.Now()
		ctx, cancel := context.WithCancel(context.Background())
		return &Session{Token: NewToken(), ReviewKey: NewToken(), Spec: spec.metadata(""),
			webTerminal: terminal, endpoint: ep, lifetime: ctx, cancel: cancel,
			Stdin: terminal, Stdout: terminal, IdleTimeout: idle, MaxLifetime: lifetime, lastSeen: now, started: now}, nil
	}
	deadline := time.Now().Add(terminalSetupTimeout)
	s, err := dialSSHTerminal(spec, idle, lifetime, deadline, false)
	if err == errChannelClosed || err == errPTYClosed {
		// 尚未请求 shell。仅 PTY 阶段断开时才改用兼容参数。
		return dialSSHTerminal(spec, idle, lifetime, deadline, err == errPTYClosed)
	}
	return s, err
}

var (
	errChannelClosed = fmt.Errorf("打开会话通道时 SSH 连接已断开（%w）", io.EOF)
	errPTYClosed     = fmt.Errorf("请求 PTY 时 SSH 通道已关闭（%w），请检查网络或服务端 PTY 配置", io.EOF)
)

func dialSSHTerminal(spec ConnSpec, idle, lifetime time.Duration, deadline time.Time, minimalPTY bool) (*Session, error) {
	client, raw, fp, err := dialSSHClient(spec, deadline)
	if err != nil {
		return nil, err
	}
	ss, err := client.NewSession()
	if err != nil {
		_ = client.Close()
		var refused *ssh.OpenChannelError
		if errors.As(err, &refused) {
			return nil, fmt.Errorf("SSH 服务器拒绝打开会话通道: %w", err)
		}
		// x/crypto 在等待通道确认时断线会返回 unexpected packet ... <nil>。
		// 从已关闭的连接取回实际传输错误，不依赖库的错误文本。
		if cause := client.Wait(); !errors.Is(cause, net.ErrClosed) {
			err = cause
		}
		if errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, fmt.Errorf("打开 SSH 会话通道超时（终端初始化限时 %s）", terminalSetupTimeout)
		}
		if errors.Is(err, io.EOF) {
			return nil, errChannelClosed
		}
		return nil, fmt.Errorf("打开 SSH 会话通道失败: %w", err)
	}
	ready := false
	defer func() {
		if !ready {
			_ = client.Close()
		}
	}()
	stdin, err := ss.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := ss.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := ss.StderrPipe()
	if err != nil {
		return nil, err
	}

	term, modes := "xterm-256color", ssh.TerminalModes{ssh.ECHO: 1}
	if minimalPTY {
		term, modes = "xterm", nil
	}
	if err := ss.RequestPty(term, 35, 150, modes); err != nil {
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("请求 PTY 超时（终端初始化限时 %s）", terminalSetupTimeout)
		}
		if errors.Is(err, io.EOF) {
			return nil, errPTYClosed
		}
		return nil, fmt.Errorf("请求 PTY 失败: %w", err)
	}
	if err := ss.Shell(); err != nil {
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("启动 shell 超时（终端初始化限时 %s）", terminalSetupTimeout)
		}
		return nil, fmt.Errorf("启动 shell 失败: %v", err)
	}

	if err := raw.SetDeadline(time.Time{}); err != nil {
		return nil, err
	}
	ready = true
	now := time.Now()
	return &Session{
		ReviewKey:   NewToken(),
		Token:       NewToken(),
		Spec:        spec.metadata(fp),
		Client:      client,
		SSHSess:     ss,
		Stdin:       stdin,
		Stdout:      stdout,
		StderrPipe:  stderr,
		Fingerprint: fp,
		IdleTimeout: idle,
		MaxLifetime: lifetime,
		lastSeen:    now,
		started:     now,
	}, nil
}
