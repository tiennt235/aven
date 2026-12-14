package machines

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sshx"
)

// keepaliveInterval is how often the SSH connection is checked; a
// variable so tests can shorten it.
var keepaliveInterval = 15 * time.Second

// probeTimeout bounds the probe on a live connection whose shell stalls
// (one small script that answers in well under a second). It does not
// end a dead tunnel: closing the session waits for the remote to answer.
// The keepalive started after the dial ends that.
const probeTimeout = 30 * time.Second

// permanentError is a connect failure that retrying will not fix until
// the user acts (unknown host key, unsupported platform, ...).
type permanentError struct{ error }

func (e permanentError) Unwrap() error { return e.error }

func isPermanent(err error) bool {
	var p permanentError
	var hk *sshx.HostKeyError
	var auth *sshx.AuthError
	return errors.As(err, &p) || errors.As(err, &hk) || errors.As(err, &auth)
}

// remote is one live SSH connection to a machine, with avend running
// there behind link.
type remote struct {
	client *ssh.Client
	link   *link
	info   *avenv1.GetInfoResponse
	// update is how far the daemon is from this host's version (nil: there).
	update *avenv1.RemoteDaemonUpdate
	stop   func() // closes the session and the SSH connection

	// use is read-held by commands that must finish on this connection
	// (see hold); close takes it to wait for them before closing SSH.
	use sync.RWMutex
}

// close ends the link at once, then the SSH connection once held
// commands are done.
func (r *remote) close() {
	r.link.close(errDisconnected)
	r.use.Lock()
	defer r.use.Unlock()
	r.stop()
}

// hold keeps the SSH connection open, even if the link drops, until the
// returned release is called. False once the connection is closing.
func (r *remote) hold() (release func(), ok bool) {
	if !r.use.TryRLock() {
		return nil, false
	}
	return r.use.RUnlock, true
}

// stopDaemon sends SIGTERM to the remote avend. The daemon exiting drops
// the link while the kill command waits for its exit status, so callers
// hold the connection first.
func (r *remote) stopDaemon(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_, err := run(ctx, r.client, fmt.Sprintf("kill -TERM %d", r.info.GetPid()), nil)
	return err
}

// dialRemote connects over SSH, makes sure this version of avend is on
// the machine, starts `avend proxy` there and speaks the protocol over it.
//
// memo carries what earlier connections learnt about updating the
// remote's daemon; the returned remote's update says what is left.
func (s *Service) dialRemote(ctx context.Context, rec *record, memo *upgradeMemo, progress func(string)) (rem *remote, err error) {
	tl := newTimeline()
	defer func() {
		if err != nil {
			s.logger().Info("remote connect failed", "machine", rec.name, "after", tl.total(), "phases", tl.String(), "err", err)
		} else {
			s.logger().Info("remote connected", "machine", rec.name, "total", tl.total(), "phases", tl.String())
		}
	}()
	var client *ssh.Client
	if rec.coder != nil {
		client, err = s.dialCoder(ctx, rec.coder, progress)
	} else {
		progress("connecting")
		t := rec.ssh
		client, err = s.dialer().Dial(ctx, sshx.Target{Host: t.GetHost(), User: t.GetUser(), Port: int(t.GetPort()), IdentityFile: t.GetIdentityFile()})
	}
	if err != nil {
		return nil, err
	}
	tl.mark("ssh")
	// Watch the connection from here, not only once the link is up: a
	// tunnel that dies mid-connect (sleep, network change) would otherwise
	// leave the probe, upload or proxy start waiting on it forever.
	// keepalive closes the client, which fails whatever is waiting.
	alive := make(chan struct{})
	var lost atomic.Bool
	go keepalive(client, alive, func() { lost.Store(true) })
	ok := false
	defer func() {
		if !ok {
			close(alive)
			client.Close()
			if lost.Load() {
				err = fmt.Errorf("connection lost while connecting (no answer to keepalive): %w", err)
			}
		}
	}()

	bin := s.remoteBinary()
	probeCtx, cancelProbe := context.WithTimeout(ctx, probeTimeout)
	pr, err := probeRemote(probeCtx, client, bin, s.remoteWebMarker())
	cancelProbe()
	if err != nil {
		return nil, err
	}
	tl.mark("probe")
	if err := s.ensureBinary(ctx, client, pr, bin, progress); err != nil {
		return nil, err
	}
	tl.mark("binary")

	progress("starting avend")
	c, err := startProxyConn(ctx, client, bin)
	if err != nil {
		return nil, err
	}
	tl.mark("proxy")
	// A daemon left running from an older host version: the proxy above
	// (this version's binary) found its socket and talks to it (update.go).
	c, update, err := s.settleVersion(ctx, client, bin, c, memo, progress)
	if err != nil {
		return nil, err
	}
	tl.mark("settle")
	l, sess, info := c.l, c.sess, c.info

	var once sync.Once
	stop := func() {
		once.Do(func() {
			sess.Close()
			client.Close()
		})
	}
	// The web client for remote access, and pruning old ones, after the
	// connect: the remote daemon looks for it on each request, and a
	// failure leaves the remote without it (or with the version it has),
	// not unreachable.
	go s.syncWebClient(client, l.done, pr.webSum, info.GetVersion())
	// The keepalive started after the dial now lasts as long as the link.
	go func() {
		<-l.done
		close(alive)
	}()
	// The SSH connection dying (keepalive failure, network drop) ends the
	// link, which ends the stream and fails its calls.
	go func() {
		client.Wait()
		l.close(errDisconnected)
	}()
	ok = true
	return &remote{client: client, link: l, info: info, update: update, stop: stop}, nil
}

