package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

type aiHarness struct {
	t      *testing.T
	h      http.Handler
	reg    *Registry
	ws     *websocket.Conn
	owner  aiDecision
	path   string
	ran    chan string
	resume chan struct{}
}

func startAIHarness(t *testing.T, checks bool) *aiHarness {
	t.Helper()
	a := &aiHarness{t: t, ran: make(chan string, 8), resume: make(chan struct{}, 1)}
	t.Cleanup(func() { close(a.resume) })
	spec, _ := localSSHWithExec(t, func(ch ssh.Channel, cmd string) {
		a.ran <- cmd
		if cmd == "wait-for-network" {
			<-a.resume
		}
		if cmd == "long-output" {
			_, _ = io.WriteString(ch, strings.Repeat("x", 64<<10))
		} else {
			_, _ = io.WriteString(ch, "test stdout: "+cmd)
			_, _ = io.WriteString(ch.Stderr(), "test stderr")
		}
		_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{7}))
	})
	a.h, a.reg, _ = gateway(t)
	srv := httptest.NewServer(a.h)
	t.Cleanup(srv.Close)
	session := serveSpec(t, a.h, "/api/session", spec, 200)
	a.owner = aiDecision{Token: session["token"], ReviewKey: session["reviewKey"], Action: "create", Checks: checks}
	if a.owner.ReviewKey == "" || a.owner.ReviewKey == a.owner.Token {
		t.Fatal("missing independent review key")
	}
	a.post("/api/ai", a.owner, 403)
	var err error
	endpoint := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/term?" + url.Values{"token": {a.owner.Token}}.Encode()
	a.ws, _, err = websocket.DefaultDialer.Dial(endpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.ws.Close() })
	unauth := a.owner
	unauth.ReviewKey = ""
	a.post("/api/ai", unauth, 403)
	reply := a.post("/api/ai", a.owner, 200)
	if len(reply.Link) != 32 || reply.Link == a.owner.Token || reply.Link == a.owner.ReviewKey || reply.Checks != checks || !reply.Expires.After(time.Now()) || reply.Expires.After(time.Now().Add(aiLifetime)) {
		t.Fatal("bad invitation")
	}
	a.owner.Link = reply.Link
	a.path = "/ai/" + reply.Link
	return a
}

type aiReply struct {
	aiJob
	Link      string
	Checks    bool
	PairMode  bool
	Paired    bool
	ClientKey string
	PairCode  string
	Recent    []string
	Expires   time.Time
	Job       *aiJob
}

func (a *aiHarness) post(path string, body any, want int) aiReply {
	a.t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		a.t.Fatal(err)
	}
	r := httptest.NewRequest("POST", path, bytes.NewReader(b))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, r)
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
		a.t.Fatalf("POST %s got %d, want %d: %.200s", path, w.Code, want, w.Body.String())
	}
	if strings.Contains(w.Body.String(), a.owner.Token) || strings.Contains(w.Body.String(), a.owner.ReviewKey) {
		a.t.Fatal("owner capability leaked")
	}
	var reply aiReply
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
		a.t.Fatal(err)
	}
	return reply
}

func (a *aiHarness) decide(action, receipt string, status int) aiReply {
	a.t.Helper()
	req := a.owner
	req.Action, req.Receipt = action, receipt
	return a.post("/api/ai", req, status)
}

func (a *aiHarness) waitFor(what string, ok func() bool) {
	a.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if ok() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	a.t.Fatal("timeout waiting for " + what)
}

func (a *aiHarness) disconnect() {
	a.t.Helper()
	a.ws.Close()
	a.waitFor("terminal detach", func() bool { _, ok := a.reg.Get(a.owner.Token); return !ok })
	if len(a.reg.slots) != 1 {
		a.t.Fatal("detached lease lost its accounting slot")
	}
}

func (a *aiHarness) result(receipt string) aiReply {
	a.t.Helper()
	var reply aiReply
	a.waitFor("command result", func() bool {
		reply = a.post(a.path, map[string]string{"receipt": receipt}, 200)
		return reply.State == "done" && reply.Result != nil
	})
	return reply
}

