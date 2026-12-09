package projects

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ghauth"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// DefaultProjectsDir is where clone_project puts clones unless the
// projects_dir setting says otherwise.
const DefaultProjectsDir = "~/aven/projects"

// cloneTimeout bounds one clone; big repositories take a while.
const cloneTimeout = 2 * time.Hour

// cloneWaitDelay: how long a clone waits, once git has exited or been
// killed, for other processes to let go of git's stderr.
const cloneWaitDelay = 2 * time.Second

// ---- URL normalization ----

var (
	shorthandRe = regexp.MustCompile(`^([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(\.git)?/?$`)
	// git@host:path, the scp-like ssh syntax.
	scpRe     = regexp.MustCompile(`^([A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):([^/\\].*)$`)
	repoRe    = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	schemeRe  = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://`)
	ghPagesRe = regexp.MustCompile(`^/([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(\.git)?(/.*)?$`)
)

// NormalizeCloneURL turns what a user pastes into the URL git clones and
// the repository's directory name:
//
//	owner/repo, github.com/owner/repo  → https://github.com/owner/repo.git
//	https://github.com/owner/repo(.git)(/tree/main/...) → https://github.com/owner/repo.git
//	git@github.com:owner/repo.git      → as given
//	other https, ssh, git, file URLs   → as given
//	/abs/path, ~/path (a repo here)    → the expanded path
func NormalizeCloneURL(raw, home string) (cloneURL, name string, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", rpc.InvalidArgument("a repository URL is required")
	}
	if strings.HasPrefix(s, "-") || strings.ContainsAny(s, " \t\r\n") {
		return "", "", rpc.InvalidArgument("%q is not a repository URL", raw)
	}
	if strings.HasPrefix(strings.ToLower(s), "github.com/") {
		s = "https://" + s
	}
	switch {
	case shorthandRe.MatchString(s) && !strings.HasPrefix(s, "."):
		m := shorthandRe.FindStringSubmatch(s)
		return "https://github.com/" + m[1] + "/" + m[2] + ".git", m[2], nil
	case schemeRe.MatchString(s):
		u, perr := url.Parse(s)
		if perr != nil {
			return "", "", rpc.InvalidArgument("%q is not a repository URL: %v", raw, perr)
		}
		switch strings.ToLower(u.Scheme) {
		case "https", "http":
			if strings.EqualFold(u.Hostname(), "github.com") || strings.EqualFold(u.Hostname(), "www.github.com") {
				m := ghPagesRe.FindStringSubmatch(u.Path)
				if m == nil {
					return "", "", rpc.InvalidArgument("%q does not name a GitHub repository (owner/repo)", raw)
				}
				return "https://github.com/" + m[1] + "/" + m[2] + ".git", m[2], nil
			}
		case "ssh", "git", "file", "git+ssh", "ssh+git":
		default:
			return "", "", rpc.InvalidArgument("unsupported URL scheme %q", u.Scheme)
		}
		name := repoName(u.Path)
		if name == "" {
			return "", "", rpc.InvalidArgument("%q has no repository name", raw)
		}
		return s, name, nil
	case s == "~" || strings.HasPrefix(s, "~/") || filepath.IsAbs(s) || (len(s) > 1 && s[0] == '/'):
		p, perr := ExpandHome(s, home)
		if perr != nil {
			return "", "", perr
		}
		name := repoName(filepath.ToSlash(p))
		if name == "" {
			return "", "", rpc.InvalidArgument("%q has no repository name", raw)
		}
		return p, name, nil
	case scpRe.MatchString(s):
		m := scpRe.FindStringSubmatch(s)
		name := repoName(m[3])
		if name == "" {
			return "", "", rpc.InvalidArgument("%q has no repository name", raw)
		}
		return s, name, nil
	}
	return "", "", rpc.InvalidArgument("%q is not a repository URL: use https://github.com/owner/repo, git@github.com:owner/repo.git or owner/repo", raw)
}

// repoName is the last path element without ".git".
func repoName(p string) string {
	p = strings.TrimRight(p, "/")
	if i := strings.LastIndexAny(p, "/:"); i >= 0 {
		p = p[i+1:]
	}
	p = strings.TrimSuffix(p, ".git")
	if !repoRe.MatchString(p) || p == "." || p == ".." {
		return ""
	}
	return p
}

