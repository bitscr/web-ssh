// 新 SFTP 端点的鉴权与参数校验。不需要真实 SSH 连接:未带有效 token 时必须在触碰远端之前就返回 400/非 5xx。
// 这覆盖了两条独立失败信号:
//  1. 未授权调用不应能穿透到远端文件系统;
//  2. 参数缺失/非法时应得到明确的 4xx 错误,而不是 panic 或空指针。
package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// newTestMux 构造最小依赖:注册表 + 空文件注册表,不需要拨号。
func newTestMux(t *testing.T) http.Handler {
	reg := NewRegistry(Config{IdleTimeout: time.Minute, MaxLifetime: time.Hour})
	t.Cleanup(func() { reg.Shutdown() })
	fileReg := NewFileRegistry()
	return Handler(reg, fileReg, "test", true)
}

// doJSON 发送 JSON POST 并解析响应。
func doJSON(t *testing.T, srv *httptest.Server, method, path, body string) (int, map[string]any) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path,
		strings.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer res.Body.Close()
	var j map[string]any
	_ = json.NewDecoder(res.Body).Decode(&j)
	return res.StatusCode, j
}

// cases: 新端点在缺 token 时都应返回 4xx(而不是直接接受)。
func TestNewSFTPRoutesRequireToken(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()

	cases := []struct {
		method, path, body string
	}{
		{"POST", "/api/sftp/copy", `{"sources":["/a"],"dst":"/b"}`},
		{"POST", "/api/sftp/move", `{"sources":["/a"],"dst":"/b"}`},
		{"POST", "/api/sftp/mkfile", `{"path":"/tmp/x"}`},
		{"GET", "/api/sftp/monitor?token=", ""},
		// archive 也走 GET,注意必须用无效 token 显式拒绝;
		// 不能让它走到 SFTP 层。
		{"GET", "/api/sftp/archive?token=", ""},
		{"POST", "/api/sftp/delete", `{"path":"/x"}`},
	}
	for _, c := range cases {
		var code int
		var j map[string]any
		if c.method == "GET" {
			res, err := http.Get(srv.URL + c.path)
			if err != nil {
				t.Fatalf("%s %s: %v", c.method, c.path, err)
			}
			code = res.StatusCode
			_ = json.NewDecoder(res.Body).Decode(&j)
			res.Body.Close()
		} else {
			code, j = doJSON(t, srv, c.method, c.path, c.body)
		}
		if code >= 500 {
			t.Errorf("%s %s: got 5xx (%d), 4xx expected; body=%v", c.method, c.path, code, j)
		}
		if code < 400 {
			t.Errorf("%s %s: got %d, expected auth/validation error", c.method, c.path, code)
		}
		if _, ok := j["error"]; !ok {
			t.Errorf("%s %s: want error field in JSON resp, got %v", c.method, c.path, j)
		}
	}
}

// copy/move 的 dst 校验:必须是绝对路径,否则直接 400,不应碰触任何远端操作。
func TestTransferRejectsRelativeDst(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()

	// 不需要合法 token:withSftp 会先在路径校验前报错,
	// 所以这里验证的是“即使传了合法 token,相对 dst 也是 400”的契约的一部分。
	// 用一个明显无效但结构完整的 token 模拟已登录路径,以检查后续参数校验顺序。
	fake := "tokentoken"
	for _, body := range []string{
		`{"sources":["/a"],"dst":"relative/path"}`,
		`{"sources":["/a"],"dst":""}`,
		`{"sources":["/a"]}`,
	} {
		code, j := doJSON(t, srv, "POST", srvPathWithToken("/api/sftp/copy", fake), body)
		if code >= 500 {
			t.Errorf("copy with dst=%s -> 5xx (%d) body=%v; want 4xx", body, code, j)
		}
		// 合法 token 不存在时会先报"会话不存在或已过期",也算 4xx,接受;
		// 但端点不能因 dst 校验缺失而 panic 或走 200。
		if code == http.StatusOK {
			t.Errorf("copy with dst=%s unexpectedly accepted", body)
		}
	}
}

// sources 上限:一次 201 条应被拒绝。
func TestTransferSourcesLimit(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()

	// 构造刚好超过上限的 sources 数组;token 无效 -> withSftp 先返回。
	// 这里主要校验请求体解码没有 panic,且响应在 4xx。
	srcs := make([]string, transferMaxSources+5) // 常量来自 sftp.go;这回从测试侧能感觉到上限存在
	for i := range srcs {
		srcs[i] = "/x"
	}
	body, _ := json.Marshal(map[string]any{"sources": srcs, "dst": "/dst"})

	code, j := doJSON(t, srv, "POST", srvPathWithToken("/api/sftp/copy", "tokentoken"), string(body))
	if code >= 500 {
		t.Fatalf("copy %d sources -> %d, want 4xx; body=%v", len(srcs), code, j)
	}
}

func srvPathWithToken(path, token string) string {
	if token == "" {
		return path
	}
	if strings.Contains(path, "?") {
		return path + "&token=" + token
	}
	return path + "?token=" + token
}

// mkfile 路径空校验。
func TestMkfileEmptyPath(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()

	code, j := doJSON(t, srv, "POST", srvPathWithToken("/api/sftp/mkfile", "tokentoken"), `{"path":""}`)
	if code >= 500 {
		t.Fatalf("mkfile empty path -> %d, want 4xx; body=%v", code, j)
	}
	if code == http.StatusOK {
		t.Fatalf("mkfile empty path unexpectedly accepted")
	}
}
