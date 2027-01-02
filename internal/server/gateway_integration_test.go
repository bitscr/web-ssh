package server

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bitscr/web-ssh/internal/sshx"
	"github.com/gorilla/websocket"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// Exercise the real key exchange, authentication, PTY and SFTP paths without
// using the network outside loopback or any local SSH keys or remote files.
func localSSH(t *testing.T) (sshx.ConnSpec, *atomic.Int32) {
	t.Helper()
	return localSSHWithHandlers(t, nil, nil, nil)
}

func localSSHWithExec(t *testing.T, exec func(ssh.Channel, string)) (sshx.ConnSpec, *atomic.Int32) {
	t.Helper()
	return localSSHWithHandlers(t, exec, nil, nil)
}

func localSSHWithHandlers(t *testing.T, exec func(ssh.Channel, string), open func(ssh.NewChannel) bool, terminal func(*ssh.Request) bool) (sshx.ConnSpec, *atomic.Int32) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	auth := new(atomic.Int32)
	cfg := &ssh.ServerConfig{PasswordCallback: func(ssh.ConnMetadata, []byte) (*ssh.Permissions, error) {
		auth.Add(1)
		return nil, nil
	}}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				conn, channels, requests, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				defer conn.Close()
				go ssh.DiscardRequests(requests)
				for incoming := range channels {
					if open != nil && !open(incoming) {
						return
					}
					ch, requests, err := incoming.Accept()
					if err != nil {
						return
					}
					go func() {
						defer ch.Close()
						for req := range requests {
							switch req.Type {
							case "pty-req", "shell":
								if terminal != nil && !terminal(req) {
									return // close the channel without the normal success reply
								}
								_ = req.Reply(true, nil)
							case "exec":
								var payload struct{ Command string }
								if exec == nil || ssh.Unmarshal(req.Payload, &payload) != nil {
									_ = req.Reply(false, nil)
									return
								}
								_ = req.Reply(true, nil)
								exec(ch, payload.Command) // simulated only; no local shell
								return
							case "subsystem":
								_ = req.Reply(true, nil)
								server := sftp.NewRequestServer(ch, sftp.InMemHandler())
								defer server.Close()
								_ = server.Serve()
								return
							default:
								_ = req.Reply(false, nil)
							}
						}
					}()
				}
			}()
		}
	}()
	return sshx.ConnSpec{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "test", AuthType: "password", Fingerprint: ssh.FingerprintSHA256(signer.PublicKey())}, auth
}

func gateway(t *testing.T) (http.Handler, *Registry, *FileRegistry) {
	t.Helper()
	reg := NewRegistry(Config{MaxSessions: 1, IdleTimeout: time.Minute, MaxLifetime: time.Hour})
	files := NewFileRegistryWithLimit(1)
	t.Cleanup(reg.Shutdown)
	t.Cleanup(files.Shutdown)
	return Handler(reg, files, "test", true), reg, files
}