// repoKey identifies a repository across URL spellings, so an https and an
// ssh URL of one GitHub repo compare equal: "github.com/owner/repo".
func repoKey(u string) string {
	s := strings.TrimSpace(u)
	if s == "" {
		return ""
	}
	if !schemeRe.MatchString(s) {
		if m := scpRe.FindStringSubmatch(s); m != nil && !filepath.IsAbs(s) {
			return strings.ToLower(m[2]) + "/" + strings.ToLower(strings.TrimSuffix(strings.Trim(m[3], "/"), ".git"))
		}
		return "file:" + canonical(s)
	}
	pu, err := url.Parse(s)
	if err != nil {
		return s
	}
	if pu.Scheme == "file" {
		return "file:" + canonical(pu.Path)
	}
	return strings.ToLower(pu.Hostname()) + "/" + strings.ToLower(strings.TrimSuffix(strings.Trim(pu.Path, "/"), ".git"))
}

// ExpandHome expands a leading "~" to home and cleans the path. The result
// must be absolute.
func ExpandHome(p, home string) (string, error) {
	p = strings.TrimSpace(p)
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home == "" {
			return "", rpc.InvalidArgument("cannot expand ~: no home directory")
		}
		p = filepath.Join(home, p[1:])
	} else if strings.HasPrefix(p, "~") {
		return "", rpc.InvalidArgument("%q: only ~ for your own home directory is supported", p)
	}
	if !filepath.IsAbs(p) {
		return "", rpc.InvalidArgument("%q must be an absolute path or start with ~", p)
	}
	return filepath.Clean(p), nil
}

// ---- settings ----

func (s *Service) home() string {
	if s.opts.HomeDir != "" {
		return s.opts.HomeDir
	}
	h, _ := os.UserHomeDir()
	return h
}

// ProjectSettings returns this machine's project settings.
func (s *Service) ProjectSettings(ctx context.Context) (*avenv1.ProjectSettings, error) {
	var dir string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM project_settings WHERE key = 'projects_dir'`).Scan(&dir)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if dir == "" {
		dir = DefaultProjectsDir
	}
	path, err := ExpandHome(dir, s.home())
	if err != nil {
		return nil, err
	}
	return &avenv1.ProjectSettings{ProjectsDir: dir, ProjectsDirPath: path, DefaultProjectsDir: DefaultProjectsDir}, nil
}

// SetProjectSettings stores the projects folder; empty resets it.
func (s *Service) SetProjectSettings(ctx context.Context, req *avenv1.SetProjectSettingsRequest) (*avenv1.ProjectSettings, error) {
	dir := strings.TrimSpace(req.GetProjectsDir())
	if dir != "" {
		if _, err := ExpandHome(dir, s.home()); err != nil {
			return nil, err
		}
		if len(dir) > 1 {
			dir = strings.TrimRight(dir, `/\`)
		}
	}
	if dir == "" || dir == DefaultProjectsDir {
		if _, err := s.db.ExecContext(ctx, `DELETE FROM project_settings WHERE key = 'projects_dir'`); err != nil {
			return nil, err
		}
	} else if _, err := s.db.ExecContext(ctx, `INSERT INTO project_settings(key, value) VALUES('projects_dir', ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, dir); err != nil {
		return nil, err
	}
	return s.ProjectSettings(ctx)
}

// ---- clone ----

// cloning holds destinations with a clone in progress, so two clones never
// write one directory.
var cloning sync.Map