func TestAIApprovalSurvivesWebSocketLoss(t *testing.T) {
	a := startAIHarness(t, false)
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, httptest.NewRequest("GET", a.path+"?command=uptime", nil))
	page := w.Body.String()
	if w.Code != 200 || w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(page, "All commands need individual") || strings.Contains(page, "app.js") || strings.Contains(page, a.owner.Token) || strings.Contains(page, a.owner.ReviewKey) {
		t.Fatal("unexpected AI page")
	}
	if a.decide("status", "", 200).Job != nil {
		t.Fatal("GET queued work")
	}
	submitted := a.post(a.path, map[string]string{"command": "wait-for-network"}, 202)
	if submitted.State != "pending" || len(submitted.Receipt) != 32 {
		t.Fatal("expected pending receipt")
	}
	a.post(a.path, map[string]string{"command": "uptime"}, 409)
	a.post(a.path, map[string]string{"receipt": a.owner.Link}, 404)
	a.post(a.path, map[string]string{"action": "approve", "receipt": submitted.Receipt}, 400)
	a.decide("approve", "stale", 409)
	wrong := a.owner
	wrong.Action, wrong.Receipt, wrong.ReviewKey = "approve", submitted.Receipt, a.owner.Link
	a.post("/api/ai", wrong, 403)
	current := a.decide("status", "", 200).Job
	if current == nil || current.Command != "wait-for-network" || current.State != "pending" || len(a.ran) > 0 {
		t.Fatal("unapproved command or changed proposal")
	}
	a.decide("approve", submitted.Receipt, 200)
	a.decide("approve", submitted.Receipt, 409)
	a.waitFor("simulated command to start", func() bool { return len(a.ran) > 0 })
	a.disconnect()
	if job := a.post(a.path, map[string]string{"receipt": submitted.Receipt}, 200); job.State != "running" {
		t.Fatal("browser disconnect interrupted work")
	}
	a.resume <- struct{}{}
	res := a.result(submitted.Receipt).Result
	if res.ExitCode != 7 || !strings.Contains(res.Output, "test stdout: wait-for-network") || !strings.Contains(res.Output, "test stderr") || res.Error != "" || res.Truncated {
		t.Fatalf("unexpected result: %+v", res)
	}
	next := a.post(a.path, map[string]string{"command": "uptime"}, 202)
	if next.State != "pending" {
		t.Fatal("checks should be off by default")
	}
	a.result(submitted.Receipt)
	a.decide("approve", submitted.Receipt, 409)
	a.decide("reject", next.Receipt, 200)
	if a.post(a.path, map[string]string{"receipt": next.Receipt}, 200).State != "rejected" || len(a.ran) != 1 {
		t.Fatal("rejected command ran")
	}
	next = a.post(a.path, map[string]string{"command": "long-output"}, 202)
	a.decide("approve", next.Receipt, 200)
	res = a.result(next.Receipt).Result
	if !res.Truncated || len(res.Output) != 32<<10 || res.ExitCode != 7 {
		t.Fatal("SSH output wasn't drained and bounded")
	}
	a.decide("revoke", "", 200)
	a.post(a.path, map[string]string{"receipt": next.Receipt}, 410)
	a.waitFor("revoked lease release", func() bool { return len(a.reg.slots) == 0 })
}

func TestAIOptInChecksAndExpiry(t *testing.T) {
	a := startAIHarness(t, true)
	a.disconnect()
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, httptest.NewRequest("GET", a.path, nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "Pre-approved exact commands") {
		t.Fatal("missing instructions for checks")
	}
	for _, cmd := range []string{"uptime; pwd", "free -h && whoami", "df -h /tmp", "uptime "} {
		job := a.post(a.path, map[string]string{"command": cmd}, 202)
		if job.State != "pending" {
			t.Fatalf("incorrectly preapproved %q", cmd)
		}
		a.decide("reject", job.Receipt, 200)
	}
	if len(a.ran) != 0 {
		t.Fatal("unapproved command reached SSH")
	}
	for _, cmd := range []string{"uptime", "free -h", "df -h /"} {
		a.reg.mu.Lock()
		a.reg.assists[a.owner.Token].nextCheck = time.Time{}
		a.reg.mu.Unlock()
		job := a.post(a.path, map[string]string{"command": cmd}, 202)
		if job.State != "running" {
			t.Fatal("preapproved check not running")
		}
		if got := a.result(job.Receipt); !strings.Contains(got.Result.Output, cmd) {
			t.Fatal("wrong command")
		}
		a.post(a.path, map[string]string{"command": cmd}, 429)
	}
	a.reg.mu.Lock()
	a.reg.assists[a.owner.Token].expires = time.Now().Add(-time.Second)
	a.reg.mu.Unlock()
	a.post(a.path, map[string]string{"command": "uptime"}, 410)
	a.decide("status", "", 410)
	a.decide("create", "", 409)
	a.reg.reapAt(time.Now())
	if len(a.reg.slots) != 0 {
		t.Fatal("expired lease leaked a session")
	}
}

