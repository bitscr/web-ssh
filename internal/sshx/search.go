package sshx

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path"
	"regexp"
	"strings"
	"unicode/utf8"
)

// 搜索的安全上限。远端目录可能极深或极宽,没有上限一次搜索就能把
// SSH 通道和内存打满,所以深度、访问条目数、结果数、耗时四个维度都要封顶。
const (
	searchMaxDepth     = 12
	searchMaxVisited   = 20000
	searchMaxResults   = 200
	searchMaxFileBytes = 1 << 20 // 搜索内容时单个文件最大读取量
)

// SearchMatch 一条搜索命中。Line 为 0 表示按文件名命中(未搜内容)。
type SearchMatch struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
	Line  int    `json:"line"`
	Text  string `json:"text"` // 命中行的内容(按内容搜索时)
}

// SearchResult 搜索结果与截断标记。Limited=true 表示还有更多未返回。
type SearchResult struct {
	Matches  []SearchMatch `json:"matches"`
	Visited  int           `json:"visited"`
	Limited  bool          `json:"limited"`
	TimedOut bool          `json:"timedOut"`
}

// matcher 判断单个字符串是否命中搜索词。
type matcher func(s string) bool

// buildMatcher 校验搜索词并构造匹配函数。
// 返回的 matcher 判断单个字符串是否命中;caseSensitive=false 时按大小写不敏感处理。
// 正则非法、搜索词为空或过长都返回 error,由调用方转成 400。
func buildMatcher(query string, useRegex, caseSensitive bool) (matcher, error) {
	if strings.TrimSpace(query) == "" {
		return nil, errors.New("搜索词不能为空")
	}
	if len(query) > 256 {
		return nil, errors.New("搜索词过长")
	}
	if useRegex {
		pat := query
		if !caseSensitive {
			pat = "(?i)" + pat
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, errors.New("正则表达式无效: " + err.Error())
		}
		return func(s string) bool { return re.MatchString(s) }, nil
	}
	needle := query
	if !caseSensitive {
		needle = strings.ToLower(query)
	}
	return func(s string) bool {
		if !caseSensitive {
			s = strings.ToLower(s)
		}
		return strings.Contains(s, needle)
	}, nil
}

// truncateLine 把命中行裁到便于前端展示的长度,并标记被截断。
func truncateLine(line string, max int) string {
	line = strings.TrimRight(line, "\r\n")
	if len(line) <= max {
		return line
	}
	// 按 rune 边界裁,避免把多字节字符切成乱码
	cut := 0
	for i := range line {
		if i > max {
			break
		}
		cut = i
	}
	return line[:cut] + "…"
}

// Search 在 dir 下递归搜索。searchContent=true 时进一步匹配文本文件内容。
//
// 安全边界(全部硬编码,不依赖调用方):
//   - 深度 searchMaxDepth 层
//   - 访问条目数 searchMaxVisited
//   - 结果数 searchMaxResults(达到即返回 Limited=true)
//   - 总耗时 ctx 超时(由调用方传入,超时返回 TimedOut=true 与已收集的结果)
//
// 符号链接不跟随:既避免环,也避免搜索逃出起始目录。
func (s *SFTPSession) Search(ctx context.Context, dir, query string, searchContent, useRegex, caseSensitive bool) (*SearchResult, error) {
	match, err := buildMatcher(query, useRegex, caseSensitive)
	if err != nil {
		return nil, err
	}

	root := s.resolve(dir)
	res := &SearchResult{Matches: []SearchMatch{}}
	visited := 0

	// 用迭代而非递归,便于在中途统一检查上限与超时。
	type frame struct {
		dir   string
		depth int
	}
	stack := []frame{{root, 0}}

	for len(stack) > 0 {
		select {
		case <-ctx.Done():
			res.TimedOut = true
			return res, nil
		default:
		}

		f := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		if f.depth > searchMaxDepth {
			continue
		}
		entries, err := s.client.ReadDir(f.dir)
		if err != nil {
			// 单个目录读不了(权限等)跳过,不让整次搜索失败
			continue
		}
		for _, e := range entries {
			if visited >= searchMaxVisited {
				res.Limited = true
				return res, nil
			}
			visited++
			child := path.Join(f.dir, e.Name())
			isDir := e.IsDir()
			isLink := e.Mode()&os.ModeSymlink != 0

			if match(e.Name()) && !isDir {
				res.Matches = append(res.Matches, SearchMatch{
					Path: child, Name: e.Name(), IsDir: false, Size: e.Size(),
				})
				if len(res.Matches) >= searchMaxResults {
					res.Limited = true
					res.Visited = visited
					return res, nil
				}
			}

			if isLink {
				continue // 不跟随符号链接
			}
			if isDir {
				stack = append(stack, frame{child, f.depth + 1})
				continue
			}
			if !searchContent {
				continue
			}
			if e.Size() > searchMaxFileBytes {
				continue // 超大文件不读内容
			}
			hits, ok := s.searchFileContent(child, match)
			if !ok {
				continue // 二进制或读失败,跳过
			}
			for _, h := range hits {
				res.Matches = append(res.Matches, SearchMatch{
					Path: child, Name: e.Name(), IsDir: false, Size: e.Size(),
					Line: h.line, Text: h.text,
				})
				if len(res.Matches) >= searchMaxResults {
					res.Limited = true
					res.Visited = visited
					return res, nil
				}
			}
		}
	}
	res.Visited = visited
	return res, nil
}

type contentHit struct {
	line int
	text string
}

// searchFileContent 读文件并按行匹配。为控制内存,最多读 searchMaxFileBytes。
// 返回 ok=false 表示这不是可搜索的文本文件(二进制/非 UTF-8)。
func (s *SFTPSession) searchFileContent(p string, match matcher) ([]contentHit, bool) {
	f, err := s.client.Open(p)
	if err != nil {
		return nil, false
	}
	defer f.Close()

	buf := make([]byte, searchMaxFileBytes)
	n, _ := f.Read(buf)
	if n <= 0 {
		return nil, false
	}
	data := buf[:n]
	if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return nil, false // 二进制,跳过
	}

	// 每个文件最多贡献 20 条命中,避免单文件刷屏
	const perFile = 20
	var hits []contentHit
	lines := strings.Split(string(data), "\n")
	for i, ln := range lines {
		if len(hits) >= perFile {
			break
		}
		if match(ln) {
			hits = append(hits, contentHit{line: i + 1, text: truncateLine(ln, 300)})
		}
	}
	return hits, true
}