func serveSpec(t *testing.T, h http.Handler, route string, spec sshx.ConnSpec, want int) map[string]string {
	t.Helper()
	b, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	var r *http.Request
	if route == "quick" {
		q := url.Values{"host": {spec.Host}, "user": {spec.User}, "port": {fmt.Sprint(spec.Port)}, "pass": {string([]byte{})}}
		if spec.Fingerprint != "" {
			q.Set("fp", spec.Fingerprint)
		}
		r = httptest.NewRequest(http.MethodGet, "/api/session?"+q.Encode(), nil)
	} else {
		r = httptest.NewRequest(http.MethodPost, route, bytes.NewReader(b))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s: got %d, want %d: %s", route, w.Code, want, w.Body.String())
	}
	var out map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSSHChannelOpenDisconnect(t *testing.T) {
	for _, tc := range []struct {
		name     string
		route    string
		status   int
		attempts int32
	}{
		{"transient", "quick", http.StatusOK, 2},
		{"persistent", "/api/session", http.StatusUnprocessableEntity, 2},
		{"refused", "/api/session", http.StatusUnprocessableEntity, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var opens atomic.Int32
			spec, auth := localSSHWithHandlers(t, nil, func(ch ssh.NewChannel) bool {
				if tc.name == "refused" {
					_ = ch.Reject(ssh.Prohibited, "session denied")
					return false
				}
				return tc.name == "transient" && opens.Add(1) > 1
			}, nil)
			h, reg, _ := gateway(t)
			reply := serveSpec(t, h, tc.route, spec, tc.status)
			if auth.Load() != tc.attempts || strings.Contains(reply["error"], "<nil>") {
				t.Fatalf("auth=%d, reply=%v", auth.Load(), reply)
			}
			if tc.status == http.StatusOK {
				if _, ok := reg.Get(reply["token"]); !ok || reply["fingerprint"] != spec.Fingerprint {
					t.Fatal("missing verified session after reconnect")
				}
			} else if len(reg.slots) != 0 || !strings.Contains(reply["error"], "通道") {
				t.Fatalf("slots=%d, reply=%v", len(reg.slots), reply)
			}
		})
	}
}

func TestPTYEOFRecoversWithMinimalTerminal(t *testing.T) {
	var shells atomic.Int32
	spec, auth := localSSHWithHandlers(t, nil, nil, func(req *ssh.Request) bool {
		if req.Type == "shell" {
			shells.Add(1)
			return true
		}
		var pty struct {
			Term                         string
			Columns, Rows, Width, Height uint32
			Modes                        string
		}
		return ssh.Unmarshal(req.Payload, &pty) == nil && pty.Term == "xterm" && pty.Modes == "\x00"
	})
	h, reg, _ := gateway(t)
	reply := serveSpec(t, h, "/api/session", spec, http.StatusOK)
	if _, ok := reg.Get(reply["token"]); !ok || reply["fingerprint"] != spec.Fingerprint || auth.Load() != 2 || shells.Load() != 1 {
		t.Fatalf("expected a single verified terminal after retry, auth=%d shells=%d", auth.Load(), shells.Load())
	}
}

func TestTerminalRequestRetryIsLimitedToPTYEOF(t *testing.T) {
	for _, tc := range []struct {
		name, failAt string
		reject       bool
		attempts     int32
	}{
		{"persistent EOF", "pty-req", false, 2},
		{"explicit refusal", "pty-req", true, 1},
		{"shell EOF", "shell", false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec, auth := localSSHWithHandlers(t, nil, nil, func(req *ssh.Request) bool {
				if req.Type != tc.failAt {
					return true
				}
				if tc.reject {
					_ = req.Reply(false, nil)
				}
				return false
			})
			h, reg, _ := gateway(t)
			reply := serveSpec(t, h, "/api/session", spec, http.StatusUnprocessableEntity)
			if auth.Load() != tc.attempts || reply["token"] != "" || len(reg.slots) != 0 {
				t.Fatalf("auth=%d, slots=%d, reply=%v", auth.Load(), len(reg.slots), reply)
			}
		})
	}
}

