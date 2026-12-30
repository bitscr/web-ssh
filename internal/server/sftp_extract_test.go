package server

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
)

// 真实 HTTP 处理器 + 本地 SSH/SFTP，远端只有内存文件系统，不提供解压命令。
func TestSFTPExtract(t *testing.T) {
	spec, _ := localSSH(t)
	h, _, files := gateway(t)
	s, id, err := files.Create(spec)
	if err != nil {
		t.Fatal(err)
	}
	post := func(token, src, name string, want int) map[string]any {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"path": src, "name": name})
		r := httptest.NewRequest(http.MethodPost, "/api/sftp/extract", bytes.NewReader(body))
		r.URL.RawQuery = url.Values{"token": {token}}.Encode()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var resp map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil || w.Code != want || (want != 200 && resp["error"] == nil) {
			t.Fatalf("extract %q -> %q: got %d, want %d: %s", src, name, w.Code, want, w.Body.String())
		}
		return resp
	}
	put := func(name string, data []byte) {
		t.Helper()
		if _, err := s.StreamUpload(name, bytes.NewReader(data)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(name, want string) {
		t.Helper()
		data, err := s.ReadFile(name)
		if err != nil || string(data) != want {
			t.Fatalf("read %s: got %q, %v", name, data, err)
		}
	}
	const src = "/项目 1.ZIP"
	archive := extractTestZip(t, "目录/测试.txt", "目录/空目录/", "readme")
	put(src, archive)
	post("", src, "out", 400)
	post("expired", src, "out", 400)
	for _, bad := range []string{"", ".", "..", "/other", "../other", "a/b", `a\b`, "a\x00b"} {
		post(id, src, bad, 400)
	}
	post(id, "relative.zip", "out", 400)
	post(id, "/file.txt", "out", 400)
	resp := post(id, src, "输出 1", 200)
	if resp["ok"] != true || resp["path"] != "/输出 1" || resp["files"] != float64(2) {
		t.Fatal(resp)
	}
	read("/输出 1/目录/测试.txt", "目录/测试.txt")
	if info, err := s.Stat("/输出 1/目录/空目录"); err != nil || !info.IsDir {
		t.Fatal("missing empty directory", info, err)
	}
	post(id, src, "输出 1", 400)
	read("/输出 1/readme", "readme")
	read(src, string(archive))
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.Extract(ctx, src, "cancel"); err != context.Canceled {
		t.Fatalf("canceled extraction: %v", err)
	}

	tarData := extractTestTar(t, tar.TypeReg)
	put("/输出 1/data.tar", tarData)
	post(id, "/输出 1/data.tar", "nested", 200)
	read("/输出 1/nested/dir/sub/file.txt", "hello sftp")
	gz := extractTestGzip(t, tarData)
	put("/backup.TAR.GZ", gz)
	post(id, "/backup.TAR.GZ", "backup", 200)
	read("/backup/dir/sub/file.txt", "hello sftp")
	put("/log.txt.gz", extractTestGzip(t, []byte("hello sftp")))
	post(id, "/log.txt.gz", "logs", 200)
	read("/logs/log.txt", "hello sftp")
	// bzip2.compress(b"hello sftp")，Go 标准库只提供 bzip2 读取器。
	put("/log.txt.bz2", []byte{66, 90, 104, 57, 49, 65, 89, 38, 83, 89, 166, 127, 149, 107, 0, 0, 1, 145, 128, 64, 0, 3, 68, 204, 0, 32, 0, 49, 6, 76, 65, 0, 211, 210, 45, 4, 67, 31, 139, 185, 34, 156, 40, 72, 83, 63, 202, 181, 128})
	post(id, "/log.txt.bz2", "bzip", 200)
	read("/bzip/log.txt", "hello sftp")

	// 用头部声明超限大小，不实际生成 1 GiB 数据。
	var oversized bytes.Buffer
	if err := tar.NewWriter(&oversized).WriteHeader(&tar.Header{Name: "big", Size: maxDownloadBytes + 1}); err != nil {
		t.Fatal(err)
	}
	put("/oversized.tar", oversized.Bytes())
	post(id, "/oversized.tar", "fail", http.StatusRequestEntityTooLarge)
	many := make([]string, 2001)
	for i := range many {
		many[i] = "dir/"
	}
	put("/many.zip", extractTestZip(t, many...))
	post(id, "/many.zip", "fail", 400)

	// 写入第一项之后失败也不应发布半成品或留下临时目录。
	put("/keep", []byte("original"))
	post(id, src, "keep", 400)
	gz[len(gz)-8] ^= 1
	for _, tc := range []struct {
		path string
		data []byte
	}{
		{"/bad.zip", []byte("not a zip")},
		{"/bad.tgz", gz},
		{"/truncated.gz", gz[:len(gz)-8]},
		{"/truncated.tar", tarData[:1027]},
		{"/hardlink.tar", extractTestTar(t, tar.TypeLink)},
		{"/symlink.tar", extractTestTar(t, tar.TypeSymlink)},
		{"/absolute.zip", extractTestZip(t, "ok", "/keep")},
		{"/traversal.zip", extractTestZip(t, "ok", "dir/../../keep")},
		{"/windows.zip", extractTestZip(t, "ok", `..\keep`)},
		{"/link.zip", extractTestZip(t, "ok", "link")},
		{"/duplicate.zip", extractTestZip(t, "ok", "ok")},
		{"/deep.zip", extractTestZip(t, "ok", strings.Repeat("d/", 65)+"file")},
	} {
		put(tc.path, tc.data)
		post(id, tc.path, "fail", 400)
	}
	read("/keep", "original")
	entries, _, err := s.List("/")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name == "fail" || entry.Name == "cancel" || strings.HasPrefix(entry.Name, ".webssh-extract-") {
			t.Fatalf("unexpected output: %q", entry.Name)
		}
	}
}

func extractTestZip(t *testing.T, names ...string) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	for _, name := range names {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		if name == "link" {
			h.SetMode(os.ModeSymlink | 0777)
		}
		w, err := zw.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(name, "/") {
			if _, err := io.WriteString(w, name); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func extractTestTar(t *testing.T, kind byte) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	if err := tw.WriteHeader(&tar.Header{Name: "./", Typeflag: tar.TypeDir}); err != nil {
		t.Fatal(err)
	}
	h := &tar.Header{Name: "./dir/sub/file.txt", Typeflag: kind}
	if kind == tar.TypeReg {
		h.Size = int64(len("hello sftp"))
	} else {
		h.Linkname = "../keep"
	}
	if err := tw.WriteHeader(h); err != nil {
		t.Fatal(err)
	}
	if kind == tar.TypeReg {
		if _, err := io.WriteString(tw, "hello sftp"); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func extractTestGzip(t *testing.T, data []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	w.Name = "../other"
	if _, err := w.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}
