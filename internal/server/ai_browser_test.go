//go:build browser

package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bitscr/web-ssh/internal/sshx"
	"golang.org/x/crypto/ssh"
)

// TestAIInBrowser keeps the guest open while the owner browser process exits
// and starts again. The only SSH endpoint is the in-process test fixture.
func TestAIInBrowser(t *testing.T) {
	reg := NewRegistry(Config{MaxSessions: 1, MaxLifetime: 3 * time.Hour})
	defer reg.Shutdown()
	files := NewFileRegistryWithLimit(1)
	defer files.Shutdown()
	var detached atomic.Bool
	spec, _ := localSSHWithExec(t, func(ch ssh.Channel, command string) {
		if command == "df -h /" {
			reg.mu.RLock()
			for _, link := range reg.assists {
				detached.Store(link.detached)
			}
			reg.mu.RUnlock()
		}
		_, _ = io.WriteString(ch, "simulated: "+command)
		_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
	})

	// Exercise a TLS-terminating proxy, including the WebSocket upgrade. Only
	// the proxy knows the per-run marker required by the loopback backend.
	marker, password := sshx.NewToken(), sshx.NewToken()
	app := Handler(reg, files, "browser-test", true)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Test-Proxy") != marker {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		app.ServeHTTP(w, r)
	}))
	defer backend.Close()
	target, err := url.Parse(backend.URL)
	if err != nil {
		t.Fatal(err)
	}
	proxy := &httputil.ReverseProxy{Rewrite: func(pr *httputil.ProxyRequest) {
		pr.SetURL(target)
		pr.Out.Host = pr.In.Host
		pr.SetXForwarded()
		pr.Out.Header.Del("Authorization")
		pr.Out.Header.Set("X-Test-Proxy", marker)
	}}
	front := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, pass, ok := r.BasicAuth(); !ok || user != "browser" || pass != password {
			w.Header().Set("WWW-Authenticate", `Basic realm="test"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	defer front.Close()
	resp, err := front.Client().Get(front.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated proxy request returned %d", resp.StatusCode)
	}

	// Trust just this test server's public key inside the disposable browsers.
	pin := sha256.Sum256(front.Certificate().RawSubjectPublicKeyInfo)
	config, err := json.Marshal(map[string]any{
		"port": front.Listener.Addr().(*net.TCPAddr).Port,
		"pin":  base64.StdEncoding.EncodeToString(pin[:]), "password": password,
		"sshPort": spec.Port, "fingerprint": spec.Fingerprint, "profile": t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "node", "../../tests/ai-browser.cjs")
	cmd.Stdin = bytes.NewReader(config)
	out, err := cmd.CombinedOutput()
	t.Logf("%s", out)
	if err != nil {
		t.Fatal(err)
	}
	if !detached.Load() {
		t.Fatal("expected guest operation on a detached SSH transport")
	}
}
