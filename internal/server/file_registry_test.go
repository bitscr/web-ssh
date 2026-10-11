// SFTP 会话回收。浏览器关页面不会通知服务端,没有兜底回收,
// 每开一次文件面板就泄漏一条 SSH 连接和一块注册表内存。
package server

import (
	"testing"
	"time"
)

// 回收判定是纯函数,直接测边界:阈值内保留、超阈值回收、零值时间不误杀。
func TestStaleTokens(t *testing.T) {
	now := time.Date(2026, 10, 10, 12, 0, 0, 0, time.UTC)
	idle := 30 * time.Minute

	live := map[string]time.Time{
		"fresh":  now.Add(-1 * time.Minute), // 刚用过
		"edge":   now.Add(-idle),            // 正好到阈值:算过期
		"stale":  now.Add(-2 * time.Hour),   // 早就没人用了
		"future": now.Add(5 * time.Minute),  // 时钟回拨:不能当成过期
	}

	got := staleTokens(live, idle, now)
	set := map[string]bool{}
	for _, tok := range got {
		set[tok] = true
	}
	if set["fresh"] {
		t.Error("1 分钟前活动过的会话被误回收")
	}
	if !set["edge"] || !set["stale"] {
		t.Errorf("过期会话未被回收: got %v", got)
	}
	if set["future"] {
		t.Error("活动时间在未来(时钟回拨)的会话被误回收")
	}
	if len(got) != 2 {
		t.Errorf("回收数量 = %d, want 2 (%v)", len(got), got)
	}
}

func TestStaleTokensEmptyAndZeroIdle(t *testing.T) {
	now := time.Now()
	if got := staleTokens(nil, time.Minute, now); len(got) != 0 {
		t.Errorf("空注册表应返回空,got %v", got)
	}
	// idle 为 0 表示不启用回收:不能把所有会话都清掉
	live := map[string]time.Time{"a": now.Add(-time.Hour)}
	if got := staleTokens(live, 0, now); len(got) != 0 {
		t.Errorf("idle=0 时应禁用回收,got %v", got)
	}
}

// Shutdown 必须让巡检协程退出:否则每次测试/重启都留一个永久 goroutine。
// 这里用超时兜底——挂住即失败。
func TestFileRegistryShutdownStopsReaper(t *testing.T) {
	fr := NewFileRegistry()
	done := make(chan struct{})
	go func() {
		fr.Shutdown()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Shutdown 未在 3s 内返回:巡检协程可能没退出")
	}
	// 幂等:重复调用不应 panic(close of closed channel)
	fr.Shutdown()
}
