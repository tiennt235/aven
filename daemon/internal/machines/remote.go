package machines

import (
	"bytes"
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
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sshx"
)

const keepaliveInterval = 15 * time.Second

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
func (s *Service) dialRemote(ctx context.Context, rec *record, progress func(string)) (*remote, error) {
	var client *ssh.Client
	var err error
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
	ok := false
	defer func() {
		if !ok {
			client.Close()
		}
	}()

	goos, goarch, err := detectPlatform(ctx, client)
	if err != nil {
		return nil, err
	}
	bin := s.remoteBinary()
	if err := s.ensureBinary(ctx, client, goos, goarch, bin, progress); err != nil {
		return nil, err
	}
	// The web client for remote access: a failure leaves the remote
	// without it (or with the version it has), not unreachable.
	if err := s.ensureWebClient(ctx, client, progress); err != nil {
		s.logger().Warn("remote web client not updated", "err", err)
	}

	progress("starting avend")
	l, sess, info, err := startProxy(ctx, client, bin)
	if err != nil {
		return nil, err
	}
	// A daemon left running from an older host version: the proxy above
	// (this version's binary) found its socket and talks to it. Replace it
	// while nothing runs there; with sessions running, keep it (the
	// machine's daemon_version shows the old one; Disconnect with "stop
	// the remote daemon", then Connect, upgrades it).
	if info.GetVersion() != s.opts.Version {
		if n, err := runningSessions(ctx, l); err == nil && n == 0 {
			progress("upgrading avend")
			l.close(errDisconnected)
			sess.Close()
			if err := stopRemotePid(ctx, client, info.GetPid()); err != nil {
				return nil, fmt.Errorf("stop avend %s on remote: %w", info.GetVersion(), err)
			}
			progress("starting avend")
			if l, sess, info, err = startProxy(ctx, client, bin); err != nil {
				return nil, err
			}
		}
	}

	if s.opts.WebDir != "" {
		if err := pruneWebClients(ctx, client, s.opts.Version, info.GetVersion()); err != nil {
			s.logger().Warn("prune remote web clients", "err", err)
		}
	}

	var once sync.Once
	stop := func() {
		once.Do(func() {
			sess.Close()
			client.Close()
		})
	}
	go keepalive(client, l.done)
	// The SSH connection dying (keepalive failure, network drop) ends the
	// link, which ends the stream and fails its calls.
	go func() {
		client.Wait()
		l.close(errDisconnected)
	}()
	ok = true
	return &remote{client: client, link: l, info: info, stop: stop}, nil
}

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

// runningSessions counts the remote daemon's sessions that still run.
func runningSessions(ctx context.Context, l *link) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	resp, err := l.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}})
	if err != nil {
		return 0, err
	}
	if resp.GetSessionList() == nil {
		return 0, fmt.Errorf("unexpected list_sessions reply: %v", resp.GetError().GetMessage())
	}
	n := 0
	for _, s := range resp.GetSessionList().GetSessions() {
		if s.GetState() == avenv1.SessionState_SESSION_STATE_RUNNING {
			n++
		}
	}
	return n, nil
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

// detectPlatform maps `uname -sm` to GOOS/GOARCH.
func detectPlatform(ctx context.Context, c *ssh.Client) (string, string, error) {
	out, err := run(ctx, c, "uname -sm", nil)
	if err != nil {
		return "", "", fmt.Errorf("detect remote platform: %w", err)
	}
	f := strings.Fields(string(out))
	if len(f) != 2 {
		return "", "", permanentError{fmt.Errorf("unsupported platform %q", strings.TrimSpace(string(out)))}
	}
	osMap := map[string]string{"Linux": "linux", "Darwin": "darwin"}
	archMap := map[string]string{"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
	goos, goarch := osMap[f[0]], archMap[f[1]]
	if goos == "" || goarch == "" {
		return "", "", permanentError{fmt.Errorf("unsupported platform %s %s (Aven remotes run Linux or macOS on x86_64 or arm64)", f[0], f[1])}
	}
	return goos, goarch, nil
}

// ensureBinary uploads the local build for goos/goarch to bin unless the
// remote already has a file with the same sha256.
func (s *Service) ensureBinary(ctx context.Context, c *ssh.Client, goos, goarch, bin string, progress func(string)) error {
	local := filepath.Join(s.opts.BinaryDir, goos+"-"+goarch, "avend")
	data, err := os.ReadFile(local)
	if err != nil {
		return permanentError{fmt.Errorf("no avend build for %s-%s: %w", goos, goarch, err)}
	}
	sum := sha256.Sum256(data)
	want := hex.EncodeToString(sum[:])

	check := fmt.Sprintf(`f="%s"; if [ -f "$f" ]; then (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f") | cut -d" " -f1; fi`, bin)
	if got, err := run(ctx, c, check, nil); err == nil && strings.TrimSpace(string(got)) == want {
		return nil
	}

	progress("uploading avend")
	// Write to a temp name and rename, so a half-written file is never
	// run and a running avend keeps its own inode.
	upload := fmt.Sprintf(`set -e; mkdir -p "%[1]s"; t="%[1]s/.upload.$$"; cat > "$t"; chmod 755 "$t"; mv -f "$t" "%[2]s"`, remoteBinDir, bin)
	if _, err := run(ctx, c, upload, bytes.NewReader(data)); err != nil {
		return fmt.Errorf("upload avend: %w", err)
	}
	got, err := run(ctx, c, check, nil)
	if err != nil {
		return fmt.Errorf("verify avend upload: %w", err)
	}
	if strings.TrimSpace(string(got)) != want {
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

// keepalive closes c when the server stops answering keepalive requests.
func keepalive(c *ssh.Client, done <-chan struct{}) {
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
				c.Close()
				return
			}
		case <-time.After(keepaliveInterval):
			c.Close()
			return
		case <-done:
			return
		}
	}
}
