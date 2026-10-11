package sshx

import (
	"strings"
	"testing"
)

// 搜索的纯函数部分(不与 SFTP 服务器交互)在这里测。
// 需要真实远端目录的遍历上限测试放在内部函数的边界上。

func TestBuildMatcherLiteralCaseInsensitiveByDefault(t *testing.T) {
	m, err := buildMatcher("SSL", false, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, s := range []string{"ssl.conf", "SSL.CONF", "SslConf", "my-ssl-cert.pem"} {
		if !m(s) {
			t.Errorf("大小写不敏感应命中 %q", s)
		}
	}
	if m("nginx.conf") {
		t.Error("不应命中 nginx.conf")
	}
}

func TestBuildMatcherCaseSensitive(t *testing.T) {
	m, err := buildMatcher("SSL", false, true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !m("SSL.conf") {
		t.Error("应命中 SSL.conf")
	}
	if m("ssl.conf") {
		t.Error("大小写敏感时不应命中 ssl.conf")
	}
}

func TestBuildMatcherRegex(t *testing.T) {
	m, err := buildMatcher(`^nginx\.conf$`, true, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !m("nginx.conf") {
		t.Error("正则应命中 nginx.conf")
	}
	if m("nginx.conf.bak") {
		t.Error("锚定正则不应命中 nginx.conf.bak")
	}
}

func TestBuildMatcherRegexCaseInsensitivePrefixApplied(t *testing.T) {
	m, err := buildMatcher(`NGINX`, true, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !m("nginx") {
		t.Error("大小写不敏感的正则未加 (?i) 前缀")
	}
}

func TestBuildMatcherRejectsEmptyAndOversized(t *testing.T) {
	if _, err := buildMatcher("", false, false); err == nil {
		t.Error("空搜索词应报错")
	}
	if _, err := buildMatcher("   ", false, false); err == nil {
		t.Error("纯空白搜索词应报错")
	}
	if _, err := buildMatcher(strings.Repeat("a", 257), false, false); err == nil {
		t.Error("超长搜索词应报错")
	}
	if _, err := buildMatcher(strings.Repeat("a", 256), false, false); err != nil {
		t.Errorf("256 字符应放行,实际 %v", err)
	}
}

func TestBuildMatcherRejectsInvalidRegex(t *testing.T) {
	// 非法正则必须报错,不能静默降级成字面量匹配
	if _, err := buildMatcher("([", true, false); err == nil {
		t.Error("非法正则应报错")
	}
}

func TestTruncateLineKeepsShortLinesIntact(t *testing.T) {
	if got := truncateLine("hello", 300); got != "hello" {
		t.Errorf("短行不应改动,实际 %q", got)
	}
}

func TestTruncateLineStripsTrailingCRLF(t *testing.T) {
	if got := truncateLine("hello\r\n", 300); got != "hello" {
		t.Errorf("应去掉行尾 CRLF,实际 %q", got)
	}
}

func TestTruncateLineMarksTruncation(t *testing.T) {
	got := truncateLine(strings.Repeat("a", 400), 300)
	if !strings.HasSuffix(got, "…") {
		t.Errorf("超长行应带截断标记,实际尾部 %q", got[len(got)-3:])
	}
	if len([]rune(got)) > 302 {
		t.Errorf("截断后仍过长: %d runes", len([]rune(got)))
	}
}

func TestTruncateLineDoesNotSplitMultibyteRunes(t *testing.T) {
	// 全中文:按字节裁会把字符切成乱码,必须按 rune 边界。
	// 刻意选 max 不是 3 的倍数(301),否则字节切点正好落在字符边界上,
	// 测试会假绿——这正是这一版最初漏掉的情况。
	for _, max := range []int{301, 299, 1, 2, 4} {
		line := strings.Repeat("中", 200) // 600 字节
		got := truncateLine(line, max)
		if !strings.HasSuffix(got, "…") {
			t.Fatalf("max=%d 应标记截断", max)
		}
		body := strings.TrimSuffix(got, "…")
		for _, r := range body {
			if r != '中' {
				t.Fatalf("max=%d 截断破坏了多字节字符: %q", max, r)
			}
		}
		if len([]rune(body)) > max {
			t.Fatalf("max=%d 截断后字符数超出: %d", max, len([]rune(body)))
		}
	}
}

func TestSearchLimitsAreBounded(t *testing.T) {
	// 这些上限是安全边界,不能被改成无界
	if searchMaxDepth <= 0 || searchMaxDepth > 64 {
		t.Errorf("searchMaxDepth 越界: %d", searchMaxDepth)
	}
	if searchMaxVisited <= 0 {
		t.Errorf("searchMaxVisited 必须为正: %d", searchMaxVisited)
	}
	if searchMaxResults <= 0 || searchMaxResults > 1000 {
		t.Errorf("searchMaxResults 越界: %d", searchMaxResults)
	}
	if searchMaxFileBytes <= 0 {
		t.Errorf("searchMaxFileBytes 必须为正: %d", searchMaxFileBytes)
	}
}
