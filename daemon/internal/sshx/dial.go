package sshx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

// Dialer opens SSH connections for one local user.
type Dialer struct {
	// SSHDir is the user's ~/.ssh (config, known_hosts, default keys).
	SSHDir string
	// AgentSocket is the ssh-agent socket (a unix path, or on Windows a
	// named pipe); empty skips the agent. See DefaultAgentSocket.
	AgentSocket string
	// Timeout bounds each TCP connect and handshake. Default 15s.
	Timeout time.Duration
}

// HostKeyError means the host key could not be verified against
// known_hosts. Retrying will not help until the user acts.
type HostKeyError struct {
	Host    string
	Changed bool
}

func (e *HostKeyError) Error() string {
	if e.Changed {
		return fmt.Sprintf("the host key of %s does not match ~/.ssh/known_hosts (it changed, or someone is intercepting the connection); check it and fix known_hosts with `ssh %s`", e.Host, e.Host)
	}
	return fmt.Sprintf("%s is not in ~/.ssh/known_hosts; connect once with `ssh %s` in a terminal to verify and save its host key, then retry", e.Host, e.Host)
}

// Dial resolves t through ~/.ssh/config and connects, through any
// ProxyJump hosts. It fails with *HostKeyError or *AuthError when the
// user must act before a retry can succeed.
func (d *Dialer) Dial(ctx context.Context, t Target) (*ssh.Client, error) {
	cfg, err := LoadConfig(d.SSHDir)
	if err != nil {
		return nil, err
	}
	r, err := cfg.Resolve(t)
	if err != nil {
		return nil, err
	}
	hostKeys, err := d.hostKeyCallback()
	if err != nil {
		return nil, err
	}

	var via *ssh.Client
	closeVia := func() {
		if via != nil {
			via.Close()
		}
	}
	for _, hop := range r.ProxyJump {
		hr, err := cfg.Resolve(parseHop(hop))
		if err != nil {
			closeVia()
			return nil, fmt.Errorf("ProxyJump %s: %w", hop, err)
		}
		c, err := d.dialOne(ctx, via, hr, hostKeys)
		if err != nil {
			closeVia()
			return nil, fmt.Errorf("ProxyJump %s: %w", hop, err)
		}
		via = c
	}
	c, err := d.dialOne(ctx, via, r, hostKeys)
	if err != nil {
		closeVia()
		return nil, err
	}
	if via != nil {
		// Close the jump chain with the final client.
		go func(jump *ssh.Client) {
			c.Wait()
			jump.Close()
		}(via)
	}
	return c, nil
}

// parseHop splits a ProxyJump entry "[user@]host[:port]".
func parseHop(hop string) Target {
	t := Target{Host: hop}
	if at := strings.LastIndex(hop, "@"); at >= 0 {
		t.User, t.Host = hop[:at], hop[at+1:]
	}
	if h, p, err := net.SplitHostPort(t.Host); err == nil {
		if n, err := strconv.Atoi(p); err == nil {
			t.Host, t.Port = h, n
		}
	}
	return t
}

func (d *Dialer) timeout() time.Duration {
	if d.Timeout > 0 {
		return d.Timeout
	}
	return 15 * time.Second
}

func (d *Dialer) dialOne(ctx context.Context, via *ssh.Client, r *Resolved, hostKeys ssh.HostKeyCallback) (*ssh.Client, error) {
	signers, notes := d.signers(r.IdentityFiles)
	if len(signers) == 0 {
		return nil, authError(r, notes)
	}
	cc := &ssh.ClientConfig{
		User:              r.User,
		Auth:              []ssh.AuthMethod{ssh.PublicKeys(signers...)},
		HostKeyCallback:   hostKeyCheck(r.Alias, hostKeys),
		HostKeyAlgorithms: knownAlgorithms(hostKeys, r.Addr()),
		Timeout:           d.timeout(),
	}

	ctx, cancel := context.WithTimeout(ctx, d.timeout())
	defer cancel()
	var conn net.Conn
	var err error
	if via != nil {
		conn, err = via.DialContext(ctx, "tcp", r.Addr())
	} else {
		conn, err = (&net.Dialer{}).DialContext(ctx, "tcp", r.Addr())
	}
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", r.Addr(), err)
	}
	// Handshake honours ctx by closing the connection.
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	sc, chans, reqs, err := ssh.NewClientConn(conn, r.Addr(), cc)
	if err != nil {
		conn.Close()
		var hk *HostKeyError
		if errors.As(err, &hk) {
			return nil, hk
		}
		if strings.Contains(err.Error(), "unable to authenticate") {
			return nil, authError(r, notes)
		}
		if ctx.Err() != nil {
			return nil, fmt.Errorf("ssh %s: timed out", r.Alias)
		}
		return nil, fmt.Errorf("ssh %s: %w", r.Alias, err)
	}
	return ssh.NewClient(sc, chans, reqs), nil
}

