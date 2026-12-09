package files

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Search limits. Variables so tests can lower them.
var (
	searchTimeout   = 30 * time.Second
	findTimeout     = 10 * time.Second
	maxScanFiles    = 200000
	maxSearchSize   = int64(1 << 20) // files above this are skipped
	searchWorkers   = 8
	fileListTTL     = 3 * time.Second
	matchBatchDelay = 80 * time.Millisecond
)

const (
	defaultFindLimit    = 100
	maxFindLimit        = 1000
	defaultContentLimit = 2000
	maxContentLimit     = 20000
	matchBatchSize      = 200
	maxPreviewBytes     = 240
	previewLead         = 60
	maxRangesPerLine    = 50
)

// Search engines for search_content; "" picks the first available.
const (
	engineRg   = "rg"
	engineGit  = "git-grep"
	engineWalk = "walk"
)

// searchRoot resolves root to a real, existing directory.
func searchRoot(p string) (string, error) {
	r, err := resolvePath(p)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(r)
	if err != nil {
		return "", fsErr(err)
	}
	fi, err := os.Stat(real)
	if err != nil {
		return "", fsErr(err)
	}
	if !fi.IsDir() {
		return "", rpc.InvalidArgument("not a directory: %s", r)
	}
	return real, nil
}

// cleanRel returns rel as a clean, slash-separated path inside the root,
// or ok false for one that leaves it ("..", absolute) or names .git.
func cleanRel(rel string) (string, bool) {
	if rel == "" || filepath.IsAbs(rel) || strings.HasPrefix(rel, "/") {
		return "", false
	}
	rel = filepath.ToSlash(filepath.Clean(filepath.FromSlash(rel)))
	if rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
		return "", false
	}
	if rel == ".git" || strings.HasPrefix(rel, ".git/") || strings.Contains(rel, "/.git/") {
		return "", false
	}
	return rel, true
}

// rootGuard checks that a result path stays inside root once symlinks
// are resolved; answers are cached per path.
type rootGuard struct {
	root  string
	mu    sync.Mutex
	cache map[string]bool
}

func newRootGuard(root string) *rootGuard { return &rootGuard{root: root, cache: map[string]bool{}} }

// file reports whether rel is a regular file (or a symlink to one) inside
// root, at most maxSize bytes when maxSize > 0.
func (g *rootGuard) file(rel string, maxSize int64) bool {
	g.mu.Lock()
	ok, seen := g.cache[rel]
	g.mu.Unlock()
	if seen {
		return ok
	}
	ok = g.check(rel, maxSize)
	g.mu.Lock()
	g.cache[rel] = ok
	g.mu.Unlock()
	return ok
}

func (g *rootGuard) check(rel string, maxSize int64) bool {
	p := filepath.Join(g.root, filepath.FromSlash(rel))
	real, err := filepath.EvalSymlinks(p)
	if err != nil || !within(g.root, real) {
		return false
	}
	fi, err := os.Stat(real)
	if err != nil || !fi.Mode().IsRegular() {
		return false
	}
	return maxSize <= 0 || fi.Size() <= maxSize
}

func within(root, p string) bool {
	r, err := filepath.Rel(root, p)
	return err == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) && !filepath.IsAbs(r)
}

// gitWorkTree reports whether root is inside a git work tree.
func gitWorkTree(ctx context.Context, root string) bool {
	out, err := gitOutput(ctx, root, "rev-parse", "--is-inside-work-tree")
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func gitCmd(ctx context.Context, root string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", root, "-c", "core.quotepath=off"}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C")
	cmd.WaitDelay = time.Second
	return cmd
}

func gitOutput(ctx context.Context, root string, args ...string) ([]byte, error) {
	return gitCmd(ctx, root, args...).Output()
}

// --- file list (find_files and the walk engine) ---

type fileList struct {
	paths     []string
	truncated bool
	at        time.Time
}

// fileLists caches each root's file list briefly, so typing a query does
// not list the worktree on every key.
type fileLists struct {
	mu    sync.Mutex
	lists map[string]*fileList
}