func TestAIValidationAndIsolation(t *testing.T) {
	a := startAIHarness(t, false)
	for _, cmd := range []string{"", " ", "uptime\nwhoami", "a\x00b", "echo \u202etext", strings.Repeat("s", 2049)} {
		a.post(a.path, map[string]string{"command": cmd}, 400)
	}
	a.post(a.path, map[string]string{"command": strings.Repeat("x", 9000)}, 413)
	a.post("/ai/not-a-link", map[string]string{"command": "uptime"}, 410)
	for _, tc := range []struct {
		origin, typ string
		want        int
	}{{"https://other.test", "application/json", 403}, {"", "text/plain", 415}} {
		r := httptest.NewRequest("POST", a.path, strings.NewReader(`{"command":"uptime"}`))
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Content-Type", tc.typ)
		w := httptest.NewRecorder()
		a.h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatal(w.Code)
		}
	}
	if a.decide("status", "", 200).Job != nil {
		t.Fatal("invalid submission changed state")
	}
	a.decide("revoke", "", 200)
	next := a.decide("create", "", 200)
	if next.Link == a.owner.Link {
		t.Fatal("revoked link reused")
	}
	a.decide("revoke", "", 410)
	a.post(a.path, map[string]string{"command": "uptime"}, 410)
	a.reg.Remove(a.owner.Token)
	a.post("/ai/"+next.Link, map[string]string{"command": "uptime"}, 410)
}

func TestAIRevokeWhileRunningDoesNotFreeSlotEarly(t *testing.T) {
	a := startAIHarness(t, false)
	job := a.post(a.path, map[string]string{"command": "wait-for-network"}, 202)
	a.decide("approve", job.Receipt, 200)
	a.waitFor("command to start", func() bool { return len(a.ran) == 1 })
	a.disconnect()
	a.decide("revoke", "", 200)
	a.post(a.path, map[string]string{"receipt": job.Receipt}, 410)
	a.post(a.path, map[string]string{"command": "uptime"}, 410)
	if len(a.reg.slots) != 1 {
		t.Fatal("revocation interrupted an approved command")
	}
	a.resume <- struct{}{}
	a.waitFor("release after in-flight job", func() bool { return len(a.reg.slots) == 0 })
}

func TestAIExpiryLeavesActiveTerminalAlone(t *testing.T) {
	a := startAIHarness(t, false)
	a.reg.mu.Lock()
	a.reg.assists[a.owner.Token].expires = time.Now().Add(-time.Second)
	a.reg.mu.Unlock()
	a.reg.reapAt(time.Now())
	a.post(a.path, map[string]string{"command": "uptime"}, 410)
	if _, ok := a.reg.Get(a.owner.Token); !ok || len(a.reg.slots) != 1 {
		t.Fatal("link expiry closed an active terminal")
	}
	if next := a.decide("create", "", 200); next.Link == a.owner.Link {
		t.Fatal("expired invitation was reissued")
	}
}

func (a *aiHarness) enablePairing() {
	a.t.Helper()
	a.decide("revoke", "", 200)
	a.owner.PairMode = true
	a.owner.Link = ""
	reply := a.decide("create", "", 200)
	if !reply.PairMode || reply.Paired || reply.Checks {
		a.t.Fatal("pairing must start unapproved")
	}
	a.owner.Link = reply.Link
	a.path = "/ai/" + reply.Link
}