// AuthError means no key was accepted. Notes says which keys were
// skipped and why.
type AuthError struct {
	Host, User string
	Notes      []string
}

func (e *AuthError) Error() string {
	msg := fmt.Sprintf("ssh %s: authentication as %s failed", e.Host, e.User)
	if len(e.Notes) > 0 {
		msg += " (" + strings.Join(e.Notes, "; ") + ")"
	}
	return msg
}

func authError(r *Resolved, notes []string) error {
	return &AuthError{Host: r.Alias, User: r.User, Notes: notes}
}

// signers returns ssh-agent keys first, then identity files. Files that
// are missing are skipped quietly; unreadable or passphrase-protected
// ones are skipped with a note.
func (d *Dialer) signers(files []string) ([]ssh.Signer, []string) {
	var out []ssh.Signer
	var notes []string
	if d.AgentSocket != "" {
		if c, err := dialAgent(d.AgentSocket, 2*time.Second); err == nil {
			// The agent connection stays open for the life of the daemon's
			// signers; one per dial is fine.
			if ss, err := agent.NewClient(c).Signers(); err == nil {
				out = append(out, ss...)
			} else {
				notes = append(notes, "ssh-agent: "+err.Error())
			}
		} else {
			notes = append(notes, "ssh-agent not reachable")
		}
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			notes = append(notes, fmt.Sprintf("%s: %v", f, err))
			continue
		}
		s, err := ssh.ParsePrivateKey(b)
		var pm *ssh.PassphraseMissingError
		switch {
		case errors.As(err, &pm):
			notes = append(notes, fmt.Sprintf("skipped %s: it is passphrase-protected; add it to ssh-agent (ssh-add %s)", f, f))
		case err != nil:
			notes = append(notes, fmt.Sprintf("skipped %s: %v", f, err))
		default:
			out = append(out, s)
		}
	}
	return out, notes
}

// hostKeyCallback checks against known_hosts and known_hosts2 in SSHDir.
// With neither present, every host is unknown.
func (d *Dialer) hostKeyCallback() (ssh.HostKeyCallback, error) {
	var files []string
	for _, n := range []string{"known_hosts", "known_hosts2"} {
		p := filepath.Join(d.SSHDir, n)
		if _, err := os.Stat(p); err == nil {
			files = append(files, p)
		}
	}
	if len(files) == 0 {
		return func(string, net.Addr, ssh.PublicKey) error {
			return &knownhosts.KeyError{}
		}, nil
	}
	return knownhosts.New(files...)
}

// hostKeyCheck turns knownhosts errors into HostKeyError.
func hostKeyCheck(alias string, cb ssh.HostKeyCallback) ssh.HostKeyCallback {
	return func(host string, remote net.Addr, key ssh.PublicKey) error {
		err := cb(host, remote, key)
		var ke *knownhosts.KeyError
		if errors.As(err, &ke) {
			return &HostKeyError{Host: alias, Changed: len(ke.Want) > 0}
		}
		return err
	}
}

// knownAlgorithms asks known_hosts which key types it holds for addr, so
// the server is asked for a key we can verify rather than its favourite.
// Nil (any algorithm) when the host is not known.
func knownAlgorithms(cb ssh.HostKeyCallback, addr string) []string {
	err := cb(addr, &net.TCPAddr{IP: net.IPv4zero}, probeKey{})
	var ke *knownhosts.KeyError
	if !errors.As(err, &ke) || len(ke.Want) == 0 {
		return nil
	}
	var algos []string
	seen := map[string]bool{}
	add := func(a string) {
		if !seen[a] {
			seen[a] = true
			algos = append(algos, a)
		}
	}
	for _, k := range ke.Want {
		t := k.Key.Type()
		if t == ssh.KeyAlgoRSA {
			add(ssh.KeyAlgoRSASHA512)
			add(ssh.KeyAlgoRSASHA256)
		}
		add(t)
	}
	return algos
}

// probeKey matches no known_hosts entry, so the callback reports what it
// wanted instead.
type probeKey struct{}

func (probeKey) Type() string                            { return "aven-probe" }
func (probeKey) Marshal() []byte                         { return []byte("aven-probe") }
func (probeKey) Verify(_ []byte, _ *ssh.Signature) error { return errors.New("probe") }