func (c *fileLists) get(ctx context.Context, root string, ignored bool) (*fileList, error) {
	key := root
	if ignored {
		key += "\x00ignored"
	}
	c.mu.Lock()
	if l := c.lists[key]; l != nil && time.Since(l.at) < fileListTTL {
		c.mu.Unlock()
		return l, nil
	}
	c.mu.Unlock()
	paths, truncated, err := listFiles(ctx, root, ignored, maxScanFiles)
	if err != nil {
		return nil, err
	}
	l := &fileList{paths: paths, truncated: truncated, at: time.Now()}
	c.mu.Lock()
	if c.lists == nil {
		c.lists = map[string]*fileList{}
	}
	c.lists[key] = l
	c.mu.Unlock()
	return l, nil
}

// listFiles lists the files under root as clean relative paths: git's
// tracked and untracked files (minus ignored ones unless ignored is set)
// in a work tree, else a walk that skips .git and does not follow
// symlinks. At most max paths.
func listFiles(ctx context.Context, root string, ignored bool, max int) ([]string, bool, error) {
	if gitWorkTree(ctx, root) {
		args := []string{"ls-files", "-z", "--cached", "--others"}
		if !ignored {
			args = append(args, "--exclude-standard")
		}
		paths, truncated, err := gitList(ctx, root, max, args...)
		if err == nil {
			return paths, truncated, nil
		}
		if ctx.Err() != nil {
			return nil, false, ctx.Err()
		}
		// git failed (an odd repository): walk instead.
	}
	return walkFiles(ctx, root, max)
}

// gitList runs a NUL-separated git listing, stopping at max entries.
func gitList(ctx context.Context, root string, max int, args ...string) ([]string, bool, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := gitCmd(ctx, root, args...)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, false, err
	}
	if err := cmd.Start(); err != nil {
		return nil, false, err
	}
	seen := map[string]bool{}
	var paths []string
	truncated := false
	r := bufio.NewReaderSize(out, 64<<10)
	for {
		rec, err := r.ReadString(0)
		if rec = strings.TrimSuffix(rec, "\x00"); rec != "" && !strings.HasSuffix(rec, "/") {
			if rel, ok := cleanRel(rec); ok && !seen[rel] {
				seen[rel] = true
				if len(paths) >= max {
					truncated = true
					cancel()
					break
				}
				paths = append(paths, rel)
			}
		}
		if err != nil {
			break
		}
	}
	_, _ = io.Copy(io.Discard, r)
	werr := cmd.Wait()
	if truncated {
		return paths, true, nil
	}
	if werr != nil {
		return nil, false, werr
	}
	return paths, false, nil
}

func walkFiles(ctx context.Context, root string, max int) ([]string, bool, error) {
	var paths []string
	truncated := false
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == root {
				return err
			}
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.IsDir() {
			if d.Name() == ".git" && p != root {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil // symlinks and devices: not followed
		}
		if len(paths) >= max {
			truncated = true
			return fs.SkipAll
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		if r, ok := cleanRel(rel); ok {
			paths = append(paths, r)
		}
		return nil
	})
	if err != nil {
		return nil, false, fsErr(err)
	}
	return paths, truncated, nil
}

// --- find_files ---

func (s *Service) findFiles(ctx context.Context, req *avenv1.FindFilesRequest) (*avenv1.FoundFiles, error) {
	root, err := searchRoot(req.GetRoot())
	if err != nil {
		return nil, err
	}
	limit := int(req.GetLimit())
	if limit == 0 {
		limit = defaultFindLimit
	}
	limit = min(limit, maxFindLimit)
	ctx, cancel := context.WithTimeout(ctx, findTimeout)
	defer cancel()
	list, err := s.fileLists.get(ctx, root, req.GetIncludeIgnored())
	if err != nil {
		if ctx.Err() != nil {
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "listing files timed out")
		}
		return nil, err
	}
	q := newFuzzyQuery(req.GetQuery())
	found := make([]*avenv1.FoundFile, 0, min(len(list.paths), 4*limit))
	for i, p := range list.paths {
		if i%4096 == 0 && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		score, pos, ok := fuzzyScore(q, p)
		if ok {
			found = append(found, &avenv1.FoundFile{Path: p, Score: int32(score), Positions: pos})
		}
	}
	sort.Slice(found, func(i, j int) bool {
		a, b := found[i], found[j]
		if a.Score != b.Score {
			return a.Score > b.Score
		}
		if len(a.Path) != len(b.Path) {
			return len(a.Path) < len(b.Path)
		}
		return a.Path < b.Path
	})
	// Drop files gone since listing (git lists deleted tracked files) and
	// links that leave the root, checking only the ones returned.
	guard := newRootGuard(root)
	out := &avenv1.FoundFiles{Scanned: uint32(len(list.paths)), Truncated: list.truncated}
	for _, f := range found {
		if len(out.Files) == limit {
			out.Truncated = true
			break
		}
		if guard.file(f.Path, 0) {
			out.Files = append(out.Files, f)
		}
	}
	return out, nil
}

