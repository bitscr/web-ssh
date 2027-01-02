package sshx

import (
	"bytes"
	"errors"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// Only the output of the approved exec channel is shared. The interactive
// terminal's input, scrollback and working directory are never used here.
type ReviewedResult struct {
	Output    string `json:"output"`
	ExitCode  int    `json:"exitCode"`
	Truncated bool   `json:"truncated"`
	Error     string `json:"error,omitempty"`
}

const (
	reviewOutputLimit = 32 << 10
	reviewSSHTimeout  = 10 * time.Minute
)

// SSH copies stdout and stderr concurrently. Drain both even after hitting
// the cap so a full channel window cannot block the remote command's exit.
type reviewOutput struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	truncated bool
}

func (o *reviewOutput) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	n := min(len(p), reviewOutputLimit-o.buf.Len())
	o.buf.Write(p[:n])
	o.truncated = o.truncated || n < len(p)
	return len(p), nil
}

func (s *Session) RunReviewed(command string) ReviewedResult {
	result := ReviewedResult{ExitCode: -1}
	if !s.HasAttached() || (s.Client == nil && s.endpoint == nil) {
		result.Error = "终端会话已断开"
		return result
	}
	s.Touch()
	var out reviewOutput
	if s.endpoint != nil {
		exit, err := s.endpoint.Run(s.lifetime, command, &out)
		result.ExitCode, result.Output, result.Truncated = exit, out.buf.String(), out.truncated
		if err != nil {
			result.Error = err.Error()
		}
		return result
	}

	// NewSession has no cancellation API. The unbuffered handoff must succeed
	// before sending exec, so a late open can only close its own channel.
	opened := make(chan *ssh.Session)
	abandoned := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		ch, err := s.Client.NewSession()
		if err != nil {
			done <- err
			return
		}
		ch.Stdout, ch.Stderr = &out, &out
		select {
		case opened <- ch:
			done <- ch.Run(command)
		case <-abandoned:
			_ = ch.Close()
		}
	}()
	var ch *ssh.Session
	select {
	case ch = <-opened:
	case err := <-done:
		result.Error = "无法打开 SSH 命令通道，命令未提交，请检查 SSH 连接"
		var refused *ssh.OpenChannelError
		if errors.As(err, &refused) {
			result.Error = "SSH 服务器拒绝打开命令通道，命令未提交，请检查并发会话限制"
		}
		return result
	case <-time.After(setupTimeout):
		close(abandoned)
		result.Error = "打开 SSH 命令通道超时，命令未提交"
		return result
	}

	select {
	case err := <-done:
		_ = ch.Close()
		var exit *ssh.ExitError
		switch {
		case err == nil:
			result.ExitCode = 0
		case errors.As(err, &exit) && exit.ExitStatus() >= 0:
			result.ExitCode = exit.ExitStatus()
		default:
			result.Error = "SSH 命令通道异常，远端执行状态未知，请先核实再重试"
		}
	case <-time.After(reviewSSHTimeout):
		// Close may stall or go unacknowledged. Never close the transport
		// shared by the PTY and other links, or wait for the peer here.
		go ch.Close()
		result.Error = "命令超时，远端执行状态未知，请先核实再重试"
	}
	// Run may still be draining stdout/stderr after a timeout.
	out.mu.Lock()
	result.Output, result.Truncated = out.buf.String(), out.truncated
	out.mu.Unlock()
	return result
}
