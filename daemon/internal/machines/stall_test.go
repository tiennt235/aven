//go:build !windows

package machines

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A tunnel that goes silent after the SSH handshake (the Mac slept, the
// network changed, `coder ssh` stuck) must fail the connect within a
// keepalive or two, not leave it on "Connecting..." for hours.
func TestConnectFailsWhenTunnelGoesSilent(t *testing.T) {
	old := keepaliveInterval
	keepaliveInterval = 100 * time.Millisecond
	t.Cleanup(func() { keepaliveInterval = old })

	addr, hostKey := silentSSHServer(t)
	sshDir := t.TempDir()
	host, port, _ := net.SplitHostPort(addr)
	_, userKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(userKey, "")
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(sshDir, "id_test")
	writeFile(t, keyPath, pem.EncodeToMemory(block), 0o600)
	writeFile(t, filepath.Join(sshDir, "config"), []byte(fmt.Sprintf("Host stallbox\n  HostName %s\n  Port %s\n  User me\n  IdentityFile %s\n", host, port, keyPath)), 0o600)
	writeFile(t, filepath.Join(sshDir, "known_hosts"), []byte(fmt.Sprintf("[%s]:%s %s", host, port, ssh.MarshalAuthorizedKey(hostKey))), 0o600)

	svc := &Service{opts: Options{Version: "1.2.3", BinaryDir: t.TempDir()}, sshDir: sshDir}
	rec := &record{id: "m1", name: "stallbox", kind: avenv1.MachineKind_MACHINE_KIND_SSH, ssh: &avenv1.SshTarget{Host: "stallbox"}}

	type result struct{ err error }
	done := make(chan result, 1)
	start := time.Now()
	go func() {
		_, err := svc.dialRemote(context.Background(), rec, nil, func(string) {})
		done <- result{err}
	}()
	select {
	case r := <-done:
		if r.err == nil {
			t.Fatal("connect over a silent tunnel succeeded")
		}
		if !strings.Contains(r.err.Error(), "connection lost while connecting") {
			t.Fatalf("err = %v, want it to say the connection was lost", r.err)
		}
		t.Logf("failed after %s: %v", time.Since(start).Round(time.Millisecond), r.err)
	case <-time.After(10 * time.Second):
		t.Fatal("connect still waiting 10s after the tunnel went silent")
	}
}

// silentSSHServer accepts SSH connections, finishes the handshake, then
// answers nothing: no exec reply, no keepalive reply.
func silentSSHServer(t *testing.T) (string, ssh.PublicKey) {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{PublicKeyCallback: func(ssh.ConnMetadata, ssh.PublicKey) (*ssh.Permissions, error) { return nil, nil }}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { c.Close() })
			go func() {
				_, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				go func() {
					for range reqs { // keepalives: never answered
					}
				}()
				for nc := range chans {
					ch, creqs, err := nc.Accept()
					if err != nil {
						continue
					}
					t.Cleanup(func() { ch.Close() })
					go func() {
						for range creqs { // exec: never answered
						}
					}()
				}
			}()
		}
	}()
	return ln.Addr().String(), signer.PublicKey()
}
