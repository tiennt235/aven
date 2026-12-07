package sshx

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// DialConn runs SSH over conn, a transport that already authenticates
// the far end, such as `coder ssh --stdio`. Its host key is therefore not
// checked against known_hosts (Coder agents use ephemeral host keys).
// Keys are tried as for Dial; if there are none, a throwaway key is
// offered, since such servers accept any key.
func (d *Dialer) DialConn(ctx context.Context, conn net.Conn, user string) (*ssh.Client, error) {
	if user == "" {
		user = currentUser()
	}
	cfg, err := LoadConfig(d.SSHDir)
	if err != nil {
		return nil, err
	}
	r, err := cfg.Resolve(Target{Host: "aven-stdio-transport"})
	if err != nil {
		return nil, err
	}
	signers, _ := d.signers(r.IdentityFiles)
	if len(signers) == 0 {
		_, priv, _ := ed25519.GenerateKey(rand.Reader)
		s, err := ssh.NewSignerFromKey(priv)
		if err != nil {
			return nil, err
		}
		signers = []ssh.Signer{s}
	}
	cc := &ssh.ClientConfig{
		User:            user,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(signers...)},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(), // the transport authenticates the host
		Timeout:         d.timeout(),
	}
	ctx, cancel := context.WithTimeout(ctx, d.timeout())
	defer cancel()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	sc, chans, reqs, err := ssh.NewClientConn(conn, "stdio", cc)
	if err != nil {
		conn.Close()
		if ctx.Err() != nil {
			return nil, errors.New("ssh handshake timed out")
		}
		return nil, err
	}
	return ssh.NewClient(sc, chans, reqs), nil
}

// PipeConn is a net.Conn over a reader and a writer, such as a child
// process's stdout/stdin or an SSH channel. Deadlines are not supported;
// callers use contexts.
type PipeConn struct {
	R       io.Reader
	W       io.WriteCloser
	OnClose func()
	once    sync.Once
}

func (c *PipeConn) Read(b []byte) (int, error)  { return c.R.Read(b) }
func (c *PipeConn) Write(b []byte) (int, error) { return c.W.Write(b) }
func (c *PipeConn) Close() error {
	c.once.Do(func() {
		c.W.Close()
		if c.OnClose != nil {
			c.OnClose()
		}
	})
	return nil
}
func (c *PipeConn) LocalAddr() net.Addr              { return pipeAddr{} }
func (c *PipeConn) RemoteAddr() net.Addr             { return pipeAddr{} }
func (c *PipeConn) SetDeadline(time.Time) error      { return nil }
func (c *PipeConn) SetReadDeadline(time.Time) error  { return nil }
func (c *PipeConn) SetWriteDeadline(time.Time) error { return nil }

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "pipe" }

// TailBuffer keeps the last Max bytes written, for error messages.
type TailBuffer struct {
	Max int
	mu  sync.Mutex
	b   []byte
}

func (t *TailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.Max {
		t.b = t.b[len(t.b)-t.Max:]
	}
	return len(p), nil
}

// Suffix is ": <text>" or "" when nothing was written.
func (t *TailBuffer) Suffix() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := strings.TrimSpace(string(t.b))
	if s == "" {
		return ""
	}
	return ": " + s
}
