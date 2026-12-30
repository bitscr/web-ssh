package sshx

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"compress/bzip2"
	"compress/gzip"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"unicode/utf8"

	"github.com/pkg/sftp"
)

// Extract 只通过 SFTP 读写。在同级临时目录中解压，全部成功后才发布新目录。
func (s *SFTPSession) Extract(ctx context.Context, src, name string) (int, error) {
	if !path.IsAbs(src) || path.Clean(src) != src || strings.ContainsRune(src, 0) {
		return 0, errors.New("压缩包路径必须为绝对路径")
	}
	if !fs.ValidPath(name) || name == "." || strings.TrimSpace(name) == "" || strings.ContainsAny(name, "/\\:\x00") {
		return 0, errors.New("请输入有效的新文件夹名称")
	}
	ext := strings.ToLower(path.Ext(src))
	switch ext {
	case ".zip", ".tar", ".gz", ".tgz", ".bz2", ".tbz", ".tbz2":
	default:
		return 0, errors.New("不支持的压缩格式")
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	info, err := s.client.Lstat(src)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("只能解压普通文件")
	}
	if info.Size() == 0 {
		return 0, errors.New("压缩包为空")
	}
	if info.Size() < 0 || info.Size() > maxArchiveBytes {
		return 0, ErrSizeLimit
	}
	dst := path.Join(path.Dir(src), name)
	if _, err := s.client.Lstat(dst); err == nil {
		return 0, fmt.Errorf("%s 已存在，请换一个文件夹名称", name)
	} else if !os.IsNotExist(err) {
		return 0, err
	}
	f, err := s.client.Open(src)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	tmp := path.Join(path.Dir(src), ".webssh-extract-"+rand.Text())
	if err := s.client.Mkdir(tmp); err != nil {
		return 0, err
	}
	x := extractor{ctx: ctx, client: s.client, root: tmp, dirs: map[string]bool{tmp: true}}
	published := false
	defer func() {
		if published {
			return
		}
		// 只逆序删除本次成功创建的路径，不递归删除外部插入的内容。
		for i := len(x.created) - 1; i >= 0; i-- {
			_ = s.client.Remove(x.created[i])
		}
		_ = s.client.RemoveDirectory(tmp)
	}()
	input := &archiveInput{ctx: ctx, r: f, left: info.Size()}
	if ext == ".zip" {
		err = x.unzip(input, info.Size())
	} else {
		r := bufio.NewReaderSize(io.NewSectionReader(input, 0, info.Size()), 64<<10)
		err = x.unpackStream(r, path.Base(src), ext)
	}
	switch err {
	case zip.ErrFormat, tar.ErrHeader, gzip.ErrHeader, io.ErrUnexpectedEOF, zip.ErrChecksum, gzip.ErrChecksum:
		return 0, errors.New("压缩包格式不正确或内容已损坏")
	case zip.ErrAlgorithm:
		return 0, errors.New("不支持此 ZIP 的压缩算法")
	case nil:
	default:
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	// 使用拒绝覆盖的标准 SFTP Rename，不用 PosixRename。
	if err := s.client.Rename(tmp, dst); err != nil {
		return 0, fmt.Errorf("创建解压目录失败: %w", err)
	}
	published = true
	return x.files, nil
}

// ZIP 在返回文件列表前就会读取整个中央目录。单独限制这部分读取量，
// 并限制重复引用同一段压缩数据所产生的额外远端读取。
type archiveInput struct {
	ctx  context.Context
	r    io.ReaderAt
	left int64
}

func (in *archiveInput) ReadAt(p []byte, off int64) (int, error) {
	if err := in.ctx.Err(); err != nil {
		return 0, err
	}
	if int64(len(p)) > in.left {
		return 0, ErrSizeLimit
	}
	n, err := in.r.ReadAt(p, off)
	in.left -= int64(n)
	return n, err
}

type extractor struct {
	ctx     context.Context
	client  *sftp.Client
	root    string
	dirs    map[string]bool
	created []string
	files   int
	total   int64
}

func (x *extractor) unzip(in *archiveInput, size int64) error {
	in.left = 4 << 20
	z, err := zip.NewReader(in, size)
	if err != nil {
		return err
	}
	if len(z.File) > maxArchiveFiles {
		return fmt.Errorf("压缩包条目超过 %d 个", maxArchiveFiles)
	}
	in.left = size
	for _, f := range z.File {
		if f.Flags&1 != 0 {
			return errors.New("不支持加密 ZIP 文件")
		}
		mode := f.Mode()
		if !mode.IsRegular() && mode.Type() != os.ModeDir {
			return errors.New("不支持解压链接或特殊文件")
		}
		if mode.IsDir() && f.UncompressedSize64 != 0 {
			return zip.ErrFormat
		}
		if f.UncompressedSize64 > uint64(maxArchiveBytes-x.total) {
			return ErrSizeLimit
		}
		r, err := f.Open()
		if err != nil {
			return err
		}
		err = x.add(f.Name, mode.IsDir(), int64(f.UncompressedSize64), r)
		r.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func (x *extractor) unpackStream(r io.Reader, name, ext string) error {
	switch ext {
	case ".gz", ".tgz":
		gz, err := gzip.NewReader(r)
		if err != nil {
			return err
		}
		defer gz.Close()
		r = gz
	case ".bz2", ".tbz", ".tbz2":
		r = bzip2.NewReader(r)
	}
	base := name[:len(name)-len(ext)]
	if (ext == ".gz" || ext == ".bz2") && !strings.HasSuffix(strings.ToLower(base), ".tar") {
		// 单文件使用压缩包本身的文件名，不信任 gzip 头中的路径。
		if base == "" || base == "." || base == ".." {
			base = "data"
		}
		return x.add(base, false, 0, r)
	}
	// TAR 还包含头、填充和扩展信息，限制整个解压流而不仅是写出的数据。
	stream := &io.LimitedReader{R: r, N: maxArchiveBytes + 16<<20}
	tr := tar.NewReader(stream)
	for i := 0; ; i++ {
		h, err := tr.Next()
		if err == io.EOF {
			// TAR 结束标记可能早于 gzip 结尾，继续读完以验证校验和。
			_, err = io.Copy(io.Discard, stream)
			if stream.N == 0 {
				return ErrSizeLimit
			}
			return err
		}
		if err != nil {
			return err
		}
		if i >= maxArchiveFiles {
			return fmt.Errorf("压缩包条目超过 %d 个", maxArchiveFiles)
		}
		switch h.Typeflag {
		case tar.TypeXGlobalHeader:
			continue
		case tar.TypeDir, tar.TypeReg:
			if err := x.add(h.Name, h.Typeflag == tar.TypeDir, h.Size, tr); err != nil {
				return err
			}
		default:
			return errors.New("不支持解压链接或特殊文件")
		}
	}
}

func (x *extractor) add(name string, dir bool, size int64, r io.Reader) error {
	if err := x.ctx.Err(); err != nil {
		return err
	}
	if name == "" || len(name) > 4096 || !utf8.ValidString(name) || path.IsAbs(name) ||
		strings.ContainsAny(name, "\\:\x00") || strings.Contains("/"+name+"/", "/../") {
		return errors.New("压缩包包含无效或不安全的路径")
	}
	name = path.Clean(name) // 允许 tar 中常见的 ./ 前缀。
	if name == "." && !dir {
		return errors.New("压缩包内文件名无效")
	}
	if strings.Count(name, "/") >= maxArchiveDepth {
		return fmt.Errorf("目录层级超过 %d 层", maxArchiveDepth)
	}
	if size < 0 || size > maxArchiveBytes-x.total {
		return ErrSizeLimit
	}
	// 只复用本次创建的目录，不用会跟随已有链接的 MkdirAll。
	parent := x.root
	parts := strings.Split(name, "/")
	for i, part := range parts {
		if !dir && i == len(parts)-1 {
			break
		}
		parent = path.Join(parent, part)
		if x.dirs[parent] {
			continue
		}
		if len(x.dirs) > maxArchiveFiles {
			return fmt.Errorf("目录超过 %d 个", maxArchiveFiles)
		}
		if err := x.client.Mkdir(parent); err != nil {
			return err
		}
		x.dirs[parent] = true
		x.created = append(x.created, parent)
	}
	if dir {
		return nil
	}
	dst := path.Join(x.root, name)
	f, err := x.client.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return fmt.Errorf("创建 %s 失败: %w", name, err)
	}
	x.created = append(x.created, dst)
	n, err := CopyLimited(extractWriter{x.ctx, f}, r, maxArchiveBytes-x.total)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	x.total += n
	x.files++
	return nil
}

// 即使压缩数据已缓冲，逐块写入时仍可响应取消。只暴露 Write，避免
// io.Copy 走 sftp.File.ReadFrom 将解码器的 UnexpectedEOF 当成正常结束。
type extractWriter struct {
	ctx context.Context
	w   io.Writer
}

func (w extractWriter) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	return w.w.Write(p)
}