// --- search_content ---

type contentQuery struct {
	req   *avenv1.SearchContentRequest
	re    *regexp.Regexp
	globs *globSet
	root  string
	guard *rootGuard
}

func compileQuery(req *avenv1.SearchContentRequest) (*regexp.Regexp, error) {
	if req.GetQuery() == "" {
		return nil, rpc.InvalidArgument("empty query")
	}
	pat := req.GetQuery()
	if !req.GetRegex() {
		pat = regexp.QuoteMeta(pat)
	}
	if req.GetWholeWord() {
		pat = `\b(?:` + pat + `)\b`
	}
	if !req.GetCaseSensitive() {
		pat = "(?i)" + pat
	}
	re, err := regexp.Compile(pat)
	if err != nil {
		return nil, rpc.InvalidArgument("invalid regular expression: %v", err)
	}
	return re, nil
}

// engineFunc sends matches to out until it is done or ctx ends.
type engineFunc func(ctx context.Context, q *contentQuery, out chan<- *avenv1.ContentMatch) error

func (s *Service) pickEngine(ctx context.Context, root string) (string, engineFunc) {
	name := s.opts.searchEngine
	if name == "" {
		switch {
		case lookRg() != "":
			name = engineRg
		case gitWorkTree(ctx, root):
			name = engineGit
		default:
			name = engineWalk
		}
	}
	switch name {
	case engineRg:
		return name, rgEngine
	case engineGit:
		return name, gitGrepEngine
	default:
		return engineWalk, walkEngine
	}
}

func lookRg() string {
	p, err := exec.LookPath("rg")
	if err != nil {
		return ""
	}
	return p
}

func (s *Service) searchContent(ctx context.Context, req *avenv1.SearchContentRequest, send func(*avenv1.ContentMatches) error) error {
	root, err := searchRoot(req.GetRoot())
	if err != nil {
		return err
	}
	re, err := compileQuery(req)
	if err != nil {
		return err
	}
	globs, err := newGlobSet(req.GetInclude(), req.GetExclude())
	if err != nil {
		return err
	}
	limit := int(req.GetLimit())
	if limit == 0 {
		limit = defaultContentLimit
	}
	limit = min(limit, maxContentLimit)

	parent := ctx
	ctx, cancel := context.WithTimeout(ctx, searchTimeout)
	defer cancel()
	name, engine := s.pickEngine(ctx, root)
	q := &contentQuery{req: req, re: re, globs: globs, root: root, guard: newRootGuard(root)}

	out := make(chan *avenv1.ContentMatch, matchBatchSize)
	errc := make(chan error, 1)
	go func() {
		errc <- engine(ctx, q, out)
		close(out)
	}()

	batch := &avenv1.ContentMatches{Engine: name}
	flush := func() error {
		if len(batch.Matches) == 0 {
			return nil
		}
		err := send(batch)
		batch = &avenv1.ContentMatches{Engine: name}
		return err
	}
	tick := time.NewTicker(matchBatchDelay)
	defer tick.Stop()
	count := 0
	truncated := false
loop:
	for {
		select {
		case m, ok := <-out:
			if !ok {
				break loop
			}
			if count == limit {
				truncated = true
				cancel()
				continue // drain until the engine stops
			}
			count++
			batch.Matches = append(batch.Matches, m)
			if len(batch.Matches) >= matchBatchSize {
				if err := flush(); err != nil {
					return err
				}
			}
		case <-tick.C:
			if err := flush(); err != nil {
				return err
			}
		}
	}
	engineErr := <-errc
	if parent.Err() != nil {
		return parent.Err()
	}
	timedOut := !truncated && errors.Is(ctx.Err(), context.DeadlineExceeded)
	if engineErr != nil && !truncated && !timedOut {
		return engineErr
	}
	batch.Done = true
	batch.Truncated = truncated || timedOut
	batch.TimedOut = timedOut
	return send(batch)
}

