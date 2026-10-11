package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/bitscr/web-ssh/internal/sshx"
)

const sftpEditMaxBytes = 1 << 20

func validateEditableContent(data []byte) error {
	if len(data) > sftpEditMaxBytes {
		return errors.New("文件超过 1 MiB，禁止在线编辑")
	}
	if !utf8.Valid(data) {
		return errors.New("文件不是有效的 UTF-8 文本，无法在线编辑")
	}
	if bytesIndexByte(data, 0) >= 0 {
		return errors.New("检测到二进制文件，无法在线编辑")
	}
	if len(data) > 0 {
		controls := 0
		for _, b := range data {
			if b < 0x20 && b != '\n' && b != '\r' && b != '	' {
				controls++
			}
		}
		if controls*10 > len(data) {
			return errors.New("检测到二进制文件，无法在线编辑")
		}
	}
	return nil
}

func bytesIndexByte(data []byte, target byte) int {
	for i, b := range data {
		if b == target {
			return i
		}
	}
	return -1
}

// sftpIdleTimeout SFTP 会话空闲回收阈值。浏览器关页面/切标签不会通知服务端,
// 没有这条兜底,每开一次文件面板就泄漏一条 SSH 连接和一块注册表内存。
const sftpIdleTimeout = 30 * time.Minute

// FileRegistry 管理 SFTP 文件浏览器会话。每个连接一个,按 token 索引。
type FileRegistry struct {
	mu           sync.RWMutex
	m            map[string]*sshx.SFTPSession
	idleTimeout  time.Duration
	done         chan struct{}
	wg           sync.WaitGroup
	shutdownOnce sync.Once
}

func NewFileRegistry() *FileRegistry {
	return newFileRegistry(sftpIdleTimeout)
}

// newFileRegistry 允许注入空闲阈值,便于测试与后续调参。
func newFileRegistry(idle time.Duration) *FileRegistry {
	fr := &FileRegistry{
		m:           make(map[string]*sshx.SFTPSession),
		idleTimeout: idle,
		done:        make(chan struct{}),
	}
	fr.wg.Add(1)
	go fr.reaper()
	return fr
}

// staleTokens 挑出空闲超时的 token。纯函数,便于测边界:
// idle<=0 表示禁用回收;lastOp 为零值(从未记录)不动;
// lastOp 落在未来(时钟回拨)不算过期,否则会误杀正在用的会话。
func staleTokens(lastOps map[string]time.Time, idle time.Duration, now time.Time) []string {
	if idle <= 0 {
		return nil
	}
	var out []string
	for tok, t := range lastOps {
		if t.IsZero() {
			continue
		}
		if now.Sub(t) >= idle {
			out = append(out, tok)
		}
	}
	return out
}

func (fr *FileRegistry) reaper() {
	defer fr.wg.Done()
	tick := time.NewTicker(30 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-fr.done:
			return
		case <-tick.C:
			fr.reapIdle()
		}
	}
}

// reapIdle 回收空闲会话。先快照再关闭:Close 走网络,不能持锁做。
func (fr *FileRegistry) reapIdle() {
	now := time.Now()
	fr.mu.RLock()
	lastOps := make(map[string]time.Time, len(fr.m))
	for t, s := range fr.m {
		lastOps[t] = s.LastOp()
	}
	fr.mu.RUnlock()

	for _, t := range staleTokens(lastOps, fr.idleTimeout, now) {
		log.Printf("[sftp] closing idle session %s", shortToken(t))
		fr.Remove(t)
	}
}

// shortToken 日志里只露前 8 位,避免整串 token 进日志。
func shortToken(t string) string {
	if len(t) > 8 {
		return t[:8]
	}
	return t
}

func (fr *FileRegistry) Create(spec sshx.ConnSpec) (*sshx.SFTPSession, string, error) {
	s, err := sshx.NewSFTP(spec)
	if err != nil {
		return nil, "", err
	}
	fr.mu.Lock()
	fr.m[s.Token] = s
	fr.mu.Unlock()
	return s, s.Token, nil
}

func (fr *FileRegistry) Get(token string) (*sshx.SFTPSession, bool) {
	fr.mu.RLock()
	s, ok := fr.m[token]
	fr.mu.RUnlock()
	return s, ok
}

