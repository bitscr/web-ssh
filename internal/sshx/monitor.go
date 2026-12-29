package sshx

import (
	"bytes"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// MonSnapshot 远端主机的瞬时资源快照(全部来自 Linux /proc + df)。
type MonSnapshot struct {
	CPUPercent  float64 `json:"cpuPercent"`
	CPUCount    int     `json:"cpuCount"`
	MemTotal    uint64  `json:"memTotal"` // bytes
	MemUsed     uint64  `json:"memUsed"`
	MemPercent  float64 `json:"memPercent"`
	SwapTotal   uint64  `json:"swapTotal"`
	SwapUsed    uint64  `json:"swapUsed"`
	DiskTotal   uint64  `json:"diskTotal"` // bytes,挂载点 "/"
	DiskUsed    uint64  `json:"diskUsed"`
	DiskPercent float64 `json:"diskPercent"`
	Load1       float64 `json:"load1"`
	Load5       float64 `json:"load5"`
	Load15      float64 `json:"load15"`
	UptimeSec   float64 `json:"uptimeSec"`
	RxPerSec    uint64  `json:"rxPerSec"` // 非回环网卡合计
	TxPerSec    uint64  `json:"txPerSec"`

	// 以下为解析中间量,不对外输出:差分计算用的累计计数。
	cpuIdle  uint64
	cpuTotal uint64
	netRx    uint64
	netTx    uint64
}

// probeScript 用显式标记输出,避免与终端交互或本地化文本混淆。
// 每条命令互相独立;不支持的项(如容器内无 df)只是缺标记,不影响其余解析。
const probeScript = `
grep -m1 '^cpu ' /proc/stat | awk '{printf "__CPU__ %s %s %s %s %s %s %s %s\n", $2,$3,$4,$5,$6,$7,$8,$9}'
awk -F'[: ]+' '/^ *lo:/{next} /^ *[a-z0-9]+:/{rx+=$3; tx+=$11} END{printf "__NET__ %s %s\n", rx, tx}' /proc/net/dev
awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}/^SwapTotal:/{st=$2}/^SwapFree:/{sf=$2}END{printf "__MEM__ %s %s %s %s\n", t, a, st, sf}' /proc/meminfo
grep -c '^processor' /proc/cpuinfo | sed 's/^/__CPUN__ /'
awk '{printf "__LOAD__ %s %s %s\n", $1,$2,$3}' /proc/loadavg 2>/dev/null
awk '{printf "__UP__ %s\n", $1}' /proc/uptime 2>/dev/null
df -Pk / 2>/dev/null | awk 'NR==2{printf "__DISK__ %s %s\n", $2*1024, $3*1024}'
`

// Monitor 在一条已建立的 SSH 连接上读取资源指标。
// CPU / 网络为差分值:第一次采样只建立基线(结果为 0),之后按与前一次的差计算。
type Monitor struct {
	mu         sync.Mutex
	sshClient  *ssh.Client
	lastCPU    cpuTimes
	lastNet    netTimes
	lastSample time.Time
}

type cpuTimes struct{ idle, total uint64 }
type netTimes struct{ rx, tx uint64 }

// NewMonitor 绑定到一条已建立的 SFTP(SSH)会话。连接不可用时返回 nil。
func (s *SFTPSession) NewMonitor() *Monitor {
	if s.sshClient == nil {
		return nil
	}
	return &Monitor{sshClient: s.sshClient}
}

// Remote command output is untrusted. Never buffer arbitrary stdout/stderr.
type commandOutput struct{ buf bytes.Buffer }

func (out *commandOutput) Write(b []byte) (int, error) {
	if len(b) > (64<<10)-out.buf.Len() {
		return 0, ErrSizeLimit
	}
	return out.buf.Write(b)
}

func runBounded(client *ssh.Client, cmd string, timeout time.Duration) (string, error) {
	if client == nil {
		return "", errors.New("SSH 连接未就绪")
	}
	// Opening a channel can also hang. Closing the transport unblocks both
	// channel setup and Run, including a peer which never acknowledges Close.
	timer := time.AfterFunc(timeout, func() { _ = client.Close() })
	defer timer.Stop()
	sess, err := client.NewSession()
	if err != nil {
		return "", err
	}
	defer sess.Close()
	var out commandOutput
	sess.Stdout = &out
	if err := sess.Run(cmd); err != nil {
		return "", err
	}
	return out.buf.String(), nil
}

// Sample 采样一次。同一 SSH 会话只允许一个采样请求，保护差分基线。
func (m *Monitor) Sample() (*MonSnapshot, error) {
	if !m.mu.TryLock() {
		return nil, errors.New("监控采样进行中")
	}
	defer m.mu.Unlock()
	out, err := runBounded(m.sshClient, probeScript, 6*time.Second)
	if err != nil {
		return nil, fmt.Errorf("读取远端指标失败: %v", err)
	}
	snap, err := parseSnapshot(out)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	m.applyDeltas(snap, now)
	return snap, nil
}

// applyDeltas 用与上次采样的差计算 CPU 占用率与网络速率。
func (m *Monitor) applyDeltas(snap *MonSnapshot, now time.Time) {
	cur := cpuTimes{
		idle:  snap.cpuIdle,
		total: snap.cpuTotal,
	}
	if m.lastCPU.total != 0 && cur.total > m.lastCPU.total {
		dTotal := cur.total - m.lastCPU.total
		dIdle := cur.idle - m.lastCPU.idle
		if dTotal > 0 && dIdle <= dTotal {
			snap.CPUPercent = float64(dTotal-dIdle) / float64(dTotal) * 100
		}
	}
	m.lastCPU = cur

	curNet := netTimes{rx: snap.netRx, tx: snap.netTx}
	if !m.lastSample.IsZero() {
		el := now.Sub(m.lastSample).Seconds()
		if el > 0 {
			if curNet.rx >= m.lastNet.rx {
				snap.RxPerSec = uint64(float64(curNet.rx-m.lastNet.rx) / el)
			}
			if curNet.tx >= m.lastNet.tx {
				snap.TxPerSec = uint64(float64(curNet.tx-m.lastNet.tx) / el)
			}
		}
	}
	m.lastNet = curNet
	m.lastSample = now
}

// parseSnapshot 解析标记输出。纯函数,便于测试。
func parseSnapshot(out string) (*MonSnapshot, error) {
	s := &MonSnapshot{}
	sawAny := false

	for _, ln := range strings.Split(out, "\n") {
		f := strings.Fields(strings.TrimSpace(ln))
		if len(f) < 2 {
			continue
		}
		key := f[0]
		switch key {
		case "__CPU__":
			if len(f) < 9 {
				continue
			}
			var vals [8]uint64
			for i := 0; i < 8; i++ {
				vals[i], _ = strconv.ParseUint(f[i+1], 10, 64)
			}
			idle := vals[3] + vals[4] // idle + iowait
			total := idle
			for i := 0; i < 8; i++ {
				if i != 3 && i != 4 {
					total += vals[i]
				}
			}
			s.cpuIdle, s.cpuTotal = idle, total
			sawAny = true
		case "__NET__":
			if len(f) < 3 {
				continue
			}
			s.netRx, _ = strconv.ParseUint(f[1], 10, 64)
			s.netTx, _ = strconv.ParseUint(f[2], 10, 64)
			sawAny = true
		case "__MEM__":
			if len(f) < 3 {
				continue
			}
			total := atoi64(f[1]) * 1024
			avail := atoi64(f[2]) * 1024
			s.MemTotal = total
			if avail <= total {
				s.MemUsed = total - avail
			}
			if len(f) >= 5 {
				s.SwapTotal = atoi64(f[3]) * 1024
				free := atoi64(f[4]) * 1024
				if free <= s.SwapTotal {
					s.SwapUsed = s.SwapTotal - free
				}
			}
			if s.MemTotal > 0 {
				s.MemPercent = float64(s.MemUsed) / float64(s.MemTotal) * 100
			}
			sawAny = true
		case "__CPUN__":
			s.CPUCount, _ = strconv.Atoi(f[1])
			sawAny = true
		case "__LOAD__":
			l1, err1 := strconv.ParseFloat(f[1], 64)
			if err1 != nil {
				continue
			}
			s.Load1 = l1
			if len(f) >= 3 {
				s.Load5, _ = strconv.ParseFloat(f[2], 64)
				s.Load15, _ = strconv.ParseFloat(f[3], 64)
			}
			sawAny = true
		case "__UP__":
			s.UptimeSec, _ = strconv.ParseFloat(f[1], 64)
			sawAny = true
		case "__DISK__":
			if len(f) < 3 {
				continue
			}
			total := atoi64(f[1])
			used := atoi64(f[2])
			s.DiskTotal, s.DiskUsed = total, used
			if total > 0 {
				s.DiskPercent = float64(used) / float64(total) * 100
			}
			sawAny = true
		}
	}
	if !sawAny {
		return nil, errors.New("远端指标为空(可能不是 Linux,或 /proc 不可读)")
	}
	return s, nil
}

func atoi64(s string) uint64 {
	v, _ := strconv.ParseUint(s, 10, 64)
	return v
}
