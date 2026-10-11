package sshx

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// newTestHostKey 每个测试现场生成一把 ed25519 主机密钥。
// 不要硬编码密钥字面量:一旦写错就是签名校验失败,排查成本远高于生成。
func newTestHostKey(t *testing.T) ssh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成测试主机密钥失败: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("构造 signer 失败: %v", err)
	}
	return signer
}

// 端到端:起一个真实的进程内 SSH + SFTP 服务器,让 s.Search 走真正的遍历循环。
// 纯函数测试覆盖不到遍历上限、符号链接跳过、二进制跳过这些路径,
// 而它们恰好是安全边界所在,必须用真实连接验证。
func startTestSFTP(t *testing.T, root string) (*SFTPSession, func()) {
	t.Helper()

	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(newTestHostKey(t))

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("监听失败: %v", err)
	}

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go serveTestConn(conn, cfg, root)
		}
	}()

	client, err := ssh.Dial("tcp", ln.Addr().String(), &ssh.ClientConfig{
		User:            "tester",
		Auth:            []ssh.AuthMethod{ssh.Password("x")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		ln.Close()
		t.Fatalf("SSH 连接失败: %v", err)
	}
	sc, err := sftp.NewClient(client)
	if err != nil {
		client.Close()
		ln.Close()
		t.Fatalf("SFTP 客户端失败: %v", err)
	}

	s := &SFTPSession{Token: "test", sshClient: client, client: sc}
	return s, func() {
		sc.Close()
		client.Close()
		ln.Close()
	}
}

func serveTestConn(conn net.Conn, cfg *ssh.ServerConfig, root string) {
	sshConn, chans, reqs, err := ssh.NewServerConn(conn, cfg)
	if err != nil {
		return
	}
	defer sshConn.Close()
	go ssh.DiscardRequests(reqs)
	for newChan := range chans {
		if newChan.ChannelType() != "session" {
			newChan.Reject(ssh.UnknownChannelType, "only session")
			continue
		}
		ch, requests, err := newChan.Accept()
		if err != nil {
			continue
		}
		go func() {
			for req := range requests {
				if req.Type != "subsystem" && req.Type != "exec" {
					req.Reply(false, nil)
					continue
				}
				req.Reply(true, nil)
				srv, err := sftp.NewServer(ch, sftp.WithServerWorkingDirectory(root))
				if err != nil {
					ch.Close()
					return
				}
				_ = srv.Serve()
				ch.Close()
			}
		}()
	}
}

func writeTree(t *testing.T, root string) {
	t.Helper()
	mk := func(p, content string) {
		full := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mk("nginx.conf", "server_name example.com;\n")
	mk("site.conf", "listen 443;\n")
	mk("notes.txt", "unrelated\n")
	mk("sub/site.conf", "listen 80;\n")
	mk("sub/deep/app.log", "line1\nNEEDLE here\nline3\n")
	mk("blob.bin", "binary\x00data")
}

func newTestSession(t *testing.T) (*SFTPSession, string, func()) {
	t.Helper()
	root := t.TempDir()
	writeTree(t, root)
	s, cleanup := startTestSFTP(t, root)
	// 注意:pkg/sftp 的 WithServerWorkingDirectory 只影响相对路径,
	// 绝对路径仍落在真实文件系统上。所以测试必须显式把 temp 根传进 Search,
	// 传 "/" 会去遍历整台机器的根目录(既慢又会命中无关系统文件)。
	return s, root, cleanup
}

func TestSearchFilenameRecursive(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	res, err := s.Search(context.Background(), root, "site.conf", false, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	var paths []string
	for _, m := range res.Matches {
		paths = append(paths, m.Path)
	}
	joined := strings.Join(paths, ",")
	if !strings.Contains(joined, "site.conf") {
		t.Errorf("应命中根下的 site.conf,实际 %v", paths)
	}
	if !strings.Contains(joined, "sub/site.conf") {
		t.Errorf("递归应命中子目录的 site.conf,实际 %v", paths)
	}
	if strings.Contains(joined, "notes.txt") {
		t.Errorf("不应命中无关文件,实际 %v", paths)
	}
}

func TestSearchIsCaseInsensitiveByDefault(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	res, err := s.Search(context.Background(), root, "SITE.CONF", false, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(res.Matches) == 0 {
		t.Error("默认应大小写不敏感,应命中 site.conf")
	}
}

func TestSearchContentFindsLineNumbers(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	res, err := s.Search(context.Background(), root, "NEEDLE", true, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(res.Matches) == 0 {
		t.Fatal("内容搜索应命中 app.log 里的 NEEDLE")
	}
	m := res.Matches[0]
	if m.Line != 2 {
		t.Errorf("行号应为 2,实际 %d", m.Line)
	}
	if !strings.Contains(m.Text, "NEEDLE") {
		t.Errorf("命中行文本应包含关键词,实际 %q", m.Text)
	}
}

func TestSearchContentSkipsBinaryFiles(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	// 二进制文件里含 "binary" 字样,但不应被当作文本命中
	res, err := s.Search(context.Background(), root, "binary", true, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	for _, m := range res.Matches {
		if strings.Contains(m.Path, "blob.bin") {
			t.Errorf("二进制文件不应被内容搜索命中: %+v", m)
		}
	}
}

func TestSearchEmptyQueryRejected(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	if _, err := s.Search(context.Background(), root, "", false, false, false); err == nil {
		t.Error("空搜索词应报错")
	}
	if _, err := s.Search(context.Background(), root, "   ", false, false, false); err == nil {
		t.Error("纯空白搜索词应报错")
	}
}

func TestSearchInvalidRegexRejected(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	if _, err := s.Search(context.Background(), root, "([", false, true, false); err == nil {
		t.Error("非法正则应报错")
	}
}

func TestSearchRegexWorks(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	res, err := s.Search(context.Background(), root, `^site\.conf$`, false, true, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(res.Matches) == 0 {
		t.Error("正则应命中 site.conf")
	}
}

func TestSearchHonoursContextCancellation(t *testing.T) {
	s, root, cleanup := newTestSession(t)
	defer cleanup()

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // 立刻取消
	res, err := s.Search(ctx, root, "site", false, false, false)
	if err != nil {
		t.Fatalf("取消不应是错误,实际 %v", err)
	}
	if !res.TimedOut {
		t.Error("上下文已取消时应标记 TimedOut")
	}
}

func TestSearchResultCountIsCapped(t *testing.T) {
	root := t.TempDir()
	// 造出超过上限的命中
	for i := 0; i < searchMaxResults+50; i++ {
		p := filepath.Join(root, "hit-"+strings.Repeat("x", 3)+string(rune('a'+i%26))+strings.Repeat("y", i%7)+"-"+itoaTest(i)+".conf")
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s, cleanup := startTestSFTP(t, root)
	defer cleanup()

	res, err := s.Search(context.Background(), root, ".conf", false, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	if len(res.Matches) > searchMaxResults {
		t.Errorf("结果数应被限制在 %d,实际 %d", searchMaxResults, len(res.Matches))
	}
	if !res.Limited {
		t.Error("达到上限应标记 Limited")
	}
}

func itoaTest(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
func TestSearchRespectsDepthLimit(t *testing.T) {
	root := t.TempDir()
	// 造一条比 searchMaxDepth 更深的链,把标记文件放在超出上限的层
	deep := root
	for i := 0; i < searchMaxDepth+3; i++ {
		deep = filepath.Join(deep, "d"+itoaTest(i))
		if err := os.MkdirAll(deep, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(deep, "toodeep.conf"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 同时在上限之内放一个,证明搜索本身是工作的(避免测试因整体失败而假绿)
	if err := os.WriteFile(filepath.Join(root, "d0", "inscope.conf"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	s, cleanup := startTestSFTP(t, root)
	defer cleanup()

	res, err := s.Search(context.Background(), root, ".conf", false, false, false)
	if err != nil {
		t.Fatalf("搜索失败: %v", err)
	}
	var foundShallow, foundDeep bool
	for _, m := range res.Matches {
		if strings.Contains(m.Path, "inscope.conf") {
			foundShallow = true
		}
		if strings.Contains(m.Path, "toodeep.conf") {
			foundDeep = true
		}
	}
	if !foundShallow {
		t.Error("上限之内的文件应被找到(说明搜索确实在跑)")
	}
	if foundDeep {
		t.Errorf("超过 %d 层的文件不应被搜到,否则遍历深度无上限", searchMaxDepth)
	}
}

// TestSearchDoesNotFollowSymlinks 是一条性质测试,不是针对 isLink 那道 continue 的
// 变异护栏:符号链接条目的 IsDir() 本就为 false,压根不会进遍历栈,所以删掉那句
// continue 测试也照样绿。它真正防的是"某天有人把判目录的条件改成跟随链接解析",
// 那时自指环会让搜索超时或逃出起始目录。
func TestSearchDoesNotFollowSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	// 目标在起始目录之外,且名字会命中搜索词
	if err := os.WriteFile(filepath.Join(outside, "escape.conf"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "local.conf"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// 指向目录外部的符号链接
	if err := os.Symlink(outside, filepath.Join(root, "escape-link")); err != nil {
		t.Skipf("本环境不支持符号链接: %v", err)
	}
	// 自指环,若跟随会无限递归
	if err := os.Symlink(root, filepath.Join(root, "self-link")); err != nil {
		t.Skipf("本环境不支持符号链接: %v", err)
	}

	s, cleanup := startTestSFTP(t, root)
	defer cleanup()

	done := make(chan *SearchResult, 1)
	go func() {
		res, err := s.Search(context.Background(), root, ".conf", false, false, false)
		if err != nil {
			done <- nil
			return
		}
		done <- res
	}()

	select {
	case res := <-done:
		if res == nil {
			t.Fatal("搜索出错")
		}
		var foundLocal bool
		for _, m := range res.Matches {
			if strings.Contains(m.Path, "escape-link") {
				t.Errorf("不应跟随符号链接搜到目录外内容: %+v", m)
			}
			if strings.Contains(m.Path, "local.conf") {
				foundLocal = true
			}
		}
		if !foundLocal {
			t.Error("符号链接存在时,普通文件仍应被搜到")
		}
	case <-time.After(15 * time.Second):
		t.Fatal("搜索未在 15s 内返回:很可能跟随符号链接形成了环")
	}
}
