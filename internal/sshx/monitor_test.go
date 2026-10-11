// 远端资源采样解析。parseSnapshot 是纯函数:输出格式由 probeScript 的显式标记决定,
// 远端缺项(容器内没有 df、非 Linux)只应让对应字段为零,不应让整次采样失败。
package sshx

import (
	"math"
	"testing"
	"time"
)

const fullProbeOutput = `__CPU__ 1000 100 900 4000 20 0 30 0
__NET__ 5000 3000
__MEM__ 2097152 524288 1048576 524288
__CPUN__ 8
__LOAD__ 0.51 0.42 0.40
__UP__ 98765.42
__DISK__ 104857600 52428800
`

func TestParseSnapshotFull(t *testing.T) {
	s, err := parseSnapshot(fullProbeOutput)
	if err != nil {
		t.Fatalf("parseSnapshot: %v", err)
	}
	if s.CPUCount != 8 {
		t.Errorf("CPUCount = %d, want 8", s.CPUCount)
	}
	if s.MemTotal != 2097152*1024 {
		t.Errorf("MemTotal = %d", s.MemTotal)
	}
	// 已用 = total - available
	if want := uint64(1572864 * 1024); s.MemUsed != want {
		t.Errorf("MemUsed = %d, want %d", s.MemUsed, want)
	}
	if s.SwapTotal != 1048576*1024 || s.SwapUsed != 524288*1024 {
		t.Errorf("swap = %d/%d", s.SwapUsed, s.SwapTotal)
	}
	if s.DiskPercent < 49.9 || s.DiskPercent > 50.1 {
		t.Errorf("DiskPercent = %v, want ~50", s.DiskPercent)
	}
	if math.Abs(s.Load1-0.51) > 1e-9 {
		t.Errorf("Load1 = %v", s.Load1)
	}
	if math.Abs(s.UptimeSec-98765.42) > 1e-6 {
		t.Errorf("UptimeSec = %v", s.UptimeSec)
	}
	// CPU: idle+iowait = 4000+20, total = 1000+100+900+4000+20+0+30+0 = 6050
	if s.cpuIdle != 4020 || s.cpuTotal != 6050 {
		t.Errorf("cpu idle/total = %d/%d, want 4020/6050", s.cpuIdle, s.cpuTotal)
	}
}

// 非 Linux / 缺项:只要还有任一标记就算成功,缺项字段留零。
func TestParseSnapshotPartial(t *testing.T) {
	s, err := parseSnapshot("__CPUN__ 2\n__LOAD__ 0.00 0.00 0.00\n")
	if err != nil {
		t.Fatalf("只有部分标记时应成功: %v", err)
	}
	if s.CPUCount != 2 {
		t.Errorf("CPUCount = %d", s.CPUCount)
	}
	if s.MemTotal != 0 || s.DiskTotal != 0 {
		t.Errorf("缺失项应为 0,got mem=%d disk=%d", s.MemTotal, s.DiskTotal)
	}
}

// 完全没有标记:必须报错,前端据此显示"监控不可用"。
func TestParseSnapshotNoMarkers(t *testing.T) {
	if _, err := parseSnapshot("bash: grep: command not found\n"); err == nil {
		t.Fatal("无任何标记时应返回错误")
	}
	if _, err := parseSnapshot(""); err == nil {
		t.Fatal("空输出应返回错误")
	}
}

// 字段被截断的行不应 panic,也不应污染已解析的字段。
func TestParseSnapshotTruncatedLines(t *testing.T) {
	s, err := parseSnapshot("__CPU__ 1 2\n__MEM__ 100\n__NET__ 7\n__CPUN__ 4\n")
	if err != nil {
		t.Fatalf("截断行不应导致整体失败: %v", err)
	}
	if s.CPUCount != 4 {
		t.Errorf("CPUN 被截断不应影响其它行,但 CPUCount = %d", s.CPUCount)
	}
}

// 差分:第二次采样应算出 CPU 占用率与网速。
func TestMonitorApplyDeltas(t *testing.T) {
	m := &Monitor{}
	now := time.Now()

	// 基线:CPU idle 4000 total 8000,net 1000/500
	first := &MonSnapshot{cpuIdle: 4000, cpuTotal: 8000, netRx: 1000, netTx: 500}
	m.applyDeltas(first, now)
	if first.CPUPercent != 0 {
		t.Errorf("首次采样应只建立基线,CPUPercent = %v", first.CPUPercent)
	}
	if first.RxPerSec != 0 || first.TxPerSec != 0 {
		t.Errorf("首次采样不应有网速,rx=%d tx=%d", first.RxPerSec, first.TxPerSec)
	}

	// 2 秒后:idle 增加 200,total 增加 1000 → 占用 (1000-200)/1000 = 80%
	// net 2 秒内多接收 4000 字节、发出 2000 字节 → 2000 B/s、1000 B/s
	second := &MonSnapshot{cpuIdle: 4200, cpuTotal: 9000, netRx: 5000, netTx: 2500}
	m.applyDeltas(second, now.Add(2*time.Second))
	if math.Abs(second.CPUPercent-80) > 1e-9 {
		t.Errorf("CPUPercent = %v, want 80", second.CPUPercent)
	}
	if second.RxPerSec != 2000 {
		t.Errorf("RxPerSec = %d, want 2000", second.RxPerSec)
	}
	if second.TxPerSec != 1000 {
		t.Errorf("TxPerSec = %d, want 1000", second.TxPerSec)
	}

	// 计数器回绕/重置(远端重启):不能算出天文数字,应为 0
	third := &MonSnapshot{cpuIdle: 10, cpuTotal: 20, netRx: 5, netTx: 5}
	m.applyDeltas(third, now.Add(4*time.Second))
	if third.RxPerSec != 0 || third.TxPerSec != 0 {
		t.Errorf("计数器回退时网速应为 0,got rx=%d tx=%d", third.RxPerSec, third.TxPerSec)
	}
	if third.CPUPercent < 0 || third.CPUPercent > 100 {
		t.Errorf("计数器回退时 CPU 占用率越界: %v", third.CPUPercent)
	}
}

// 采样间隔为零(同一时刻连续调用)不能除零 panic。
func TestMonitorApplyDeltasZeroElapsed(t *testing.T) {
	m := &Monitor{}
	now := time.Now()
	a := &MonSnapshot{cpuIdle: 100, cpuTotal: 200, netRx: 10, netTx: 10}
	m.applyDeltas(a, now)
	b := &MonSnapshot{cpuIdle: 110, cpuTotal: 260, netRx: 20, netTx: 20}
	m.applyDeltas(b, now) // elapsed == 0
	if b.RxPerSec != 0 || b.TxPerSec != 0 {
		t.Errorf("elapsed=0 时不应算网速,got %d/%d", b.RxPerSec, b.TxPerSec)
	}
}
