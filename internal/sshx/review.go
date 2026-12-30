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

const reviewOutputLimit = 32 << 10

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
	if s.endpoint != nil && s.HasAttached() {
		s.Touch()
		var out reviewOutput
		exit, err := s.endpoint.Run(s.lifetime, command, &out)
		result.ExitCode, result.Output, result.Truncated = exit, out.buf.String(), out.truncated
		if err != nil {
			result.Error = err.Error()
		}
		return result
	}
	if s.Client == nil || !s.HasAttached() {
		result.Error = "终端会话已断开"
		return result
	}
	s.Touch()
	// Stop just this channel normally. As with monitor probes, a peer can
	// also stall channel creation or ignore Close; bound the transport too.
	deadline := time.Now().Add(30 * time.Second)
	fallback := time.AfterFunc(time.Until(deadline)+2*time.Second, func() { _ = s.Client.Close() })
	defer fallback.Stop()
	ch, err := s.Client.NewSession()
	if err != nil {
		result.Error = "无法打开 SSH 命令通道"
		return result
	}
	defer ch.Close()
	if !time.Now().Before(deadline) {
		result.Error = "打开 SSH 命令通道超时"
		return result
	}
	var out reviewOutput
	ch.Stdout, ch.Stderr = &out, &out
	timer := time.AfterFunc(time.Until(deadline), func() { _ = ch.Close() })
	err = ch.Run(command)
	var exit *ssh.ExitError
	switch {
	case !timer.Stop():
		result.Error = "命令超时，远端执行状态未知"
	case err == nil:
		result.ExitCode = 0
	case errors.As(err, &exit) && exit.ExitStatus() >= 0:
		result.ExitCode = exit.ExitStatus()
	default:
		result.Error = "SSH 命令通道异常，远端执行状态未知"
	}
	result.Output, result.Truncated = out.buf.String(), out.truncated
	return result
}