func TestAIPairedAccountRequiresOwnerAndSeparateClientKey(t *testing.T) {
	a := startAIHarness(t, false)
	pair := map[string]string{"pair": "request"}
	a.post(a.path, pair, 403)
	ordinary := a.post(a.path, map[string]string{"command": "pwd"}, 202)
	a.decide("grant", ordinary.Receipt, 400)
	a.enablePairing()
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, httptest.NewRequest("GET", a.path, nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), `id="pair"`) || !strings.Contains(w.Body.String(), "clientKey") || strings.Contains(w.Body.String(), "All commands need individual") {
		t.Fatalf("pair instructions missing: %s", w.Body.String())
	}
	job := a.post(a.path, pair, 202)
	if !job.Pairing || job.State != "pending" || len(job.PairCode) != 8 || len(job.ClientKey) != 32 || job.ClientKey == job.Receipt {
		t.Fatal("missing distinct pairing capabilities")
	}
	a.post(a.path, pair, 409)
	cmd := map[string]string{"command": "pwd", "clientKey": job.ClientKey}
	a.post(a.path, cmd, 403)
	status := a.decide("status", "", 200)
	if status.ClientKey != "" || status.PairCode != "" || status.Paired || status.Job == nil || !status.Job.Pairing {
		t.Fatal("approval bypass or secret leaked to owner")
	}
	poll := a.post(a.path, map[string]string{"receipt": job.Receipt}, 200)
	if poll.ClientKey != "" || poll.PairCode != "" {
		t.Fatal("replayed client secret")
	}
	a.decide("approve", job.Receipt, 400)
	a.decide("grant", job.Receipt, 409)
	a.owner.PairCode = "INVALID!"
	a.decide("grant", job.Receipt, 409)
	a.owner.PairCode = job.PairCode
	wrong := a.owner
	wrong.ReviewKey, wrong.Action, wrong.Receipt = job.ClientKey, "grant", job.Receipt
	a.post("/api/ai", wrong, 403)
	a.decide("grant", "stale", 409)
	a.post(a.path, cmd, 403)
	if len(a.ran) > 0 {
		t.Fatal("pair request reached SSH")
	}
	grant := a.decide("grant", job.Receipt, 200)
	if !grant.Paired || grant.Job.State != "paired" || grant.ClientKey != "" {
		t.Fatal("failed to authorize the client")
	}
	a.decide("grant", job.Receipt, 409)
	a.post(a.path, pair, 409)
	if got := a.post(a.path, map[string]string{"receipt": job.Receipt}, 200); got.State != "paired" || got.ClientKey != "" {
		t.Fatal("invalid pairing receipt")
	}
	a.disconnect()
	a.post(a.path, map[string]string{"command": "pwd"}, 403)
	for _, wrongKey := range []string{job.PairCode, job.Receipt, a.owner.Link, ""} {
		a.post(a.path, map[string]string{"command": "pwd", "clientKey": wrongKey}, 403)
	}
	for _, name := range []string{"pwd", "id -u"} {
		a.reg.mu.Lock()
		a.reg.assists[a.owner.Token].nextCheck = time.Time{}
		a.reg.mu.Unlock()
		cmd["command"] = name
		started := a.post(a.path, cmd, 202)
		if started.State != "running" {
			t.Fatal("paired client still requires per-command approval")
		}
		if !strings.Contains(a.result(started.Receipt).Result.Output, name) {
			t.Fatal("unexpected result")
		}
		a.post(a.path, cmd, 429)
	}
	status = a.decide("status", "", 200)
	if len(a.ran) != 2 || strings.Join(status.Recent, ",") != "pwd,id -u" || !status.Paired {
		t.Fatal("missing owner history")
	}
	a.decide("revoke", "", 200)
	a.post(a.path, cmd, 410)
	a.waitFor("paired lease release", func() bool { return len(a.reg.slots) == 0 })
}

func TestAIRejectPairAndNoKeyReuse(t *testing.T) {
	a := startAIHarness(t, false)
	a.enablePairing()
	pair := map[string]string{"pair": "request"}
	old := a.post(a.path, pair, 202)
	a.decide("reject", old.Receipt, 200)
	if a.post(a.path, map[string]string{"receipt": old.Receipt}, 200).State != "rejected" {
		t.Fatal("unreported rejection")
	}
	current := a.post(a.path, pair, 202)
	if old.ClientKey == current.ClientKey {
		t.Fatal("reused rejected key")
	}
	a.owner.PairCode = current.PairCode
	a.decide("grant", old.Receipt, 409)
	a.decide("grant", current.Receipt, 200)
	a.post(a.path, map[string]string{"command": "pwd", "clientKey": old.ClientKey}, 403)
	a.reg.mu.Lock()
	a.reg.assists[a.owner.Token].expires = time.Now().Add(-time.Second)
	a.reg.mu.Unlock()
	a.post(a.path, map[string]string{"command": "pwd", "clientKey": current.ClientKey}, 410)
	if len(a.ran) != 0 {
		t.Fatal("rejected or expired session executed commands")
	}
}

