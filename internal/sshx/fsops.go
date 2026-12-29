package sshx

import (
	"errors"
	"fmt"
	"os"
	"path"
	"strings"
)

// 递归操作的安全上限:避免误删/误拷超大目录时把内存或 SSH 通道打满。
const (
	maxWalkDepth = 64
	maxCopyDepth = 64
)

// RecursiveRemove 删除文件或目录;目录递归删除。
// 根目录与空路径一律拒绝,防止一次误操作清空远端。
func (s *SFTPSession) RecursiveRemove(p string) error {
	abs := s.resolve(p)
	if abs == "/" || abs == "" {
		return errors.New("拒绝删除根目录")
	}
	fi, err := s.client.Stat(abs)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return s.client.Remove(abs)
	}
	return s.removeDir(abs, 0)
}

func (s *SFTPSession) removeDir(dir string, depth int) error {
	if depth > maxWalkDepth {
		return fmt.Errorf("目录层级超过 %d 层,已中止: %s", maxWalkDepth, dir)
	}
	entries, err := s.client.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		child := path.Join(dir, e.Name())
		// 符号链接即使指向目录也按文件删除,避免跟随链接删到别处
		if e.IsDir() && e.Mode()&os.ModeSymlink == 0 {
			if err := s.removeDir(child, depth+1); err != nil {
				return err
			}
			continue
		}
		if err := s.client.Remove(child); err != nil {
			return err
		}
	}
	return s.client.Remove(dir)
}

// Copy 复制文件或目录到 dst(递归);dst 必须为绝对路径。
func (s *SFTPSession) Copy(src, dst string) error {
	absSrc := s.resolve(src)
	if dst == "" || dst[0] != '/' {
		return errors.New("目标路径必须为绝对路径")
	}
	absDst := path.Clean("/" + dst)
	if absSrc == absDst {
		return errors.New("源与目标相同")
	}
	if strings.HasPrefix(absDst+"/", absSrc+"/") {
		return errors.New("不能把目录复制到自身内部")
	}
	fi, err := s.client.Stat(absSrc)
	if err != nil {
		return err
	}
	if !fi.IsDir() {
		return s.copyFile(absSrc, absDst)
	}
	if err := s.client.MkdirAll(absDst); err != nil {
		return err
	}
	return s.copyDir(absSrc, absDst, 0)
}

func (s *SFTPSession) copyDir(src, dst string, depth int) error {
	if depth > maxCopyDepth {
		return fmt.Errorf("目录层级超过 %d 层,已中止: %s", maxCopyDepth, src)
	}
	entries, err := s.client.ReadDir(src)
	if err != nil {
		return err
	}
	for _, e := range entries {
		srcChild := path.Join(src, e.Name())
		dstChild := path.Join(dst, e.Name())
		if e.IsDir() && e.Mode()&os.ModeSymlink == 0 {
			if err := s.client.MkdirAll(dstChild); err != nil {
				return err
			}
			if err := s.copyDir(srcChild, dstChild, depth+1); err != nil {
				return err
			}
			continue
		}
		if e.Mode()&os.ModeSymlink != 0 {
			// 用 ReadLink + Symlink 还原,避免把链接目标的内容实体化
			target, err := s.client.ReadLink(srcChild)
			if err == nil {
				if err := s.client.Symlink(target, dstChild); err == nil {
					continue
				}
			}
			// 不支持则退化为复制链接指向的内容
		}
		if err := s.copyFile(srcChild, dstChild); err != nil {
			return err
		}
	}
	return nil
}

// copyFile 流式复制单个文件,保留源文件权限位。
func (s *SFTPSession) copyFile(src, dst string) error {
	in, err := s.client.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() || fi.Size() < 0 || fi.Size() > MaxDownloadBytes {
		return ErrSizeLimit
	}
	out, err := s.client.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := CopyLimited(out, in, MaxDownloadBytes); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Chmod(fi.Mode().Perm()); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// CreateFile 新建空文件;目标已存在时报错,不覆盖。
func (s *SFTPSession) CreateFile(p string) error {
	abs := s.resolve(p)
	if fi, err := s.client.Stat(abs); err == nil {
		if fi.IsDir() {
			return errors.New("同名目录已存在")
		}
		return errors.New("文件已存在")
	}
	f, err := s.client.OpenFile(abs, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o644); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}