func TestAllEndpointsPinBeforeAuthentication(t *testing.T) {
	spec, auth := localSSH(t)
	h, reg, files := gateway(t)
	for _, route := range []string{"/api/session", "/api/sftp/connect", "quick"} {
		t.Run(route, func(t *testing.T) {
			before := auth.Load()
			probe := spec
			probe.Fingerprint = ""
			reply := serveSpec(t, h, route, probe, http.StatusPreconditionRequired)
			if reply["fingerprint"] != spec.Fingerprint || reply["token"] != "" {
				t.Fatal("challenge must carry only the actual full fingerprint and error")
			}
			failure := http.StatusUnprocessableEntity
			if route == "/api/sftp/connect" {
				failure = http.StatusBadGateway
			}
			for _, bad := range []string{spec.Fingerprint[:49], "SHA256:" + strings.Repeat("A", 43), "  "} {
				probe.Fingerprint = bad
				result := serveSpec(t, h, route, probe, failure)
				if result["fingerprint"] != "" || result["token"] != "" {
					t.Fatal("mismatch offered a replacement pin or session")
				}
			}
			if auth.Load() != before {
				t.Fatal("authentication attempted before host verification")
			}
			result := serveSpec(t, h, route, spec, http.StatusOK)
			id := result["token"]
			if id == "" || result["fingerprint"] != spec.Fingerprint || auth.Load() != before+1 {
				t.Fatal("pinned authentication failed")
			}
			serveSpec(t, h, route, spec, http.StatusTooManyRequests)
			if auth.Load() != before+1 {
				t.Fatal("limit checked after dialing")
			}
			closePath := "/api/session/close"
			if route == "/api/sftp/connect" {
				closePath = "/api/sftp/close"
				f, ok := files.Get(id)
				if !ok || f.LastOp().IsZero() || f.Spec.Fingerprint != spec.Fingerprint {
					t.Fatal("SFTP session metadata not initialized")
				}
			} else {
				s, ok := reg.Get(id)
				if !ok || s.Spec.Fingerprint != spec.Fingerprint || !s.TryAttach() || s.TryAttach() {
					t.Fatal("expected a single terminal attachment")
				}
			}
			for range 2 {
				body, _ := json.Marshal(map[string]string{"token": id})
				w := httptest.NewRecorder()
				h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, closePath, bytes.NewReader(body)))
				if w.Code != http.StatusNoContent {
					t.Fatal(w.Code)
				}
			}
			if len(reg.slots) != 0 || len(files.slots) != 0 {
				t.Fatal("leaked capacity after close")
			}
		})
	}
}

func TestSFTPIdleBeforeFirstOperationAndClosedRegistries(t *testing.T) {
	spec, auth := localSSH(t)
	reg := NewRegistry(Config{MaxSessions: 1})
	defer reg.Shutdown()
	files := newFileRegistryWithLimit(time.Minute, 1)
	defer files.Shutdown()
	s, id, err := files.Create(spec)
	if err != nil {
		t.Fatal(err)
	}
	if s.LastOp().IsZero() {
		t.Fatal("missing initial idle baseline")
	}
	files.reapAt(s.LastOp().Add(time.Minute))
	if _, ok := files.Get(id); ok || len(files.slots) != 0 {
		t.Fatal("unused SFTP session not reaped")
	}
	reg.Shutdown()
	files.Shutdown()
	if _, err = reg.Create(spec); !errors.Is(err, ErrRegistryClosed) {
		t.Fatal(err)
	}
	if _, _, err = files.Create(spec); !errors.Is(err, ErrRegistryClosed) {
		t.Fatal(err)
	}
	if auth.Load() != 1 {
		t.Fatal("closed registry attempted to dial")
	}
}