func (fr *FileRegistry) Remove(token string) {
	fr.mu.Lock()
	s, ok := fr.m[token]
	if ok {
		delete(fr.m, token)
	}
	fr.mu.Unlock()
	if ok {
		s.Close()
	}
}

// Shutdown 停止巡检协程并关闭全部会话;幂等,可重复调用。
func (fr *FileRegistry) Shutdown() {
	fr.shutdownOnce.Do(func() {
		close(fr.done)
		fr.wg.Wait()
		fr.mu.Lock()
		for t, s := range fr.m {
			delete(fr.m, t)
			s.Close()
		}
		fr.mu.Unlock()
	})
}

// FileAPI 挂到 mux 上的 handler 集合。
type FileAPI struct {
	reg *FileRegistry

	monMu sync.Mutex
	mons  map[string]*sshx.Monitor // token → monitor,差分采样状态跨请求保留
}

func NewFileAPI(reg *FileRegistry) *FileAPI {
	return &FileAPI{reg: reg, mons: make(map[string]*sshx.Monitor)}
}

func (api *FileAPI) Routes(mux *http.ServeMux) {
	// 建立 SFTP 连接(上传/下载文件用)
	mux.HandleFunc("POST /api/sftp/connect", api.Connect)
	// 列出目录
	mux.HandleFunc("GET /api/sftp/list", api.List)
	// 下载文件
	mux.HandleFunc("GET /api/sftp/download", api.Download)
	// 上传文件(单文件,multipart)
	mux.HandleFunc("POST /api/sftp/upload", api.Upload)
	// 删除 / 重命名 / 建目录
	mux.HandleFunc("POST /api/sftp/delete", api.Delete)
	mux.HandleFunc("POST /api/sftp/rename", api.Rename)
	mux.HandleFunc("POST /api/sftp/mkdir", api.Mkdir)
	// 权限 / 属主(komari 的 Permissions 对话框:mode 可空,owner/group 可空但至少一个)
	mux.HandleFunc("POST /api/sftp/chmod", api.Chmod)
	mux.HandleFunc("POST /api/sftp/chown", api.Chown)
	// 复制 / 移动(服务端真实操作,支持目录递归)
	mux.HandleFunc("POST /api/sftp/copy", api.RemoteCopy)
	mux.HandleFunc("POST /api/sftp/move", api.RemoteMove)
	// 新建空文件
	mux.HandleFunc("POST /api/sftp/mkfile", api.Mkfile)
	// 目录/文件递归打包下载(zip)
	mux.HandleFunc("GET /api/sftp/archive", api.Archive)
	// 远端资源监控(读 /proc)
	mux.HandleFunc("GET /api/sftp/monitor", api.Monitor)
	// 递归搜索文件名 / 文件内容(komari 的 Search 行)
	mux.HandleFunc("GET /api/sftp/search", api.Search)
	mux.HandleFunc("GET /api/sftp/stat", api.Stat)
	mux.HandleFunc("GET /api/sftp/edit", api.ReadEdit)
	mux.HandleFunc("POST /api/sftp/edit", api.SaveEdit)
	methodNotAllowed := func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "不支持的请求方法"})
	}
	mux.HandleFunc("PUT /api/sftp/edit", methodNotAllowed)
	mux.HandleFunc("PATCH /api/sftp/edit", methodNotAllowed)
	mux.HandleFunc("DELETE /api/sftp/edit", methodNotAllowed)
}

// withSftp 从 query/form 取 token 并解析会话。
func (api *FileAPI) withSftp(r *http.Request) (*sshx.SFTPSession, error) {
	token := r.URL.Query().Get("token")
	if token == "" {
		token = r.FormValue("token")
	}
	if token == "" {
		return nil, errors.New("missing token")
	}
	s, ok := api.reg.Get(token)
	if !ok {
		return nil, errors.New("SFTP 会话不存在或已过期")
	}
	s.Touch() // 记录活动时间,供空闲回收器判断
	return s, nil
}

// ---- 建立连接 ----