// emit sends m unless ctx is done; false means stop.
func emit(ctx context.Context, out chan<- *avenv1.ContentMatch, m *avenv1.ContentMatch) bool {
	select {
	case out <- m:
		return true
	case <-ctx.Done():
		return false
	}
}

// accept reports whether a result path from an engine may be returned.
func (q *contentQuery) accept(rel string) (string, bool) {
	rel, ok := cleanRel(rel)
	if !ok || !q.globs.match(rel) {
		return "", false
	}
	return rel, q.guard.file(rel, maxSearchSize)
}

// makeMatch builds a match for one line with its matches as byte ranges.
func makeMatch(rel string, lineNo int, line []byte, ranges [][2]int) *avenv1.ContentMatch {
	line = bytes.TrimRight(line, "\r\n")
	// Ranges past the trimmed end (a match on "\r") are clipped.
	var rs [][2]int
	for _, r := range ranges {
		if r[0] >= len(line) {
			continue
		}
		rs = append(rs, [2]int{r[0], min(r[1], len(line))})
		if len(rs) == maxRangesPerLine {
			break
		}
	}
	col := 1
	if len(rs) > 0 {
		col = utf16Len(line[:rs[0][0]]) + 1
	}
	// Long lines: a window that starts a little before the first match.
	start, end, lead := 0, len(line), ""
	if len(line) > maxPreviewBytes {
		if len(rs) > 0 && rs[0][0] > previewLead {
			start = runeStart(line, rs[0][0]-previewLead)
			lead = "…"
		}
		end = runeStart(line, min(len(line), start+maxPreviewBytes))
		if end <= start {
			end = len(line)
		}
	}
	// Leading indentation is not worth the width.
	if start == 0 {
		for start < end && (line[start] == ' ' || line[start] == '\t') && (len(rs) == 0 || start < rs[0][0]) {
			start++
		}
	}
	m := &avenv1.ContentMatch{Path: rel, Line: uint32(lineNo), Column: uint32(col)}
	var b strings.Builder
	b.WriteString(lead)
	offsets := make(map[int]int, 2*len(rs)) // byte offset in line -> UTF-16 offset in preview
	want := map[int]bool{}
	for _, r := range rs {
		want[r[0]], want[r[1]] = true, true
	}
	u := utf16Len([]byte(lead))
	for i := start; i < end; {
		if want[i] {
			offsets[i] = u
		}
		r, size := utf8.DecodeRune(line[i:])
		b.WriteRune(r)
		u += utf16.RuneLen(r)
		i += size
	}
	offsets[end] = u
	m.Preview = b.String()
	for _, r := range rs {
		if r[1] <= start || r[0] >= end {
			continue
		}
		s, ok1 := offsets[max(r[0], start)]
		e, ok2 := offsets[min(r[1], end)]
		if !ok1 {
			s = 0
		}
		if !ok2 {
			e = u
		}
		if e > s {
			m.Ranges = append(m.Ranges, &avenv1.MatchRange{Start: uint32(s), End: uint32(e)})
		}
	}
	return m
}

// runeStart moves i back to the start of the UTF-8 sequence holding it.
func runeStart(b []byte, i int) int {
	for i > 0 && i < len(b) && !utf8.RuneStart(b[i]) {
		i--
	}
	return i
}

// --- engines ---

