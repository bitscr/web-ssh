package sshx

import (
	"bytes"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/crypto/ssh"
)

// Exercise ssh.Session.Run and its output pumps with a peer that can delay
// opening a channel or withhold the close acknowledgement. No real-time sleeps.
type reviewTestConn struct {
	ssh.Conn
	next   *reviewTestChannel
	closed bool
}

func (c *reviewTestConn) OpenChannel(string, []byte) (ssh.Channel, <-chan *ssh.Request, error) {
	ch := c.next
	time.Sleep(ch.openDelay)
	return ch, ch.requests, nil
}

func (c *reviewTestConn) Close() error {
	c.closed = true
	close(c.next.requests)
	return nil
}

type reviewTestChannel struct {
	bytes.Buffer
	requests  chan *ssh.Request
	openDelay time.Duration
	executed  bool
	closed    bool
}

func (ch *reviewTestChannel) Close() error          { ch.closed = true; return nil }
func (ch *reviewTestChannel) CloseWrite() error     { return nil }
func (ch *reviewTestChannel) Stderr() io.ReadWriter { return &bytes.Buffer{} }
func (ch *reviewTestChannel) SendRequest(name string, _ bool, _ []byte) (bool, error) {
	ch.executed = name == "exec"
	return true, nil
}

func TestRunReviewedTimeoutOnlyClosesCommandChannel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		slow := &reviewTestChannel{requests: make(chan *ssh.Request)}
		slow.WriteString("started")
		conn := &reviewTestConn{next: slow}
		s := &Session{Client: &ssh.Client{Conn: conn}, attached: true}
		start := time.Now()
		got := s.RunReviewed("slow")
		synctest.Wait()
		if conn.closed {
			t.Fatal("command timeout closed the shared SSH transport")
		}
		defer close(slow.requests) // Peer still hasn't acknowledged Close.
		if !slow.closed || time.Since(start) != 10*time.Minute || got.ExitCode != -1 || got.Output != "started" || !strings.Contains(got.Error, "远端执行状态未知") {
			t.Fatalf("unexpected timeout after %s: %+v", time.Since(start), got)
		}

		// Another command on the very same transport runs past the old 30s limit.
		next := &reviewTestChannel{requests: make(chan *ssh.Request)}
		conn.next = next
		next.WriteString("finished")
		time.AfterFunc(time.Minute, func() {
			next.requests <- &ssh.Request{Type: "exit-status", Payload: ssh.Marshal(struct{ Status uint32 }{0})}
			close(next.requests)
		})
		if got := s.RunReviewed("next"); got.ExitCode != 0 || got.Error != "" || got.Output != "finished" {
			t.Fatalf("subsequent command failed: %+v", got)
		}
	})
}

func TestRunReviewedDoesNotExecuteAfterOpenTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		late := &reviewTestChannel{requests: make(chan *ssh.Request), openDelay: 2 * setupTimeout}
		close(late.requests)
		conn := &reviewTestConn{next: late}
		s := &Session{Client: &ssh.Client{Conn: conn}, attached: true}
		start := time.Now()
		got := s.RunReviewed("late")
		if time.Since(start) != setupTimeout || !strings.Contains(got.Error, "未提交") {
			t.Errorf("unexpected open result after %s: %+v", time.Since(start), got)
		}
		time.Sleep(late.openDelay)
		synctest.Wait()
		if late.executed || !late.closed || conn.closed {
			t.Fatal("a late channel must be closed without sending exec or closing the transport")
		}
	})
}