// timeline times the phases of one connect, for the log line that says
// where a slow connect spent its time.
type timeline struct {
	start, last time.Time
	parts       []string
}

func newTimeline() *timeline {
	now := time.Now()
	return &timeline{start: now, last: now}
}

func (t *timeline) mark(phase string) {
	now := time.Now()
	t.parts = append(t.parts, phase+"="+now.Sub(t.last).Round(time.Millisecond).String())
	t.last = now
}

func (t *timeline) total() time.Duration { return time.Since(t.start).Round(time.Millisecond) }

func (t *timeline) String() string { return strings.Join(t.parts, " ") }

// startProxy runs `<bin> proxy` on the remote (which starts the remote's
// avend unless one runs) and speaks the protocol over it.
func startProxy(ctx context.Context, client *ssh.Client, bin string) (*link, *ssh.Session, *avenv1.GetInfoResponse, error) {
	sess, err := client.NewSession()
	if err != nil {
		return nil, nil, nil, err
	}
	stdin, _ := sess.StdinPipe()
	stdout, _ := sess.StdoutPipe()
	stderr := &sshx.TailBuffer{Max: 4096}
	sess.Stderr = stderr
	if err := sess.Start(shell(fmt.Sprintf(`exec "%s" proxy`, bin))); err != nil {
		sess.Close()
		return nil, nil, nil, err
	}
	conn := &sshx.PipeConn{R: stdout, W: stdin, OnClose: func() { sess.Close() }}
	l, err := dialLink(ctx, conn)
	if err != nil {
		sess.Close()
		return nil, nil, nil, fmt.Errorf("start avend on remote: %w%s", err, stderr.Suffix())
	}
	infoCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	resp, err := l.call(infoCtx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if err == nil && resp.GetGetInfo() == nil {
		err = fmt.Errorf("unexpected get_info reply: %v", resp.GetError().GetMessage())
	}
	if err != nil {
		l.close(err)
		sess.Close()
		return nil, nil, nil, fmt.Errorf("remote avend: %w%s", err, stderr.Suffix())
	}
	return l, sess, resp.GetGetInfo(), nil
}

func startProxyConn(ctx context.Context, client *ssh.Client, bin string) (conn, error) {
	l, sess, info, err := startProxy(ctx, client, bin)
	return conn{l: l, sess: sess, info: info}, err
}

// stopRemotePid sends SIGTERM to the remote avend and waits up to 10 s
// for it to exit.
func stopRemotePid(ctx context.Context, c *ssh.Client, pid uint32) error {
	if pid <= 1 {
		return fmt.Errorf("bad pid %d", pid)
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	script := fmt.Sprintf(`kill -TERM %[1]d 2>/dev/null || exit 0; i=0; while kill -0 %[1]d 2>/dev/null; do i=$((i+1)); [ $i -gt 100 ] && exit 1; sleep 0.1; done`, pid)
	_, err := run(ctx, c, script, nil)
	return err
}

// stopRemote stops the remote daemon with pid (stopRemotePid unless a
// test replaces it).
func (s *Service) stopRemote(ctx context.Context, c *ssh.Client, pid uint32) error {
	if s.stopPid != nil {
		return s.stopPid(ctx, c, pid)
	}
	return stopRemotePid(ctx, c, pid)
}

func (s *Service) logger() *slog.Logger {
	if s.opts.Log == nil {
		return slog.New(slog.DiscardHandler)
	}
	return s.opts.Log
}

func (s *Service) dialer() *sshx.Dialer {
	return &sshx.Dialer{SSHDir: s.sshDir, AgentSocket: sshx.DefaultAgentSocket()}
}

// remoteBinary is the remote path of this version's avend, relative to
// $HOME so the remote shell expands it.
func (s *Service) remoteBinary() string {
	return remoteBinDir + "/avend-" + safeVersion(s.opts.Version)
}

const remoteBinDir = "$HOME/.aven/bin"

var unsafeVersionChars = regexp.MustCompile(`[^A-Za-z0-9._+-]`)

// safeVersion keeps the version usable inside a double-quoted shell word.
func safeVersion(v string) string {
	v = unsafeVersionChars.ReplaceAllString(v, "_")
	if v == "" {
		return "dev"
	}
	return v
}

// probe is what a connect needs to know about the remote, found in one
// round trip (each command over SSH costs at least one).
type probe struct {
	goos, goarch string
	// binSum is the sha256 of this version's avend there ("" when none);
	// webSum the marker of this version's web client ("" when none).
	binSum, webSum string
	// gzip: the remote can unpack a gzip upload.
	gzip bool
}

// probeRemote finds the remote's platform, what it has of this version
// (bin, and the web client marker at webMarkerPath), and whether it has
// gzip.
func probeRemote(ctx context.Context, c *ssh.Client, bin, webMarkerPath string) (probe, error) {
	script := fmt.Sprintf(`uname -sm
f="%s"; s=; if [ -f "$f" ]; then s=$( (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d" " -f1); fi; echo "${s:--}"
w=$(cat "%s" 2>/dev/null); echo "${w:--}"
if command -v gzip >/dev/null 2>&1; then echo gzip; else echo -; fi`, bin, webMarkerPath)
	out, err := run(ctx, c, script, nil)
	if err != nil {
		return probe{}, fmt.Errorf("probe remote: %w", err)
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	if len(lines) != 4 {
		return probe{}, fmt.Errorf("probe remote: unexpected reply %q", string(out))
	}
	p := probe{gzip: strings.TrimSpace(lines[3]) == "gzip"}
	if p.goos, p.goarch, err = parsePlatform(lines[0]); err != nil {
		return probe{}, err
	}
	dash := func(v string) string {
		if v = strings.TrimSpace(v); v == "-" {
			return ""
		}
		return v
	}
	p.binSum, p.webSum = dash(lines[1]), dash(lines[2])
	return p, nil
}

// parsePlatform maps `uname -sm` to GOOS/GOARCH.
func parsePlatform(uname string) (string, string, error) {
	f := strings.Fields(uname)
	if len(f) != 2 {
		return "", "", permanentError{fmt.Errorf("unsupported platform %q", strings.TrimSpace(uname))}
	}
	osMap := map[string]string{"Linux": "linux", "Darwin": "darwin"}
	archMap := map[string]string{"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
	goos, goarch := osMap[f[0]], archMap[f[1]]
	if goos == "" || goarch == "" {
		return "", "", permanentError{fmt.Errorf("unsupported platform %s %s (Aven remotes run Linux or macOS on x86_64 or arm64)", f[0], f[1])}
	}
	return goos, goarch, nil
}

// localBuild is this host's avend for one platform, read once: its bytes
// and sha256.
type localBuild struct {
	size    int64
	modTime time.Time
	data    []byte
	sum     string
}

// build returns the local avend for goos/goarch, cached while the file
// is unchanged.
func (s *Service) build(goos, goarch string) (*localBuild, error) {
	path := filepath.Join(s.opts.BinaryDir, goos+"-"+goarch, "avend")
	missing := func(err error) error {
		return permanentError{fmt.Errorf("no avend build for %s-%s: %w", goos, goarch, err)}
	}
	fi, err := os.Stat(path)
	if err != nil {
		return nil, missing(err)
	}
	s.buildsMu.Lock()
	defer s.buildsMu.Unlock()
	if b := s.builds[path]; b != nil && b.size == fi.Size() && b.modTime.Equal(fi.ModTime()) {
		return b, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, missing(err)
	}
	sum := sha256.Sum256(data)
	b := &localBuild{size: fi.Size(), modTime: fi.ModTime(), data: data, sum: hex.EncodeToString(sum[:])}
	if s.builds == nil {
		s.builds = map[string]*localBuild{}
	}
	s.builds[path] = b
	return b, nil
}

// gzipped streams the build gzip-compressed (a Go binary shrinks to about
// 40%), compressing while the upload sends: it compresses much faster
// than any link carries it.
func (b *localBuild) gzipped() io.Reader {
	pr, pw := io.Pipe()
	go func() {
		zw, _ := gzip.NewWriterLevel(pw, gzip.DefaultCompression)
		_, err := zw.Write(b.data)
		if err == nil {
			err = zw.Close()
		}
		pw.CloseWithError(err)
	}()
	return pr
}

// ensureBinary uploads the local build for the remote's platform to bin
// unless the remote already has a file with the same sha256 (pr.binSum).
// The upload is gzip-compressed when the remote has gzip.
func (s *Service) ensureBinary(ctx context.Context, c *ssh.Client, pr probe, bin string, progress func(string)) error {
	b, err := s.build(pr.goos, pr.goarch)
	if err != nil {
		return err
	}
	if pr.binSum == b.sum {
		return nil
	}

	progress("uploading avend")
	// Write to a temp name and rename, so a half-written file is never
	// run and a running avend keeps its own inode.
	var data io.Reader = bytes.NewReader(b.data)
	unpack := "cat"
	if pr.gzip {
		data, unpack = b.gzipped(), "gzip -dc"
	}
	upload := fmt.Sprintf(`set -e; mkdir -p "%[1]s"; t="%[1]s/.upload.$$"; %[3]s > "$t"; chmod 755 "$t"; mv -f "$t" "%[2]s"`, remoteBinDir, bin, unpack)
	if _, err := run(ctx, c, upload, data); err != nil {
		return fmt.Errorf("upload avend: %w", err)
	}
	check := fmt.Sprintf(`f="%s"; (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d" " -f1`, bin)
	got, err := run(ctx, c, check, nil)
	if err != nil {
		return fmt.Errorf("verify avend upload: %w", err)
	}
	if strings.TrimSpace(string(got)) != b.sum {
		return fmt.Errorf("verify avend upload: checksum mismatch")
	}
	return nil
}

// run executes script with /bin/sh on the remote (the login shell may
// not be POSIX) and returns stdout. Stderr is folded into the error.
func run(ctx context.Context, c *ssh.Client, script string, stdin io.Reader) ([]byte, error) {
	sess, err := c.NewSession()
	if err != nil {
		return nil, err
	}
	defer sess.Close()
	var stdout bytes.Buffer
	stderr := &sshx.TailBuffer{Max: 2048}
	sess.Stdin, sess.Stdout, sess.Stderr = stdin, &stdout, stderr
	stop := context.AfterFunc(ctx, func() { sess.Close() })
	defer stop()
	if err := sess.Run(shell(script)); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("%w%s", err, stderr.Suffix())
	}
	return stdout.Bytes(), nil
}

// shell wraps script for `sh -c`. Scripts here never contain single quotes.
func shell(script string) string {
	return "sh -c '" + script + "'"
}

// keepalive closes c when the server stops answering keepalive requests,
// calling dead (if set) first so whoever fails next can tell why.
func keepalive(c *ssh.Client, done <-chan struct{}, dead func()) {
	t := time.NewTicker(keepaliveInterval)
	defer t.Stop()
	for {
		select {
		case <-done:
			return
		case <-t.C:
		}
		reply := make(chan error, 1)
		go func() {
			_, _, err := c.SendRequest("keepalive@openssh.com", true, nil)
			reply <- err
		}()
		select {
		case err := <-reply:
			if err != nil {
				select {
				case <-done: // closed on purpose, not a dead link
				default:
					die(c, dead)
				}
				return
			}
		case <-time.After(keepaliveInterval):
			die(c, dead)
			return
		case <-done:
			return
		}
	}
}

func die(c *ssh.Client, dead func()) {
	if dead != nil {
		dead()
	}
	c.Close()
}
