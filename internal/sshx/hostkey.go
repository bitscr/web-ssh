package sshx

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"net"
	"strings"

	"golang.org/x/crypto/ssh"
)

// HostKeyRequired aborts key exchange before SSH user authentication. The
// caller may retry with a pin only after independently verifying the key.
type HostKeyRequired struct{ Fingerprint string }

func (e *HostKeyRequired) Error() string { return "请先核对 SSH 主机指纹: " + e.Fingerprint }

func makeHostKeyCallback(spec ConnSpec, capture func(ssh.PublicKey)) (ssh.HostKeyCallback, string, error) {
	expected, err := normalizeFingerprint(spec.Fingerprint)
	if err != nil {
		return nil, "", err
	}
	return func(host string, remote net.Addr, key ssh.PublicKey) error {
		if key == nil {
			return fmt.Errorf("服务器未提供主机公钥")
		}
		actual := ssh.FingerprintSHA256(key)
		if expected == "" {
			return &HostKeyRequired{Fingerprint: actual}
		}
		if subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) != 1 {
			return fmt.Errorf("主机密钥不匹配:服务器 %s ≠ 已保存 %s(可能被中间人攻击,或服务器重装系统)", actual, expected)
		}
		if capture != nil {
			capture(key)
		}
		return nil
	}, expected, nil
}

// Only the canonical, unpadded OpenSSH SHA-256 representation is accepted.
func normalizeFingerprint(value string) (string, error) {
	if value == "" {
		return "", nil
	}
	encoded, ok := strings.CutPrefix(value, "SHA256:")
	if ok && len(encoded) == base64.RawStdEncoding.EncodedLen(sha256.Size) {
		digest, err := base64.RawStdEncoding.Strict().DecodeString(encoded)
		if err == nil && len(digest) == sha256.Size {
			return value, nil
		}
	}
	return "", fmt.Errorf("主机指纹格式无效，必须是完整、规范的 SHA256 指纹")
}