// CloneProject clones req.url and adds the clone as a project. emit gets
// each event; the last is a project or a failure. A cancelled ctx kills git
// and removes the partial clone; CloneProject then returns ctx's error.
func (s *Service) CloneProject(ctx context.Context, req *avenv1.CloneProjectRequest, emit func(*avenv1.CloneEvent) error) error {
	home := s.home()
	cloneURL, name, err := NormalizeCloneURL(req.GetUrl(), home)
	if err != nil {
		return err
	}
	if n := strings.TrimSpace(req.GetName()); n != "" {
		name = n
	}
	if name == "." || name == ".." || strings.ContainsAny(name, `/\`) || strings.TrimSpace(name) != name || name == "" {
		return rpc.InvalidArgument("%q cannot be used as a directory name", name)
	}
	parentSpec := req.GetParentDir()
	if strings.TrimSpace(parentSpec) == "" {
		st, err := s.ProjectSettings(ctx)
		if err != nil {
			return err
		}
		parentSpec = st.GetProjectsDir()
	}
	parent, err := ExpandHome(parentSpec, home)
	if err != nil {
		return err
	}
	dest := filepath.Join(parent, name)

	fail := func(kind avenv1.CloneFailureKind, msg string, same bool) error {
		return emit(&avenv1.CloneEvent{Kind: &avenv1.CloneEvent_Failure{Failure: &avenv1.CloneFailure{
			Kind: kind, Message: msg, Destination: dest, SameRepository: same,
		}}})
	}
	if _, busy := cloning.LoadOrStore(dest, true); busy {
		return fail(avenv1.CloneFailureKind_CLONE_FAILURE_KIND_DESTINATION_EXISTS, dest+" is being cloned already", false)
	}
	defer cloning.Delete(dest)

	existed := false
	if fi, err := os.Lstat(dest); err == nil {
		if !fi.IsDir() || !emptyDir(dest) {
			same := fi.IsDir() && sameRepository(ctx, dest, cloneURL)
			msg := dest + " already exists"
			if same {
				msg += " and is a clone of this repository"
			}
			return fail(avenv1.CloneFailureKind_CLONE_FAILURE_KIND_DESTINATION_EXISTS, msg, same)
		}
		existed = true
	}
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return fail(avenv1.CloneFailureKind_CLONE_FAILURE_KIND_OTHER, fmt.Sprintf("cannot create %s: %v", parent, err), false)
	}
	cleanup := func() {
		_ = os.RemoveAll(dest)
		if existed {
			_ = os.Mkdir(dest, 0o755)
		}
	}

	progress := func(phase string, pct int32) error {
		return emit(&avenv1.CloneEvent{Kind: &avenv1.CloneEvent_Progress{Progress: &avenv1.CloneProgress{
			Phase: phase, Percent: pct, Destination: dest, Url: cloneURL,
		}}})
	}
	if err := progress("Starting", -1); err != nil {
		return err
	}
	gitErr, err := runClone(ctx, cloneURL, dest, progress)
	if err != nil {
		cleanup()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	if gitErr != "" {
		cleanup()
		return fail(classifyCloneError(gitErr), gitErr, false)
	}
	p, err := s.AddProject(ctx, &avenv1.AddProjectRequest{Path: dest, Name: name})
	if err != nil {
		// The clone is fine; keep it so the user can add it by hand.
		return err
	}
	return emit(&avenv1.CloneEvent{Kind: &avenv1.CloneEvent_Project{Project: p}})
}

func emptyDir(dir string) bool {
	f, err := os.Open(dir)
	if err != nil {
		return false
	}
	defer f.Close()
	_, err = f.Readdirnames(1)
	return errors.Is(err, io.EOF)
}

// sameRepository reports whether dir is a checkout whose origin is the
// repository at cloneURL.
func sameRepository(ctx context.Context, dir, cloneURL string) bool {
	origin, err := git(ctx, gitTimeout, dir, "remote", "get-url", "origin")
	if err != nil {
		return false
	}
	return repoKey(origin) != "" && repoKey(origin) == repoKey(cloneURL)
}

var progressRe = regexp.MustCompile(`^(?:remote: )?([A-Za-z][A-Za-z ]*[A-Za-z]):\s+(\d{1,3})%`)

// runClone runs git clone and reports its progress. It returns git's
// error text when git failed, or err when git could not run or ctx ended.
func runClone(ctx context.Context, cloneURL, dest string, progress func(string, int32) error) (gitErr string, err error) {
	ctx, cancel := context.WithTimeout(ctx, cloneTimeout)
	defer cancel()
	args := append(ghauth.CredentialArgs(ctx, cloneURL, true), "clone", "--progress", "--", cloneURL, dest)
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = filepath.Dir(dest)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never", "GIT_ASKPASS=", "SSH_ASKPASS=")
	if os.Getenv("GIT_SSH_COMMAND") == "" && os.Getenv("GIT_SSH") == "" {
		if c, _ := git(ctx, gitTimeout, cmd.Dir, "config", "--get", "core.sshCommand"); c == "" {
			// No tty to answer a passphrase or host key prompt: fail
			// instead, and accept a new host's key the first time.
			cmd.Env = append(cmd.Env, "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new")
		}
	}
	setProcessGroup(cmd)
	cmd.Cancel = func() error {
		killProcessGroup(cmd)
		return nil
	}
	// stderr goes through a pipe that Wait owns, not StderrPipe: reading
	// StderrPipe to EOF before Wait waits for every process holding the
	// pipe, and a helper that outlives git (one that escaped the group
	// kill, an ssh ControlPersist master) would hold a cancelled clone
	// open for its lifetime. WaitDelay bounds that wait once git exits or
	// ctx ends.
	cmd.WaitDelay = cloneWaitDelay
	pr, pw := io.Pipe()
	cmd.Stderr = pw
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("git clone: %w", err)
	}

	var tail []string // non-progress lines, for the error message
	var sendErr error
	scanned := make(chan struct{})
	go func() {
		defer close(scanned)
		defer io.Copy(io.Discard, pr) // a too-long line stops the scanner; keep git unblocked
		lastPhase, lastPct := "", int32(-2)
		lastSent := time.Time{}
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		sc.Split(splitCRLF)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			if m := progressRe.FindStringSubmatch(line); m != nil {
				pct, _ := strconv.Atoi(m[2])
				phase := m[1]
				// Phase changes and the end of a phase always go out;
				// within a phase at most ten updates a second.
				if sendErr == nil && (phase != lastPhase || (int32(pct) != lastPct && (pct == 100 || time.Since(lastSent) > 100*time.Millisecond))) {
					sendErr = progress(phase, int32(pct))
					lastPhase, lastPct, lastSent = phase, int32(pct), time.Now()
					if sendErr != nil {
						cancel()
					}
				}
				continue
			}
			if strings.HasPrefix(line, "Cloning into") || strings.HasPrefix(line, "remote: ") && !strings.Contains(strings.ToLower(line), "error") {
				continue
			}
			tail = append(tail, line)
			if len(tail) > 8 {
				tail = tail[1:]
			}
		}
	}()
	werr := cmd.Wait()
	pw.Close()
	<-scanned
	if errors.Is(werr, exec.ErrWaitDelay) {
		werr = nil // git exited 0; a leftover helper held stderr
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if sendErr != nil {
		return "", sendErr
	}
	if werr != nil {
		var ee *exec.ExitError
		if !errors.As(werr, &ee) {
			return "", fmt.Errorf("git clone: %w", werr)
		}
		msg := strings.Join(tail, "\n")
		if msg == "" {
			msg = werr.Error()
		}
		return msg, nil
	}
	return "", nil
}

// splitCRLF splits on \n and on \r: git redraws progress lines with \r.
func splitCRLF(data []byte, atEOF bool) (int, []byte, error) {
	if i := bytes.IndexAny(data, "\r\n"); i >= 0 {
		return i + 1, data[:i], nil
	}
	if atEOF && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

// classifyCloneError maps git's message to a failure kind.
func classifyCloneError(msg string) avenv1.CloneFailureKind {
	m := strings.ToLower(msg)
	has := func(subs ...string) bool {
		for _, s := range subs {
			if strings.Contains(m, s) {
				return true
			}
		}
		return false
	}
	switch {
	case has("could not create work tree", "could not create leading directories", "no space left"):
		return avenv1.CloneFailureKind_CLONE_FAILURE_KIND_OTHER
	case has("repository not found", "does not appear to be a git repository", "does not exist", "not found", "error: 404"):
		return avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NOT_FOUND
	case has("authentication failed", "could not read username", "could not read password", "permission denied",
		"terminal prompts disabled", "invalid username or password", "host key verification failed", "error: 403", "returned error: 401", "returned error: 403"):
		return avenv1.CloneFailureKind_CLONE_FAILURE_KIND_AUTH
	case has("could not resolve host", "connection refused", "connection timed out", "operation timed out", "network is unreachable",
		"no route to host", "failed to connect", "connection reset", "temporary failure in name resolution", "early eof", "ssl certificate", "ssl connect", "gnutls", "tls handshake"):
		return avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NETWORK
	}
	return avenv1.CloneFailureKind_CLONE_FAILURE_KIND_OTHER
}