func TestCredentialBodiesBoundedIncludingTrailingData(t *testing.T) {
	h, _, _ := gateway(t)
	for _, route := range []string{"/api/session", "/api/sftp/connect"} {
		for body, want := range map[string]int{`{} {}`: 400, `{"fingerprint":null}`: 400, `{"fingerprint":"a","Fingerprint":"b"}`: 400, `{}` + strings.Repeat(" ", 1<<20): 413} {
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodPost, route, strings.NewReader(body))
			r.ContentLength = -1
			h.ServeHTTP(w, r)
			if w.Code != want {
				t.Fatalf("%s got %d, want %d", route, w.Code, want)
			}
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/api/sftp/upload", nil)
	r.ContentLength = maxUploadBytes + (1 << 20) + 1
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 413 {
		t.Fatal(w.Code)
	}
}

func TestStreamedUploadEndToEnd(t *testing.T) {
	spec, _ := localSSH(t)
	h, _, files := gateway(t)
	s, id, err := files.Create(spec)
	if err != nil {
		t.Fatal(err)
	}
	upload := func(text string, extra bool) int {
		t.Helper()
		var b bytes.Buffer
		form := multipart.NewWriter(&b)
		_ = form.WriteField("token", id)
		_ = form.WriteField("dir", "/")
		f, err := form.CreateFormFile("file", "file.txt")
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.WriteString(f, text)
		if extra {
			_ = form.WriteField("unexpected", "extra")
		}
		_ = form.Close()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/sftp/upload", &b)
		r.Header.Set("Content-Type", form.FormDataContentType())
		h.ServeHTTP(w, r)
		if w.Code != 200 && !extra {
			t.Fatalf("upload failed: %s", w.Body.String())
		}
		if r.MultipartForm != nil && len(r.MultipartForm.File) != 0 {
			t.Fatal("upload was buffered")
		}
		return w.Code
	}
	upload("original", false)
	if upload("partial", true) == 200 {
		t.Fatal("accepted extra multipart data")
	}
	data, err := s.ReadFile("/file.txt")
	if err != nil || string(data) != "original" {
		t.Fatalf("failed upload changed target: %q %v", data, err)
	}
	entries, _, err := s.List("/")
	if err != nil || len(entries) != 1 {
		t.Fatalf("temporary file not cleaned up: %v %v", entries, err)
	}
	upload(strings.Repeat("x", sshx.MaxEditBytes+1), false)
	if _, err = s.ReadFile("/file.txt"); !errors.Is(err, sshx.ErrSizeLimit) {
		t.Fatal("unbounded edit read", err)
	}
}

func TestWebSocketLifecycleReleasesTerminal(t *testing.T) {
	spec, _ := localSSH(t)
	h, reg, _ := gateway(t)
	srv := httptest.NewServer(h)
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/health")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
	reply := serveSpec(t, h, "/api/session", spec, 200)
	id := reply["token"]
	endpoint := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/term?token=" + id
	ws, _, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	second, resp, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if second != nil {
		second.Close()
	}
	if err == nil || resp == nil || resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate attachment was not rejected: %v", err)
	}
	resp.Body.Close()
	if err := ws.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for len(reg.slots) > 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(reg.slots) != 0 {
		t.Fatal("WebSocket disconnect leaked terminal capacity")
	}
}

func TestInFlightHandshakesReserveAndReleaseSlots(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	_, reg, files := gateway(t)
	spec := sshx.ConnSpec{Host: "127.0.0.1", Port: ln.Addr().(*net.TCPAddr).Port, User: "test"}
	for _, dial := range []func() error{
		func() error { _, err := reg.Create(spec); return err },
		func() error { _, _, err := files.Create(spec); return err },
	} {
		result := make(chan error, 1)
		go func() { result <- dial() }()
		_ = ln.(*net.TCPListener).SetDeadline(time.Now().Add(3 * time.Second))
		c, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		if !errors.Is(dial(), ErrSessionLimit) {
			t.Fatal("in-flight dial did not reserve capacity")
		}
		c.Close()
		if err := <-result; err == nil || len(reg.slots)+len(files.slots) != 0 {
			t.Fatal("failed dial leaked capacity")
		}
	}
}

func TestUnattachedTerminalAndRemoteSFTPExitReleaseSlots(t *testing.T) {
	spec, _ := localSSH(t)
	_, reg, files := gateway(t)
	term, err := reg.Create(spec)
	if err != nil {
		t.Fatal(err)
	}
	reg.reapAt(term.AliveStart().Add(time.Minute))
	if len(reg.slots) != 0 {
		t.Fatal("abandoned terminal held its slot")
	}
	file, _, err := files.Create(spec)
	if err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	deadline := time.Now().Add(3 * time.Second)
	for len(files.slots) != 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(files.slots) != 0 {
		t.Fatal("closed transport held its SFTP slot")
	}
}
