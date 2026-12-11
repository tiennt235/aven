package telegram

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// tokenRE is a bot token as @BotFather gives it: the bot's id, a colon
// and 35 characters (accept a few more or less).
var tokenRE = regexp.MustCompile(`^[0-9]{5,15}:[A-Za-z0-9_-]{30,64}$`)

// TokenStore keeps the bot token outside the database.
type TokenStore interface {
	// Load returns "" when no token is stored.
	Load() (string, error)
	Save(token string) error
	Delete() error
	// Kind is "keychain" or "file".
	Kind() string
}

// fileStore keeps the token in a 0600 file.
type fileStore struct{ path string }

func (f fileStore) Kind() string { return "file" }

func (f fileStore) Load() (string, error) {
	b, err := os.ReadFile(f.path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	return strings.TrimSpace(string(b)), err
}

func (f fileStore) Save(token string) error {
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil {
		return err
	}
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, []byte(token+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, f.path)
}

func (f fileStore) Delete() error {
	err := os.Remove(f.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// keychainStore keeps the token in the macOS login keychain through
// `security`. The token goes in on stdin (`security -i`), never in argv,
// where other processes could read it.
type keychainStore struct {
	service, account string
}

func (k keychainStore) Kind() string { return "keychain" }

func (k keychainStore) run(stdin string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "security", args...)
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	if err != nil {
		return nil, fmt.Errorf("security %s: %w: %s", args[0], err, strings.TrimSpace(errb.String()))
	}
	return out.Bytes(), nil
}

func (k keychainStore) Load() (string, error) {
	out, err := k.run("", "find-generic-password", "-s", k.service, "-a", k.account, "-w")
	var ee *exec.ExitError
	if errors.As(err, &ee) && ee.ExitCode() == 44 { // not found
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func (k keychainStore) Save(token string) error {
	if !tokenRE.MatchString(token) {
		return errors.New("not a bot token")
	}
	// Quoted: the service and account are ours; the token is checked above.
	line := fmt.Sprintf("add-generic-password -U -s %q -a %q -w %s\n", k.service, k.account, token)
	_, err := k.run(line, "-i")
	return err
}

func (k keychainStore) Delete() error {
	_, err := k.run("", "delete-generic-password", "-s", k.service, "-a", k.account)
	var ee *exec.ExitError
	if errors.As(err, &ee) && ee.ExitCode() == 44 {
		return nil
	}
	return err
}

// fallbackStore saves to the keychain and falls back to the file when that
// fails (an SSH session without the login keychain unlocked, say); loading
// tries both.
type fallbackStore struct {
	primary  TokenStore
	file     fileStore
	lastKind string
}

func (s *fallbackStore) Kind() string {
	if s.lastKind != "" {
		return s.lastKind
	}
	return s.primary.Kind()
}

func (s *fallbackStore) Load() (string, error) {
	if t, err := s.primary.Load(); err == nil && t != "" {
		s.lastKind = s.primary.Kind()
		return t, nil
	}
	t, err := s.file.Load()
	if t != "" {
		s.lastKind = "file"
	}
	return t, err
}

func (s *fallbackStore) Save(token string) error {
	if err := s.primary.Save(token); err == nil {
		s.lastKind = s.primary.Kind()
		_ = s.file.Delete()
		return nil
	}
	s.lastKind = "file"
	return s.file.Save(token)
}

func (s *fallbackStore) Delete() error {
	err1 := s.primary.Delete()
	err2 := s.file.Delete()
	s.lastKind = ""
	return errors.Join(err1, err2)
}

// defaultTokenStore: the keychain on macOS when `security` is there, else
// a 0600 file under the data directory.
func defaultTokenStore(dataDir string) TokenStore {
	file := fileStore{path: filepath.Join(dataDir, "telegram", "token")}
	if runtime.GOOS == "darwin" {
		if _, err := exec.LookPath("security"); err == nil {
			return &fallbackStore{primary: keychainStore{service: "Aven Telegram bot", account: dataDir}, file: file}
		}
	}
	return file
}

// FileTokens keeps the token in a 0600 file at path (tests, and machines
// without a keychain).
func FileTokens(path string) TokenStore { return fileStore{path: path} }
