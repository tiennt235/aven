package sshx

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func writeConfig(t *testing.T, cfg string) (string, *Config) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), ".ssh")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	return dir, c
}

func TestResolve(t *testing.T) {
	dir, c := writeConfig(t, `Host box
  HostName box.internal
  User alice
  Port 2022
  IdentityFile ~/.ssh/box_key
  ProxyJump bastion,ops@jump2:2200

Host bastion
  HostName 192.0.2.1
`)
	home := filepath.Dir(dir)

	r, err := c.Resolve(Target{Host: "box"})
	if err != nil {
		t.Fatal(err)
	}
	want := &Resolved{Alias: "box", HostName: "box.internal", User: "alice", Port: 2022,
		IdentityFiles: []string{filepath.Join(home, ".ssh", "box_key")}, ProxyJump: []string{"bastion", "ops@jump2:2200"}}
	if !reflect.DeepEqual(r, want) {
		t.Fatalf("Resolve = %+v, want %+v", r, want)
	}
	if r.Addr() != "box.internal:2022" {
		t.Fatalf("Addr = %s", r.Addr())
	}

	// Request fields override the config.
	key := filepath.Join(home, "elsewhere", "k") // absolute on every OS
	r, _ = c.Resolve(Target{Host: "bob@box", Port: 22, IdentityFile: key})
	if r.User != "bob" || r.Port != 22 || !reflect.DeepEqual(r.IdentityFiles, []string{key}) {
		t.Fatalf("overrides = %+v", r)
	}
	r, _ = c.Resolve(Target{Host: "bob@box", User: "carol"})
	if r.User != "carol" {
		t.Fatalf("user field should win over user@: %+v", r)
	}

	// Unknown hosts get OpenSSH defaults.
	r, _ = c.Resolve(Target{Host: "plain"})
	if r.HostName != "plain" || r.Port != 22 || len(r.IdentityFiles) != 3 || r.ProxyJump != nil {
		t.Fatalf("defaults = %+v", r)
	}

	if h := parseHop("ops@jump2:2200"); h != (Target{Host: "jump2", User: "ops", Port: 2200}) {
		t.Fatalf("parseHop = %+v", h)
	}
}

func TestMissingConfigIsEmpty(t *testing.T) {
	c, err := LoadConfig(filepath.Join(t.TempDir(), "nope"))
	if err != nil || c.Hosts() != nil {
		t.Fatalf("missing config: %v %v", c.Hosts(), err)
	}
}

func TestSignersSkipPassphraseKeys(t *testing.T) {
	dir := t.TempDir()
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	enc, err := ssh.MarshalPrivateKeyWithPassphrase(priv, "", []byte("secret"))
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := ssh.MarshalPrivateKey(priv, "")
	os.WriteFile(filepath.Join(dir, "locked"), pem.EncodeToMemory(enc), 0o600)
	os.WriteFile(filepath.Join(dir, "open"), pem.EncodeToMemory(plain), 0o600)

	d := &Dialer{SSHDir: dir}
	signers, notes := d.signers([]string{filepath.Join(dir, "missing"), filepath.Join(dir, "locked"), filepath.Join(dir, "open")})
	if len(signers) != 1 {
		t.Fatalf("signers = %d", len(signers))
	}
	if len(notes) != 1 || !strings.Contains(notes[0], "passphrase-protected") {
		t.Fatalf("notes = %v", notes)
	}
	e := &AuthError{Host: "h", User: "u", Notes: notes}
	if !strings.Contains(e.Error(), "ssh-add") {
		t.Fatalf("auth error = %v", e)
	}
}

func TestKnownAlgorithms(t *testing.T) {
	dir := t.TempDir()
	pub, _, _ := ed25519.GenerateKey(rand.Reader)
	pk, _ := ssh.NewPublicKey(pub)
	line := "[127.0.0.1]:2222 " + string(ssh.MarshalAuthorizedKey(pk))
	os.WriteFile(filepath.Join(dir, "known_hosts"), []byte(line), 0o600)
	d := &Dialer{SSHDir: dir}
	cb, err := d.hostKeyCallback()
	if err != nil {
		t.Fatal(err)
	}
	if got := knownAlgorithms(cb, "127.0.0.1:2222"); !reflect.DeepEqual(got, []string{ssh.KeyAlgoED25519}) {
		t.Fatalf("known algorithms = %v", got)
	}
	if got := knownAlgorithms(cb, "127.0.0.1:22"); got != nil {
		t.Fatalf("unknown host algorithms = %v", got)
	}
}

func TestDialAgentMissing(t *testing.T) {
	// A socket or pipe that does not exist fails fast, and signers()
	// reports it instead of failing the dial.
	missing := filepath.Join(t.TempDir(), "no-agent.sock")
	if runtime.GOOS == "windows" {
		missing = `\\.\pipe\aven-no-such-agent`
	}
	if _, err := dialAgent(missing, time.Second); err == nil {
		t.Fatal("dialled a missing agent")
	}
	d := &Dialer{SSHDir: t.TempDir(), AgentSocket: missing}
	if _, notes := d.signers(nil); len(notes) != 1 || notes[0] != "ssh-agent not reachable" {
		t.Fatalf("notes = %v", notes)
	}
	if runtime.GOOS == "windows" && os.Getenv("SSH_AUTH_SOCK") == "" && DefaultAgentSocket() != `\\.\pipe\openssh-ssh-agent` {
		t.Fatalf("default agent = %q", DefaultAgentSocket())
	}
}
