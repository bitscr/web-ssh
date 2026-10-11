// Package sshx 的 SFTP 侧:复用 ConnSpec 认证(密码/私钥/口令),
// 提供远程文件系统操作。连接独立于终端会话,可同时打开多个。
package sshx

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// FileInfo 传输给前端的最小文件元数据。
type FileInfo struct {
	Name    string `json:"name"`
	Path    string `json:"path"` // 相对当前浏览目录的全路径
	Size    int64  `json:"size"`
	Mode    string `json:"mode"` // 权限串,如 drwxr-xr-x
	IsDir   bool   `json:"isDir"`
	ModTime int64  `json:"modTime"` // unix 秒
}

// SFTPSession 一条 SFTP 连接。持有底层 ssh.Client 以便按需创建 sftp.Client。
// 注意:一个 ssh.Client 只能 NewClient 出一个 sftp.Client,真正调用多路复用;
// 这里按惯例直接长期持有单一 sftp.Client。
type SFTPSession struct {
	Token     string
	Spec      ConnSpec
	sshClient *ssh.Client
	client    *sftp.Client
	cwd       string
	created   time.Time
	lastOpMu  sync.Mutex
	lastOp    time.Time
	closeOnce sync.Once
	closeErr  error
}

// Touch 记录最近一次经过服务端的操作,供闲置会话回收器判断。
func (s *SFTPSession) Touch() {
	s.lastOpMu.Lock()
	s.lastOp = time.Now()
	s.lastOpMu.Unlock()
}

// LastOp 返回最近操作时间。
func (s *SFTPSession) LastOp() time.Time {
	s.lastOpMu.Lock()
	defer s.lastOpMu.Unlock()
	return s.lastOp
}

// Close 幂等关闭。
func (s *SFTPSession) Close() error {
	s.closeOnce.Do(func() {
		var errs []error
		if s.client != nil {
			if err := s.client.Close(); err != nil {
				errs = append(errs, err)
			}
			s.client = nil
		}
		if s.sshClient != nil {
			if err := s.sshClient.Close(); err != nil {
				errs = append(errs, err)
			}
			s.sshClient = nil
		}
		if len(errs) > 0 {
			s.closeErr = errors.Join(errs...)
		}
	})
	return s.closeErr
}

// dialSSHClient 复用 ConnSpec 的认证配置拨号(与 Dial 同一套密钥逻辑)。
// 抽出来免得两处维护;主键认证、TOFU 指纹校验都在这里。
func dialSSHClient(spec ConnSpec) (*ssh.Client, error) {
	var auths []ssh.AuthMethod
	switch spec.AuthType {
	case "", "password":
		auths = append(auths, ssh.Password(spec.Password))
		auths = append(auths, ssh.KeyboardInteractive(
			func(user, instruction string, questions []string, echos []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range answers {
					answers[i] = spec.Password
				}
				return answers, nil
			}))
	case "key":
		var signer ssh.Signer
		var err error
		if spec.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(spec.PrivateKey), []byte(spec.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(spec.PrivateKey))
		}
		if err != nil {
			return nil, fmt.Errorf("私钥解析失败: %v", err)
		}
		auths = append(auths, ssh.PublicKeys(signer))
	default:
		return nil, errors.New("未知认证方式")
	}

	cfg := &ssh.ClientConfig{
		User:    spec.User,
		Auth:    auths,
		Timeout: 6 * time.Second,
		HostKeyCallback: func(host string, remote net.Addr, key ssh.PublicKey) error {
			fp := ssh.FingerprintSHA256(key)
			if spec.Fingerprint != "" {
				if fp != spec.Fingerprint {
					return fmt.Errorf("主机密钥不匹配:服务器 %s ≠ 已保存 %s(可能被中间人攻击,或服务器重装系统)", fp, spec.Fingerprint)
				}
				return nil
			}
			return nil // TOFU:首连捕获,由上层记录
		},
	}
	return ssh.Dial("tcp", spec.addr(), cfg)
}

