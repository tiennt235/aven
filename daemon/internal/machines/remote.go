package machines

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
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
}

func (r *remote) close() {
	r.link.close(errDisconnected)
	r.stop()
}

// stopDaemon sends SIGTERM to the remote avend.
func (r *remote) stopDaemon(ctx context.Context) error {
	_, err := run(ctx, r.client, fmt.Sprintf("kill -TERM %d", r.info.GetPid()), nil)
	return err
}

// dialRemote connects over SSH, makes sure this version of avend is on
// the machine, starts `avend proxy` there and speaks the protocol over it.
func (s *Service) dialRemote(ctx context.Context, t *avenv1.SshTarget, progress func(string)) (*remote, error) {
	progress("connecting")
	d := &sshx.Dialer{SSHDir: s.sshDir, AgentSocket: os.Getenv("SSH_AUTH_SOCK")}
	client, err := d.Dial(ctx, sshx.Target{Host: t.GetHost(), User: t.GetUser(), Port: int(t.GetPort()), IdentityFile: t.GetIdentityFile()})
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

	progress("starting avend")
	sess, err := client.NewSession()
	if err != nil {
		return nil, err
	}
	stdin, _ := sess.StdinPipe()
	stdout, _ := sess.StdoutPipe()
	stderr := &tailBuffer{max: 4096}
	sess.Stderr = stderr
	if err := sess.Start(shell(fmt.Sprintf(`exec "%s" proxy`, bin))); err != nil {
		sess.Close()
		return nil, err
	}
	conn := &streamConn{r: stdout, w: stdin, close: func() { stdin.Close(); sess.Close() }}
	l, err := dialLink(ctx, conn)
	if err != nil {
		sess.Close()
		return nil, fmt.Errorf("start avend on remote: %w%s", err, stderr.suffix())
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
		return nil, fmt.Errorf("remote avend: %w%s", err, stderr.suffix())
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
	return &remote{client: client, link: l, info: resp.GetGetInfo(), stop: stop}, nil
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
	stderr := &tailBuffer{max: 2048}
	sess.Stdin, sess.Stdout, sess.Stderr = stdin, &stdout, stderr
	stop := context.AfterFunc(ctx, func() { sess.Close() })
	defer stop()
	if err := sess.Run(shell(script)); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("%w%s", err, stderr.suffix())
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

// streamConn is a net.Conn over an SSH exec channel's stdin/stdout.
// Deadlines are not supported; callers use contexts.
type streamConn struct {
	r     io.Reader
	w     io.WriteCloser
	close func()
	once  sync.Once
}

func (c *streamConn) Read(b []byte) (int, error)  { return c.r.Read(b) }
func (c *streamConn) Write(b []byte) (int, error) { return c.w.Write(b) }
func (c *streamConn) Close() error {
	c.once.Do(c.close)
	return nil
}
func (c *streamConn) LocalAddr() net.Addr              { return stubAddr{} }
func (c *streamConn) RemoteAddr() net.Addr             { return stubAddr{} }
func (c *streamConn) SetDeadline(time.Time) error      { return nil }
func (c *streamConn) SetReadDeadline(time.Time) error  { return nil }
func (c *streamConn) SetWriteDeadline(time.Time) error { return nil }

type stubAddr struct{}

func (stubAddr) Network() string { return "ssh" }
func (stubAddr) String() string  { return "avend-proxy" }

// tailBuffer keeps the last max bytes written, for error messages.
type tailBuffer struct {
	mu  sync.Mutex
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = t.b[len(t.b)-t.max:]
	}
	return len(p), nil
}

// suffix is ": <stderr>" or "".
func (t *tailBuffer) suffix() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := strings.TrimSpace(string(t.b))
	if s == "" {
		return ""
	}
	return ": " + s
}
