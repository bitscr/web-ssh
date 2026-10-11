// 复制/移动请求的参数校验。抽出成纯函数是为了能脱离 SSH 连接直接测边界:
// 这些限制是安全边界(限制单次批量规模、禁止相对路径落到不可预期的位置),
// 不能只靠前端禁用按钮来保证。
package server

import "testing"

func TestValidateTransferReq(t *testing.T) {
	cases := []struct {
		name    string
		sources []string
		dst     string
		wantErr bool
	}{
		{"正常绝对路径", []string{"/etc/hosts"}, "/tmp", false},
		{"多个源", []string{"/a", "/b/c"}, "/var/tmp", false},
		{"源全为空串", []string{"", ""}, "/tmp", false}, // 逐条跳过即可,不算非法
		{"源为空列表", nil, "/tmp", true},
		{"目标为空", []string{"/a"}, "", true},
		{"目标为相对路径", []string{"/a"}, "tmp/sub", true},
		{"目标为相对单层", []string{"/a"}, ".", true},
		{"目标为 ~ 展开形式", []string{"/a"}, "~/x", true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := validateTransferReq(c.sources, c.dst)
			if c.wantErr && err == nil {
				t.Errorf("validateTransferReq(%q, %q) = nil, want error", c.sources, c.dst)
			}
			if !c.wantErr && err != nil {
				t.Errorf("validateTransferReq(%q, %q) = %v, want nil", c.sources, c.dst, err)
			}
		})
	}
}

func TestValidateTransferReqSourcesLimit(t *testing.T) {
	atLimit := make([]string, transferMaxSources)
	for i := range atLimit {
		atLimit[i] = "/x"
	}
	if err := validateTransferReq(atLimit, "/dst"); err != nil {
		t.Errorf("刚好 %d 条应通过,got %v", transferMaxSources, err)
	}
	over := make([]string, transferMaxSources+1)
	for i := range over {
		over[i] = "/x"
	}
	if err := validateTransferReq(over, "/dst"); err == nil {
		t.Errorf("%d 条应被拒绝", transferMaxSources+1)
	}
}