func (api *FileAPI) Connect(w http.ResponseWriter, r *http.Request) {
	var spec sshx.ConnSpec
	// 前端把上次的 spec + 凭据 POST 过来;密码/私钥仍在请求体
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&spec); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if spec.Host == "" || spec.User == "" || (spec.Password == "" && spec.PrivateKey == "") {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "host/user/凭据不能为空"})
		return
	}
	s, token, err := api.reg.Create(spec)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "SFTP 连接失败: " + err.Error()})
		return
	}
	log.Printf("[sftp] connected %s host=%s user=%s", token[:8], spec.Host, spec.User)
	writeJSON(w, http.StatusOK, map[string]any{
		"token": token,
		"cwd":   s.Spec.Host, // 占位,真实 cwd 从 list 拿
		"host":  spec.Host,
		"user":  spec.User,
	})
}

// ---- 目录 ----

func (api *FileAPI) List(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	dir := r.URL.Query().Get("path")
	entries, abs, err := s.List(dir)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "列目录失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": abs, "entries": entries})
}

func (api *FileAPI) Stat(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	info, err := s.Stat(r.URL.Query().Get("path"))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, info)
}

// ---- 下载 ----

func (api *FileAPI) Download(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	remote := r.URL.Query().Get("path")
	info, err := s.Stat(remote)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	if info.IsDir {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "不能下载目录"})
		return
	}
	f, err := s.Open(remote)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	defer f.Close()
	w.Header().Set("Content-Disposition", `attachment; filename="`+safeFilename(info.Name)+`"`)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// 不设 Content-Length:让 Go 自动用 chunked 传输。
	// 硬编码长度 + 流式拷贝若中途出错,实际字节数对不上,
	// Go 会 RST 连接,反代(Cloudflare/nginx)看到的就是 520/502。
	n, copyErr := io.Copy(w, f)
	if copyErr != nil {
		log.Printf("[sftp] download error host=%s path=%s wrote=%d err=%v", s.Spec.Host, remote, n, copyErr)
		return
	}
	log.Printf("[sftp] download ok host=%s path=%s bytes=%d", s.Spec.Host, remote, n)
}

// ---- 上传 ----

func (api *FileAPI) Upload(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	err = r.ParseMultipartForm(32 << 20) // 32MB
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "解析上传失败: " + err.Error()})
		return
	}
	dir := r.FormValue("dir")
	if dir == "" {
		dir = r.FormValue("path")
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "缺少文件: " + err.Error()})
		return
	}
	defer file.Close()

	// 聚合成远程路径
	target := strings.TrimSuffix(dir, "/") + "/" + safeFilename(header.Filename)
	if _, err := s.StreamUpload(target, file); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "上传失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

// ---- 删除 / 重命名 / 建目录 ----