// rgEngine runs ripgrep with JSON output. rg applies .gitignore, skips
// binary files and does not follow symlinks; the include and exclude
// globs and the size cap are passed on and checked again here.
func rgEngine(ctx context.Context, q *contentQuery, out chan<- *avenv1.ContentMatch) error {
	req := q.req
	args := []string{"--json", "--no-config", "--hidden", "--no-messages", "--max-filesize", "1M", "-g", "!.git"}
	if req.GetCaseSensitive() {
		args = append(args, "--case-sensitive")
	} else {
		args = append(args, "--ignore-case")
	}
	if req.GetWholeWord() {
		args = append(args, "--word-regexp")
	}
	if !req.GetRegex() {
		args = append(args, "--fixed-strings")
	}
	for _, g := range req.GetInclude() {
		for _, one := range splitGlobs(g) {
			if one = cleanGlob(one); one != "" {
				args = append(args, "-g", one)
			}
		}
	}
	for _, g := range req.GetExclude() {
		for _, one := range splitGlobs(g) {
			if one = cleanGlob(one); one != "" {
				args = append(args, "-g", "!"+one)
			}
		}
	}
	args = append(args, "-e", req.GetQuery(), "--", ".")
	cmd := exec.CommandContext(ctx, lookRgOr("rg"), args...)
	cmd.Dir = q.root
	cmd.WaitDelay = time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	r := bufio.NewReaderSize(stdout, 256<<10)
	stopped := false
	for !stopped {
		line, rerr := r.ReadBytes('\n')
		if len(line) > 0 {
			if m := parseRgLine(q, line); m != nil && !emit(ctx, out, m) {
				stopped = true
			}
		}
		if rerr != nil {
			break
		}
	}
	_, _ = io.Copy(io.Discard, r)
	err = cmd.Wait()
	if stopped || ctx.Err() != nil {
		return ctx.Err()
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) && ee.ExitCode() == 1 {
		return nil // no matches
	}
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return rpc.InvalidArgument("rg: %s", firstLine(msg))
	}
	return nil
}

func lookRgOr(def string) string {
	if p := lookRg(); p != "" {
		return p
	}
	return def
}

type rgText struct {
	Text  *string `json:"text"`
	Bytes *string `json:"bytes"`
}

type rgMessage struct {
	Type string `json:"type"`
	Data struct {
		Path       rgText `json:"path"`
		Lines      rgText `json:"lines"`
		LineNumber int    `json:"line_number"`
		Submatches []struct {
			Start int `json:"start"`
			End   int `json:"end"`
		} `json:"submatches"`
	} `json:"data"`
}

func parseRgLine(q *contentQuery, line []byte) *avenv1.ContentMatch {
	var msg rgMessage
	if json.Unmarshal(line, &msg) != nil || msg.Type != "match" {
		return nil
	}
	// Paths or lines that are not UTF-8 come base64-encoded: skip them.
	if msg.Data.Path.Text == nil || msg.Data.Lines.Text == nil {
		return nil
	}
	rel, ok := q.accept(strings.TrimPrefix(*msg.Data.Path.Text, "./"))
	if !ok {
		return nil
	}
	text := []byte(*msg.Data.Lines.Text)
	ranges := make([][2]int, 0, len(msg.Data.Submatches))
	for _, s := range msg.Data.Submatches {
		if s.Start >= 0 && s.End >= s.Start && s.End <= len(text) {
			ranges = append(ranges, [2]int{s.Start, s.End})
		}
	}
	return makeMatch(rel, msg.Data.LineNumber, text, ranges)
}

