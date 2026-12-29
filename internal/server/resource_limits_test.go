package server

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

func TestLimitRequestsRejectsWhenConcurrencyIsFull(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	h := LimitRequests(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.WriteHeader(http.StatusNoContent)
	}), 1)

	firstDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		firstDone <- w
	}()
	<-entered

	second := httptest.NewRecorder()
	h.ServeHTTP(second, httptest.NewRequest(http.MethodGet, "/", nil))
	if second.Code != http.StatusTooManyRequests {
		t.Fatalf("second request status = %d, want %d", second.Code, http.StatusTooManyRequests)
	}

	close(release)
	first := <-firstDone
	if first.Code != http.StatusNoContent {
		t.Fatalf("first request status = %d, want %d", first.Code, http.StatusNoContent)
	}
}

func TestLimitListenerReleasesSlotWhenConnectionCloses(t *testing.T) {
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	limited := LimitListener(inner, 1)
	defer limited.Close()

	firstClient, err := net.Dial("tcp", limited.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer firstClient.Close()
	firstServer, err := limited.Accept()
	if err != nil {
		t.Fatal(err)
	}

	secondAccepted := make(chan net.Conn, 1)
	secondErr := make(chan error, 1)
	go func() {
		conn, err := limited.Accept()
		if err != nil {
			secondErr <- err
			return
		}
		secondAccepted <- conn
	}()

	select {
	case conn := <-secondAccepted:
		conn.Close()
		t.Fatal("listener accepted more than its configured connection limit")
	case err := <-secondErr:
		t.Fatal(err)
	case <-time.After(50 * time.Millisecond):
	}

	if err := firstServer.Close(); err != nil {
		t.Fatal(err)
	}

	secondClient, err := net.Dial("tcp", limited.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer secondClient.Close()
	select {
	case conn := <-secondAccepted:
		conn.Close()
	case err := <-secondErr:
		t.Fatal(err)
	case <-time.After(time.Second):
		t.Fatal("listener did not accept a connection after the slot was released")
	}
}

func TestIntEnvRejectsNonPositiveValues(t *testing.T) {
	const key = "WEBSSH_TEST_LIMIT"
	for _, value := range []string{"0", "-1", "not-a-number"} {
		t.Setenv(key, value)
		if got := IntEnv(key, 7); got != 7 {
			t.Fatalf("IntEnv(%q) = %d, want fallback 7", value, got)
		}
	}
	if err := os.Unsetenv(key); err != nil {
		t.Fatal(err)
	}
}
