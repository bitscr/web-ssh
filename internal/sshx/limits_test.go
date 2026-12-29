package sshx

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestCopyLimitedNeverWritesOverflowByte(t *testing.T) {
	for _, tc := range []struct {
		source, want string
		limit        int64
		exceeds      bool
	}{
		{"", "", 0, false}, {"a", "", 0, true}, {"abc", "abc", 3, false}, {"ab", "ab", 3, false}, {"abcd", "abc", 3, true},
	} {
		var dst bytes.Buffer
		n, err := CopyLimited(&dst, strings.NewReader(tc.source), tc.limit)
		if n != int64(len(tc.want)) || dst.String() != tc.want || errors.Is(err, ErrSizeLimit) != tc.exceeds || (!tc.exceeds && err != nil) {
			t.Errorf("source %q, limit %d: n=%d output=%q err=%v", tc.source, tc.limit, n, dst.String(), err)
		}
	}
}

func TestNonCanonicalHostKeyEncoding(t *testing.T) {
	for _, bad := range []string{" ", "\r\n", "SHA256:" + strings.Repeat("A", 42) + "B", "SHA256:" + strings.Repeat("A", 42) + "\n"} {
		if _, err := normalizeFingerprint(bad); err == nil {
			t.Errorf("accepted malformed fingerprint %q", bad)
		}
	}
}