// gitGrepEngine runs git grep over tracked and untracked, not ignored,
// text files; match ranges come from the Go pattern.
func gitGrepEngine(ctx context.Context, q *contentQuery, out chan<- *avenv1.ContentMatch) error {
	req := q.req
	// git grep -E uses the platform's POSIX regex: macOS has no \w, \d or \s,
	// so the same pattern found nothing there. Regex searches use the walker,
	// whose Go (RE2) syntax matches rg's on every machine and which still
	// lists files through git, so ignored files stay out.
	if req.GetRegex() {
		return walkEngine(ctx, q, out)
	}
	args := []string{"grep", "--no-color", "-n", "-z", "-I", "--untracked", "--full-name"}
	if !req.GetCaseSensitive() {
		args = append(args, "-i")
	}
	if req.GetWholeWord() {
		args = append(args, "-w")
	}
	args = append(args, "-F")
	args = append(args, "-e", req.GetQuery(), "--", ".")
	// --full-name prints paths from the repository top; strip the root's prefix.
	prefix := ""
	if p, err := gitOutput(ctx, q.root, "rev-parse", "--show-prefix"); err == nil {
		prefix = strings.TrimSpace(string(p))
	}
	cmd := gitCmd(ctx, q.root, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	r := bufio.NewReaderSize(stdout, 256<<10)
	stopped := false
	for !stopped {
		rec, rerr := r.ReadBytes('\n')
		if len(rec) > 0 {
			// path NUL line NUL text
			parts := bytes.SplitN(rec, []byte{0}, 3)
			if len(parts) == 3 {
				rel := strings.TrimPrefix(string(parts[0]), prefix)
				n := atoi(parts[1])
				if rel, ok := q.accept(rel); ok && n > 0 {
					text := bytes.TrimRight(parts[2], "\r\n")
					if m := makeMatch(rel, n, text, findRanges(q.re, text)); !emit(ctx, out, m) {
						stopped = true
					}
				}
			}
		}
		if rerr != nil {
			break
		}
	}
	_, _ = io.Copy(io.Discard, r)
	err = cmd.Wait()
	if stopped || ctx.Err() != nil {
		return ctx.Err()
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) && ee.ExitCode() == 1 {
		return nil
	}
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return rpc.InvalidArgument("git grep: %s", firstLine(msg))
	}
	return nil
}

func atoi(b []byte) int {
	n := 0
	for _, c := range b {
		if c < '0' || c > '9' {
			return 0
		}
		n = n*10 + int(c-'0')
	}
	return n
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

func findRanges(re *regexp.Regexp, line []byte) [][2]int {
	idx := re.FindAllIndex(line, maxRangesPerLine)
	out := make([][2]int, 0, len(idx))
	for _, m := range idx {
		if m[1] > m[0] {
			out = append(out, [2]int{m[0], m[1]})
		}
	}
	return out
}

// walkEngine lists files (git's list in a work tree, else a walk) and
// searches them in Go with bounded concurrency, skipping binary and
// large files.
func walkEngine(ctx context.Context, q *contentQuery, out chan<- *avenv1.ContentMatch) error {
	paths, _, err := listFiles(ctx, q.root, false, maxScanFiles)
	if err != nil {
		return err
	}
	work := make(chan string)
	var wg sync.WaitGroup
	for range searchWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for rel := range work {
				if !searchFile(ctx, q, rel, out) {
					return
				}
			}
		}()
	}
feed:
	for _, p := range paths {
		rel, ok := q.accept(p)
		if !ok {
			continue
		}
		select {
		case work <- rel:
		case <-ctx.Done():
			break feed
		}
	}
	close(work)
	wg.Wait()
	return ctx.Err()
}

// searchFile emits the matching lines of one file; false means stop.
func searchFile(ctx context.Context, q *contentQuery, rel string, out chan<- *avenv1.ContentMatch) bool {
	if ctx.Err() != nil {
		return false
	}
	data, err := os.ReadFile(filepath.Join(q.root, filepath.FromSlash(rel)))
	if err != nil || int64(len(data)) > maxSearchSize || looksBinary(data) {
		return true
	}
	lineNo := 0
	for len(data) > 0 {
		lineNo++
		line := data
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			line, data = data[:i], data[i+1:]
		} else {
			data = nil
		}
		if rs := findRanges(q.re, line); len(rs) > 0 {
			if !emit(ctx, out, makeMatch(rel, lineNo, line, rs)) {
				return false
			}
		}
	}
	return true
}

// looksBinary: a NUL byte in the first 8 KB, as git and grep decide.
func looksBinary(data []byte) bool {
	return bytes.IndexByte(data[:min(len(data), 8000)], 0) >= 0
}