// NewSFTP 建立 SFTP 会话:先 SSH 拨号,再开 sftp 通道。
func NewSFTP(spec ConnSpec) (*SFTPSession, error) {
	sc, err := dialSSHClient(spec)
	if err != nil {
		return nil, err
	}
	fc, err := sftp.NewClient(sc)
	if err != nil {
		sc.Close()
		return nil, fmt.Errorf("SFTP 初始化失败: %v", err)
	}
	if cwd, err := fc.Getwd(); err == nil {
		return &SFTPSession{
			Token:     NewToken(),
			Spec:      spec,
			sshClient: sc,
			client:    fc,
			cwd:       cwd,
			created:   time.Now(),
		}, nil
	}
	return nil, fmt.Errorf("读取初始目录失败: %v", err)
}

// resolve 解析可能为相对路径的请求为绝对路径(防路径穿越)。
func (s *SFTPSession) resolve(p string) string {
	if p == "" {
		return s.cwd
	}
	if p[0] != '/' {
		p = path.Join(s.cwd, p)
	}
	return path.Clean("/" + p)
}

// List 列出目录内容:目录在前,按名称排序。
func (s *SFTPSession) List(p string) ([]FileInfo, string, error) {
	abs := s.resolve(p)
	entries, err := s.client.ReadDir(abs)
	if err != nil {
		return nil, abs, err
	}
	out := make([]FileInfo, 0, len(entries))
	for _, e := range entries {
		info := FileInfo{
			Name:    e.Name(),
			Path:    path.Join(abs, e.Name()),
			Size:    e.Size(),
			Mode:    e.Mode().String(),
			IsDir:   e.IsDir(),
			ModTime: e.ModTime().Unix(),
		}
		out = append(out, info)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return out[i].Name < out[j].Name
	})
	return out, abs, nil
}

// Stat 获取单文件信息(供下载/详情)。
func (s *SFTPSession) Stat(p string) (FileInfo, error) {
	abs := s.resolve(p)
	fi, err := s.client.Stat(abs)
	if err != nil {
		return FileInfo{}, err
	}
	return FileInfo{
		Name:    fi.Name(),
		Path:    abs,
		Size:    fi.Size(),
		Mode:    fi.Mode().String(),
		IsDir:   fi.IsDir(),
		ModTime: fi.ModTime().Unix(),
	}, nil
}

// Open 打开远程文件用于读取(流式下载)。
func (s *SFTPSession) Open(p string) (*sftp.File, error) {
	return s.client.Open(s.resolve(p))
}

// Mkdir 创建目录(含父级,类似 mkdir -p)。
func (s *SFTPSession) Mkdir(p string) error {
	abs := s.resolve(p)
	return s.client.MkdirAll(abs)
}

// Remove 删除文件或空目录;目录非空返回错误。
func (s *SFTPSession) Remove(p string) error {
	abs := s.resolve(p)
	return s.client.Remove(abs)
}

// Rename 重命名/移动。
func (s *SFTPSession) Rename(oldp, newp string) error {
	if newp == "" || newp[0] != '/' {
		return errors.New("目标路径必须为绝对路径")
	}
	return s.client.Rename(s.resolve(oldp), path.Clean("/"+newp))
}

// Chmod 修改权限。mode 由 server 层校验为 3-4 位八进制。
func (s *SFTPSession) Chmod(p string, mode uint32) error {
	abs := s.resolve(p)
	return s.client.Chmod(abs, os.FileMode(mode))
}

// Chown 修改属主/属组。SFTP 协议只接受数字 uid/gid,
// 名字到 id 的解析走远端 `id -u/-g`,找不到时明确报错而不是静默跳过。
func (s *SFTPSession) Chown(p string, owner, group string) error {
	abs := s.resolve(p)
	uid, gid, err := s.lookupIDs(owner, group)
	if err != nil {
		return err
	}
	return s.client.Chown(abs, uid, gid)
}

