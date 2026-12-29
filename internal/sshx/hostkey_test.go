package sshx

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"testing"

	"golang.org/x/crypto/ssh"
)

func TestNormalizeFingerprintRequiresCompleteSHA256(t *testing.T) {
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i)
	}
	fp := "SHA256:" + base64.RawStdEncoding.EncodeToString(keyBytes)
	got, err := normalizeFingerprint(fp)
	if err != nil || got != fp {
		t.Fatalf("normalizeFingerprint(%q) = %q, %v", fp, got, err)
	}
	for _, bad := range []string{
		"SHA256:", "SHA1:abc", "SHA256:short",
		"SHA256:" + base64.RawStdEncoding.EncodeToString(keyBytes[:31]),
		" SHA256:" + base64.RawStdEncoding.EncodeToString(keyBytes),
		"SHA256:" + base64.RawStdEncoding.EncodeToString(keyBytes) + " ",
		"SHA256/" + base64.RawStdEncoding.EncodeToString(keyBytes),
		"SHA256:" + base64.StdEncoding.EncodeToString(keyBytes),
		"SHA256:" + base64.RawStdEncoding.EncodeToString(keyBytes)[:10] + "\n" + base64.RawStdEncoding.EncodeToString(keyBytes)[10:],
	} {
		if _, err := normalizeFingerprint(bad); err == nil {
			t.Errorf("normalizeFingerprint(%q) accepted an invalid pin", bad)
		}
	}
}

func TestHostKeyCallbackPinsAndCapturesFullKey(t *testing.T) {
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pub, err := ssh.NewPublicKey(&private.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	fp := ssh.FingerprintSHA256(pub)

	var captured ssh.PublicKey
	cb, normalized, err := makeHostKeyCallback(ConnSpec{Fingerprint: fp}, func(key ssh.PublicKey) {
		captured = key
	})
	if err != nil {
		t.Fatal(err)
	}
	if normalized != fp {
		t.Fatalf("normalized pin = %q, want %q", normalized, fp)
	}
	if err := cb("example", nil, pub); err != nil {
		t.Fatalf("matching host key rejected: %v", err)
	}
	if captured == nil || string(captured.Marshal()) != string(pub.Marshal()) {
		t.Fatal("host callback did not capture the complete public key")
	}

	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	otherPub, err := ssh.NewPublicKey(&other.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := cb("example", nil, otherPub); err == nil {
		t.Fatal("mismatching host key was accepted")
	}
}

func TestHostKeyCallbackRejectsMissingKey(t *testing.T) {
	cb, _, err := makeHostKeyCallback(ConnSpec{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := cb("example", nil, nil); err == nil {
		t.Fatal("host-key callback accepted a missing public key")
	}
}