func TestAIManagerSurvivesBrowserRestartAndIdle(t *testing.T) {
	a := startAIHarness(t, false)
	// Read only the Set-Cookie into a fresh browser, without the terminal's
	// token or private approval key. Repeating create must not renew.
	original := a.decide("status", "", 200)
	if left := time.Until(original.Expires); left < 29*time.Minute || left > 30*time.Minute {
		t.Fatalf("unexpected initial lease: %v", left)
	}
	body, _ := json.Marshal(a.owner)
	req := httptest.NewRequest("POST", "https://gateway.test/api/ai", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, req)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal("manager capability not issued")
	}
	cookie := cookies[0]
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/api/ai/manage" || cookie.MaxAge <= 0 || cookie.Value == a.owner.ReviewKey {
		t.Fatal("unsafe management cookie")
	}
	a.disconnect()
	a.reg.mu.Lock()
	s := a.reg.m[a.owner.Token]
	s.IdleTimeout = time.Nanosecond
	s.MaxLifetime = 3 * time.Hour
	a.reg.assists[a.owner.Token].limit = s.AliveStart().Add(3 * time.Hour)
	a.reg.mu.Unlock()
	a.reg.reapAt(time.Now().Add(15 * time.Minute))
	if len(a.reg.slots) != 1 {
		t.Fatal("active lease reaped on normal idle timeout")
	}
	manage := func(c *http.Cookie, action, id string, expires time.Time, want int) []managedAI {
		t.Helper()
		data, _ := json.Marshal(map[string]any{"action": action, "id": id, "expectedExpiry": expires})
		r := httptest.NewRequest("POST", "https://gateway.test/api/ai/manage", bytes.NewReader(data))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-WebSSH-Manage", "1")
		r.Header.Set("Origin", "https://gateway.test")
		if c != nil {
			r.AddCookie(c)
		}
		w := httptest.NewRecorder()
		a.h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("manage %s got %d want %d: %s", action, w.Code, want, w.Body.String())
		}
		for _, secret := range []string{a.owner.Token, a.owner.ReviewKey, a.owner.Link, cookie.Value} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatal("manager exposed terminal or guest capabilities")
			}
		}
		var res struct{ Links []managedAI }
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		return res.Links
	}
	zero := time.Time{}
	if len(manage(nil, "list", "", zero, 200)) != 0 {
		t.Fatal("guest saw owner list")
	}
	rows := manage(cookie, "list", "", zero, 200)
	if len(rows) != 1 || !rows[0].Expires.Equal(original.Expires) {
		t.Fatal("could not recover original invitation")
	}
	id := rows[0].ID
	wrong := *cookie
	wrong.Value = a.owner.Link
	manage(&wrong, "revoke", id, zero, 410)
	manage(cookie, "grant", id, zero, 403)
	manage(cookie, "extend", id, zero, 409)
	extended := manage(cookie, "extend", id, original.Expires, 200)[0]
	if !extended.Expires.Equal(original.Expires.Add(30 * time.Minute)) {
		t.Fatal("renewal was not additive")
	}
	manage(cookie, "extend", id, original.Expires, 409)
	owner := a.owner
	owner.Action = "extend"
	owner.ExpectedExpiry = extended.Expires
	got := a.post("/api/ai", owner, 200)
	if !got.Expires.Equal(extended.Expires.Add(30*time.Minute)) || got.Link != a.owner.Link {
		t.Fatal("terminal and home controls disagree")
	}
	a.post("/api/ai", owner, 409)
	rows = manage(cookie, "list", "", zero, 200)
	for i := 0; i < 5 && rows[0].NextExpiry.After(rows[0].Expires); i++ {
		rows = manage(cookie, "extend", id, rows[0].Expires, 200)
	}
	if !rows[0].Expires.Equal(s.AliveStart().Add(3 * time.Hour)) {
		t.Fatal("renewal exceeded SSH lifetime")
	}
	manage(cookie, "extend", id, rows[0].Expires, 409)
	manage(cookie, "revoke", id, zero, 200)
	a.post(a.path, map[string]string{"command": "uptime"}, 410)
	manage(cookie, "extend", id, rows[0].Expires, 410)
	a.waitFor("managed lease release", func() bool { return len(a.reg.slots) == 0 })
}
