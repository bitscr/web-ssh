package server

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/bitscr/web-ssh/internal/sshx"
)

func startRejectingLocalSSH(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

func newSessionTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	reg := NewRegistry(Config{IdleTimeout: time.Minute, MaxLifetime: time.Hour})
	t.Cleanup(func() { reg.Shutdown() })
	srv := httptest.NewServer(Handler(reg, NewFileRegistry(), "test", true))
	t.Cleanup(srv.Close)
	return srv
}

func TestValidConnSpecAllowsEmptyPasswordAndRequiresPrivateKey(t *testing.T) {
	for _, authType := range []string{"", "password"} {
		spec := sshx.ConnSpec{Host: "127.0.0.1", User: "root", AuthType: authType}
		if !validConnSpec(spec) {
			t.Errorf("empty password should be accepted for authType %q", authType)
		}
	}
	if validConnSpec(sshx.ConnSpec{Host: "127.0.0.1", User: "root", AuthType: "key"}) {
		t.Fatal("key authentication without a private key should be rejected")
	}
	if !validConnSpec(sshx.ConnSpec{Host: "127.0.0.1", User: "root", AuthType: "key", PrivateKey: "private-key"}) {
		t.Fatal("key authentication with a private key should be accepted")
	}
}

func TestSessionAndSFTPRoutesAllowEmptyPasswordPastValidation(t *testing.T) {
	port := startRejectingLocalSSH(t)
	srv := newSessionTestServer(t)
	body := fmt.Sprintf("{\"host\":\"127.0.0.1\",\"port\":%d,\"user\":\"root\",\"authType\":\"password\",\"password\":\"\"}", port)

	for _, route := range []struct {
		path       string
		wantStatus int
	}{
		{path: "/api/session", wantStatus: http.StatusUnprocessableEntity},
		{path: "/api/sftp/connect", wantStatus: http.StatusBadGateway},
	} {
		code, _ := doJSON(t, srv, http.MethodPost, route.path, body)
		if code != route.wantStatus {
			t.Errorf("POST %s with empty password returned %d, want %d", route.path, code, route.wantStatus)
		}
	}
}

func TestSessionAndSFTPRoutesStillRequirePrivateKey(t *testing.T) {
	srv := newSessionTestServer(t)
	body := "{\"host\":\"127.0.0.1\",\"user\":\"root\",\"authType\":\"key\",\"privateKey\":\"\"}"

	for _, path := range []string{"/api/session", "/api/sftp/connect"} {
		code, _ := doJSON(t, srv, http.MethodPost, path, body)
		if code != http.StatusBadRequest {
			t.Errorf("POST %s without private key returned %d, want %d", path, code, http.StatusBadRequest)
		}
	}
}

func TestQuickLinkDistinguishesMissingPassFromEmptyPass(t *testing.T) {
	port := startRejectingLocalSSH(t)
	srv := newSessionTestServer(t)
	base := fmt.Sprintf("%s/api/session?host=127.0.0.1&user=root&port=%d", srv.URL, port)

	res, err := http.Get(base)
	if err != nil {
		t.Fatalf("GET without pass: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET without pass returned %d, want %d", res.StatusCode, http.StatusBadRequest)
	}

	res, err = http.Get(base + "&pass=")
	if err != nil {
		t.Fatalf("GET with empty pass: %v", err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("GET with empty pass returned %d, want %d (request should reach SSH dial)", res.StatusCode, http.StatusUnprocessableEntity)
	}
}
