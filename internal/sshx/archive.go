package sshx

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path"
)

// 目录下载的安全边界:超过任一上限即中止,避免一次点错把整块磁盘读出来。
const (
	maxArchiveFiles = 2000
	maxArchiveBytes = MaxDownloadBytes // 1 GiB 未压缩总量
	maxArchiveDepth = 64
)

// WriteZip 把文件或目录打包成 zip 流式写入 w(不落临时文件)。
// 返回打包的文件数与未压缩总字节数。
func (s *SFTPSession) WriteZip(p string, w io.Writer) (int, int64, error) {
	abs := s.resolve(p)
	fi, err := s.client.Lstat(abs)
	if err != nil {
		return 0, 0, err
	}
	if !fi.IsDir() && !fi.Mode().IsRegular() {
		return 0, 0, fmt.Errorf("只支持打包目录或普通文件")
	}
	zw := zip.NewWriter(w)
	base := path.Base(abs)
	count := 0
	var total int64

	// addFile 打包单个文件;超限返回错误终止。
	addFile := func(remote, name string, info os.FileInfo) error {
		if count >= maxArchiveFiles {
			return fmt.Errorf("文件数超过 %d 个,已中止", maxArchiveFiles)
		}
		if info.Size() < 0 || info.Size() > maxArchiveBytes-total {
			return fmt.Errorf("未压缩总量超过 %d GiB,已中止", maxArchiveBytes>>30)
		}
		f, err := s.client.Open(remote)
		if err != nil {
			return err
		}
		defer f.Close()
		hdr, err := zip.FileInfoHeader(info)
		if err != nil {
			return err
		}
		hdr.Name = name
		hdr.Method = zip.Deflate
		entry, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		n, err := CopyLimited(entry, f, maxArchiveBytes-total)
		if err != nil {
			return err
		}
		count++
		total += n
		return nil
	}

	visited := 0
	var walk func(remote, name string, depth int) error
	walk = func(remote, name string, depth int) error {
		if depth > maxArchiveDepth {
			return fmt.Errorf("目录层级超过 %d 层,已中止: %s", maxArchiveDepth, remote)
		}
		entries, err := s.client.ReadDir(remote)
		if err != nil {
			return err
		}
		for _, e := range entries {
			visited++
			if visited > searchMaxVisited {
				return fmt.Errorf("目录条目超过 %d 个", searchMaxVisited)
			}
			child := path.Join(remote, e.Name())
			childName := name + "/" + e.Name()
			if e.IsDir() && e.Mode()&os.ModeSymlink == 0 {
				if err := walk(child, childName, depth+1); err != nil {
					return err
				}
				continue
			}
			// Open 会跟随符号链接；跳过链接和设备等非普通文件。
			if !e.Mode().IsRegular() {
				continue
			}
			if err := addFile(child, childName, e); err != nil {
				return err
			}
		}
		return nil
	}

	if fi.IsDir() {
		if err := walk(abs, base, 0); err != nil {
			return count, total, err
		}
	} else {
		if err := addFile(abs, base, fi); err != nil {
			return count, total, err
		}
	}
	if err := zw.Close(); err != nil {
		return count, total, err
	}
	return count, total, nil
}
