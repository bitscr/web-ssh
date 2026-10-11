// chmod/chown 端点的参数校验:非法输入必须在触达远端之前被 400 拒绝。
// 这两条路径涉及远端 shell 调用(chown 的名字解析),校验不过关就是命令注入面。
package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestValidOctalMode(t *testing.T) {
	good := []string{"644", "755", "0755", "000", "777", "600"}
	for _, m := range good {
		if !validOctalMode(m) {
			t.Errorf("validOctalMode(%q) = false, want true", m)
		}
	}
	bad := []string{"", "1", "22", "55555", "888", "abc", "6 4", "64a", "+644", "-1", "0o644", "644\n"}
	for _, m := range bad {
		if validOctalMode(m) {
			t.Errorf("validOctalMode(%q) = true, want false", m)
		}
	}
}

func TestValidOwnerToken(t *testing.T) {
	good := []string{"root", "www-data", "0", "1000", "_apt", "a.b", "user123"}
	for _, v := range good {
		if !validOwnerToken(v) {
			t.Errorf("validOwnerToken(%q) = false, want true", v)
		}
	}
	bad := []string{"", "a b", "a\tb", "a\nb", "a;b", "a'b", `a"b`, "a`b", "a$b", "a|b", "a&b",
		"$(id)", "`id`", "a\x00b", "a\x7f", strings.Repeat("a", 33), " 用户"}
	for _, v := range bad {
		if validOwnerToken(v) {
			t.Errorf("validOwnerToken(%q) = true, want false", v)
		}
	}
}

// 端点在缺 token 时必须 400,与其它 sftp 端点一致(不应 404 或 5xx)。
func TestChmodChownRequireTokenAndValidInput(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()

	cases := []struct {
		name, path, body string
		wantStatus       int
	}{
		{"chmod 无 token", "/api/sftp/chmod", `{"path":"/x","mode":"644"}`, 400},
		{"chmod 非法 mode", "/api/sftp/chmod?token=bogus", `{"path":"/x","mode":"999"}`, 400},
		{"chmod 非法 mode 字母", "/api/sftp/chmod?token=bogus", `{"path":"/x","mode":"abc"}`, 400},
		{"chmod 空 path", "/api/sftp/chmod?token=bogus", `{"path":"","mode":"644"}`, 400},
		{"chmod 空 mode", "/api/sftp/chmod?token=bogus", `{"path":"/x","mode":""}`, 400},
		{"chown 无 token", "/api/sftp/chown", `{"path":"/x","owner":"root","group":"root"}`, 400},
		{"chown 注入 owner", "/api/sftp/chown?token=bogus", `{"path":"/x","owner":"root; id"}`, 400},
		{"chown 注入 group", "/api/sftp/chown?token=bogus", `{"path":"/x","group":"$(id)"}`, 400},
		{"chown 全空", "/api/sftp/chown?token=bogus", `{"path":"/x"}`, 400},
		{"chown 空 path", "/api/sftp/chown?token=bogus", `{"path":"","owner":"root"}`, 400},
		{"chown 非法 body", "/api/sftp/chown?token=bogus", `not-json`, 400},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			status, j := doJSON(t, srv, "POST", c.path, c.body)
			if status != c.wantStatus {
				t.Fatalf("status = %d, want %d (resp=%v)", status, c.wantStatus, j)
			}
			if status >= 400 && j["error"] == nil {
				t.Fatalf("错误响应应带 error 字段, got %v", j)
			}
		})
	}
}

// 方法白名单:GET/PUT 打到 chmod/chown 不应命中 handler。
func TestChmodChownMethodNotAllowed(t *testing.T) {
	srv := httptest.NewServer(newTestMux(t))
	defer srv.Close()
	for _, m := range []string{"GET", "PUT", "DELETE"} {
		req, _ := http.NewRequest(m, srv.URL+"/api/sftp/chmod?token=bogus", strings.NewReader(`{}`))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		res.Body.Close()
		if res.StatusCode == http.StatusOK {
			t.Fatalf("%s /chmod 不应返回 200", m)
		}
	}
}