// lookupIDs 把 owner/group 名解析成 uid/gid。
// 两者都给数字时直接用;名字通过一次远端 shell 调用解析(限 3 秒)。
func (s *SFTPSession) lookupIDs(owner, group string) (int, int, error) {
	toNum := func(v string) (int, bool) {
		if v == "" {
			return -1, true // 未提供,由另一侧决定
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return 0, false
		}
		return n, true
	}
	uidNum, ownerIsNum := toNum(owner)
	gidNum, groupIsNum := toNum(group)

	var uid, gid = -1, -1
	if ownerIsNum && owner != "" {
		uid = uidNum
	}
	if groupIsNum && group != "" {
		gid = gidNum
	}
	if owner == "" && group == "" {
		return 0, 0, errors.New("owner/group 至少提供一个")
	}
	if uid >= 0 && gid >= 0 {
		return uid, gid, nil
	}

	// 名字解析:`id -u <name>` / `id -g <name>`,输出必须是纯数字
	run := func(arg, val string) (int, error) {
		if val == "" {
			return -1, nil
		}
		session, err := s.sshClient.NewSession()
		if err != nil {
			return 0, err
		}
		defer session.Close()
		session.Stderr = nil
		done := make(chan error, 1)
		var outBuf bytes.Buffer
		session.Stdout = &outBuf
		go func() { done <- session.Run("id -" + arg + " " + shellQuote(val)) }()
		select {
		case err := <-done:
			if err != nil {
				return 0, fmt.Errorf("用户/组 %q 不存在或解析失败", val)
			}
		case <-time.After(3 * time.Second):
			session.Close()
			return 0, fmt.Errorf("解析用户/组 %q 超时", val)
		}
		out := strings.TrimSpace(outBuf.String())
		n, err := strconv.Atoi(out)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("用户/组 %q 解析结果异常", val)
		}
		return n, nil
	}

	if uid < 0 {
		u, err := run("u", owner)
		if err != nil {
			return 0, 0, err
		}
		uid = u
	}
	if gid < 0 {
		g, err := run("g", group)
		if err != nil {
			return 0, 0, err
		}
		gid = g
	}
	if uid < 0 || gid < 0 {
		return 0, 0, errors.New("owner/group 解析失败")
	}
	return uid, gid, nil
}

// shellQuote 单引号包裹,内部单引号按 POSIX 方式转义。
func shellQuote(v string) string {
	return "'" + strings.ReplaceAll(v, "'", `'\''`) + "'"
}

// ReadFile 整个读入(小文件场景,UI 预览用)。
func (s *SFTPSession) ReadFile(p string) ([]byte, error) {
	f, err := s.client.Open(s.resolve(p))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

// WriteFile 整体写入(小文件场景)。权限默认 0644。
func (s *SFTPSession) WriteFile(p string, data []byte, perm os.FileMode) error {
	abs := s.resolve(p)
	if perm == 0 {
		perm = 0o644
	}
	f, err := s.client.Create(abs)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return err
	}
	return f.Chmod(perm)
}

// AtomicWriteFile 在目标文件同目录写入临时文件，再通过 rename 覆盖目标，
// 避免写入失败时留下半写文件。目标存在时尽量保留原权限。
func (s *SFTPSession) AtomicWriteFile(p string, data []byte) error {
	abs := s.resolve(p)
	perm := os.FileMode(0o644)
	if fi, err := s.client.Stat(abs); err == nil {
		if fi.IsDir() {
			return errors.New("目标路径是目录")
		}
		perm = fi.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return err
	}

	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		return fmt.Errorf("生成临时文件名失败: %w", err)
	}
	tmp := path.Join(path.Dir(abs), "."+path.Base(abs)+".webssh-edit-"+hex.EncodeToString(random))
	f, err := s.client.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	keepTemp := true
	defer func() {
		if keepTemp {
			_ = s.client.Remove(tmp)
		}
	}()

	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(perm); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	// 标准 SFTP Rename 在部分服务器上不能覆盖已存在的目标文件，
	// OpenSSH 的 posix-rename 扩展支持原子覆盖，适合在线编辑保存。
	if err := s.client.PosixRename(tmp, abs); err != nil {
		return fmt.Errorf("原子替换目标文件失败: %w", err)
	}
	keepTemp = false
	return nil
}

// StreamUpload 流式写入远程文件(大文件上传)。返回已写字节数。
func (s *SFTPSession) StreamUpload(p string, r io.Reader) (int64, error) {
	abs := s.resolve(p)
	f, err := s.client.Create(abs)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	n, err := io.Copy(f, r)
	if err != nil {
		return n, err
	}
	return n, f.Chmod(0o644)
}