func (api *FileAPI) Delete(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	// 递归删除:前端删除按钮对文件与目录语义一致,目录不能因为非空而失败。
	// RecursiveRemove 内部拒绝根目录与空路径,并拒绝跟随符号链接。
	if err := s.RecursiveRemove(req.Path); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "删除失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

func (api *FileAPI) Rename(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Old string `json:"old"`
		New string `json:"new"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if req.Old == "" || req.New == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "old/new 不能为空"})
		return
	}
	if err := s.Rename(req.Old, req.New); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "重命名失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

func (api *FileAPI) Mkdir(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if err := s.Mkdir(req.Path); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "建目录失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

// ---- 权限 / 属主 ----

// validOctalMode 校验 3-4 位八进制权限串,如 "644"、"0755"。
func validOctalMode(mode string) bool {
	if len(mode) < 3 || len(mode) > 4 {
		return false
	}
	for _, c := range mode {
		if c < '0' || c > '7' {
			return false
		}
	}
	return true
}

// validOwnerToken 属主/属组名:仅允许字母数字和 . _ - 三个安全符号。
// 名字最终要进远端 `id -u <name>`,白名单比黑名单可靠——shell 元字符一律不收。
// 数字也走这条路(SFTP 直接按 uid/gid 处理)。
func validOwnerToken(v string) bool {
	if v == "" || len(v) > 32 {
		return false
	}
	for _, c := range v {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9':
		case c == '.' || c == '_' || c == '-':
		default:
			return false
		}
	}
	return true
}

func (api *FileAPI) Chmod(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path string `json:"path"`
		Mode string `json:"mode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if req.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	if !validOctalMode(req.Mode) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "mode 必须是 3-4 位八进制,如 644 或 0755"})
		return
	}
	mode, _ := strconv.ParseUint(req.Mode, 8, 32)
	if err := s.Chmod(req.Path, uint32(mode)); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "chmod 失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

func (api *FileAPI) Chown(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path  string `json:"path"`
		Owner string `json:"owner"`
		Group string `json:"group"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if req.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	if req.Owner == "" && req.Group == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "owner/group 至少提供一个"})
		return
	}
	if req.Owner != "" && !validOwnerToken(req.Owner) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "owner 含非法字符"})
		return
	}
	if req.Group != "" && !validOwnerToken(req.Group) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "group 含非法字符"})
		return
	}
	if err := s.Chown(req.Path, req.Owner, req.Group); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "chown 失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

// ReadEdit 读取可在线编辑的 UTF-8 文本文件。
func (api *FileAPI) ReadEdit(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	info, err := s.Stat(path)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "读取文件信息失败: " + err.Error()})
		return
	}
	if info.IsDir {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "目录不能在线编辑"})
		return
	}
	if info.Size > sftpEditMaxBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "文件超过 1 MiB，禁止在线编辑"})
		return
	}
	data, err := s.ReadFile(path)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "读取文件失败: " + err.Error()})
		return
	}
	if err := validateEditableContent(data); err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": info.Path, "size": len(data), "content": string(data)})
}

// SaveEdit 校验并以同目录临时文件加 rename 的方式覆盖原文件。
func (api *FileAPI) SaveEdit(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, sftpEditMaxBytes+64<<10))
	if err := decoder.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效或超过大小限制: " + err.Error()})
		return
	}
	if req.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	data := []byte(req.Content)
	if err := validateEditableContent(data); err != nil {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": err.Error()})
		return
	}
	info, err := s.Stat(req.Path)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "读取文件信息失败: " + err.Error()})
		return
	}
	if info.IsDir {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "目录不能在线编辑"})
		return
	}
	if info.Size > sftpEditMaxBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "原文件超过 1 MiB，禁止在线编辑"})
		return
	}
	if err := s.AtomicWriteFile(req.Path, data); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "保存文件失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "size": len(data)})
}

// ---- 复制 / 移动 ----

// transferMaxSources 单次批量操作的条数上限,防止一次请求塞爆 SSH 通道。
const transferMaxSources = 200

type transferReq struct {
	Sources []string `json:"sources"`
	Dst     string   `json:"dst"`
}

// validateTransferReq 校验批量复制/移动请求。这些限制是安全边界,不能只靠前端:
// 相对路径的 dst 会落到不可预期的位置;超长 sources 会一次打满 SSH 通道。
func validateTransferReq(sources []string, dst string) error {
	if len(sources) == 0 {
		return errors.New("sources 不能为空")
	}
	if len(sources) > transferMaxSources {
		return errors.New("一次最多操作 " + itoa(transferMaxSources) + " 项")
	}
	if dst == "" || dst[0] != '/' {
		return errors.New("目标目录必须为绝对路径")
	}
	return nil
}

// runTransfer 对每个源按 fn 执行;逐条收集错误,不因单条失败中断其余。
func (api *FileAPI) runTransfer(w http.ResponseWriter, r *http.Request, action string, fn func(s *sshx.SFTPSession, src, dst string) error) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req transferReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if err := validateTransferReq(req.Sources, req.Dst); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	done := 0
	var errs []string
	for _, src := range req.Sources {
		if src == "" {
			continue
		}
		if err := fn(s, src, path.Join(req.Dst, path.Base(src))); err != nil {
			errs = append(errs, path.Base(src)+": "+err.Error())
			continue
		}
		done++
	}
	log.Printf("[sftp] %s host=%s dst=%s done=%d failed=%d", action, s.Spec.Host, req.Dst, done, len(errs))
	writeJSON(w, http.StatusOK, map[string]any{"ok": len(errs) == 0, "done": done, "errors": errs})
}

func (api *FileAPI) RemoteCopy(w http.ResponseWriter, r *http.Request) {
	api.runTransfer(w, r, "copy", func(s *sshx.SFTPSession, src, dst string) error {
		return s.Copy(src, dst)
	})
}

func (api *FileAPI) RemoteMove(w http.ResponseWriter, r *http.Request) {
	api.runTransfer(w, r, "move", func(s *sshx.SFTPSession, src, dst string) error {
		return s.Rename(src, dst)
	})
}

// ---- 新建文件 ----

func (api *FileAPI) Mkfile(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "请求体无效: " + err.Error()})
		return
	}
	if req.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	if err := s.CreateFile(req.Path); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "新建文件失败: " + err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ok": "true"})
}

// ---- 打包下载 ----

func (api *FileAPI) Archive(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	remote := r.URL.Query().Get("path")
	if remote == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path 不能为空"})
		return
	}
	info, err := s.Stat(remote)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	base := safeFilename(info.Name)
	if base == "download" {
		base = "archive"
	}
	// 头部在开始写数据前设置;WriteZip 中途出错只能是流被截断,由前端识别。
	w.Header().Set("Content-Disposition", `attachment; filename="`+base+`.zip"`)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	n, total, err := s.WriteZip(remote, w)
	if err != nil {
		log.Printf("[sftp] archive error host=%s path=%s files=%d bytes=%d err=%v", s.Spec.Host, remote, n, total, err)
		return
	}
	log.Printf("[sftp] archive ok host=%s path=%s files=%d bytes=%d", s.Spec.Host, remote, n, total)
}

// ---- 资源监控 ----

// monitorFor 取(或首次创建)该 token 的监控实例,保留差分采样状态。
func (api *FileAPI) monitorFor(token string, s *sshx.SFTPSession) *sshx.Monitor {
	api.monMu.Lock()
	defer api.monMu.Unlock()
	// 顺手清理已失效 token 的监控实例,避免映射无限增长
	for t := range api.mons {
		if _, ok := api.reg.Get(t); !ok {
			delete(api.mons, t)
		}
	}
	if m, ok := api.mons[token]; ok {
		return m
	}
	m := s.NewMonitor()
	if m != nil {
		api.mons[token] = m
	}
	return m
}

func (api *FileAPI) Monitor(w http.ResponseWriter, r *http.Request) {
	token := r.URL.Query().Get("token")
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	m := api.monitorFor(token, s)
	if m == nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "监控不可用:SSH 连接未就绪"})
		return
	}
	snap, err := m.Sample()
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

// ---- 递归搜索 ----

// searchTimeout 单次搜索的总耗时上限。远端目录可能极深,不加超时一次搜索
// 就能长期占住 SSH 通道,并让浏览器一直挂着等响应。
const searchTimeout = 20 * time.Second

// Search 递归搜索文件名,searchContent=1 时进一步匹配文本文件内容。
// 深度/条目数/结果数的上限在 sshx.Search 内部硬编码,这里只负责参数校验与超时。
func (api *FileAPI) Search(w http.ResponseWriter, r *http.Request) {
	s, err := api.withSftp(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	q := r.URL.Query()
	query := q.Get("q")
	dir := q.Get("path")
	if strings.TrimSpace(query) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "搜索词不能为空"})
		return
	}
	if len(query) > 256 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "搜索词过长"})
		return
	}
	// 起搜目录必须是绝对路径,否则会相对 SFTP 家目录漂移
	if dir != "" && dir[0] != '/' {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "搜索路径必须为绝对路径"})
		return
	}
	searchContent := q.Get("content") == "1" || q.Get("content") == "true"
	useRegex := q.Get("regex") == "1" || q.Get("regex") == "true"
	caseSensitive := q.Get("case") == "1" || q.Get("case") == "true"

	ctx, cancel := context.WithTimeout(r.Context(), searchTimeout)
	defer cancel()

	res, err := s.Search(ctx, dir, query, searchContent, useRegex, caseSensitive)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	log.Printf("[sftp] search host=%s dir=%s q=%q content=%v hits=%d limited=%v timedOut=%v",
		s.Spec.Host, dir, query, searchContent, len(res.Matches), res.Limited, res.TimedOut)
	writeJSON(w, http.StatusOK, res)
}

func itoa(n int) string {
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

// safeFilename 去掉路径分隔符,防止文件名注入。
func safeFilename(name string) string {
	name = filepath.Base(strings.TrimSpace(name))
	if name == "." || name == "" {
		return "download"
	}
	return name
}
