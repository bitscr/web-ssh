package ttyd

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// Run never types into the owner's PTY. The fixed bootstrap first proves that
// this is a writable shell, not a login prompt or a read-only terminal. Its
// printable echo cannot match the binary markers. The approved line is data
// for read -r, never interpolated into the bootstrap or interpreted by readline.
func (e *Endpoint) Run(parent context.Context, command string, out io.Writer) (int, error) {
	if len(command) == 0 || len(command) > 2048 || strings.IndexFunc(command, func(r rune) bool { return !unicode.IsPrint(r) }) >= 0 {
		return -1, errors.New("ttyd 只支持单行可打印命令（最多 2048 字节）")
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	setup, stopSetup := context.WithTimeout(ctx, setupTimeout)
	c, err := e.open(setup)
	stopSetup()
	if err != nil {
		return -1, err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	var nonce [16]byte
	rand.Read(nonce[:])
	id := hex.EncodeToString(nonce[:])
	// Keep the channel open until the gateway has drained the exit marker.
	// Disable PTY echo and output rewriting so only the command's bytes return.
	probe := fmt.Sprintf(` /bin/sh -c 'stty -echo -opost icanon || exit 1; printf "\036%s\037"; IFS= read -r line || exit 1; /bin/sh -c "$line" </dev/null; printf "\036%s:%%d\037" "$?"; IFS= read -r hold'`, id, id)
	_ = c.ws.SetReadDeadline(time.Now().Add(6 * time.Second))
	if _, err = io.WriteString(c, probe+"\r"); err != nil {
		return -1, errors.New("ttyd 无法写入独立终端，未提交命令")
	}
	reader := bufio.NewReader(c)
	if err = until(reader, []byte("\x1e"+id+"\x1f"), io.Discard); err != nil {
		return -1, errors.New("ttyd 未就绪，未提交命令：需要 -W、独立的 sh/bash 终端和 stty，不能是登录提示或共享窗口")
	}
	deadline, _ := ctx.Deadline()
	_ = c.ws.SetReadDeadline(deadline)
	if ctx.Err() != nil {
		return -1, errors.New("ttyd 会话已结束，未提交命令")
	}
	unknown := errors.New("ttyd 命令超时或通道异常，远端执行状态未知，请先核实再重试")
	if _, err = io.WriteString(c, command+"\n"); err != nil {
		return -1, unknown
	}
	if err = until(reader, []byte("\x1e"+id+":"), out); err != nil {
		return -1, unknown
	}
	code, err := reader.ReadSlice('\x1f')
	if err != nil || len(code) < 2 || len(code) > 4 {
		return -1, unknown
	}
	exit, err := strconv.ParseUint(string(code[:len(code)-1]), 10, 8)
	if err != nil {
		return -1, unknown
	}
	return int(exit), nil
}

// Read through a marker even if split across frames. Do not accumulate lines:
// prompts and command output can be arbitrarily large or contain no newlines.
func until(r *bufio.Reader, marker []byte, dst io.Writer) error {
	for {
		chunk, err := r.ReadSlice(marker[0])
		if err == nil {
			rest, _ := r.Peek(len(marker) - 1)
			if bytes.Equal(rest, marker[1:]) {
				_, _ = r.Discard(len(rest))
				_, err = dst.Write(chunk[:len(chunk)-1])
				return err
			}
		}
		if _, werr := dst.Write(chunk); werr != nil {
			return werr
		}
		if err != nil && err != bufio.ErrBufferFull {
			return err
		}
	}
}
