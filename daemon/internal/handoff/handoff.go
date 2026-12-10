// Package handoff replaces a running avend with a newer build in the same
// process (upgrade_daemon), so terminal sessions and the agents in them
// keep running: the old daemon writes its state to a file, keeps the PTY
// masters and the listening socket open across exec(2), and execs the new
// binary with `serve --resume-state <file>`. Same pid, so the shells stay
// its children and keep their controlling terminals. Linux and macOS.
//
// Compatibility: the state file has a format number (Format). `avend
// version --json` lists the formats a build reads ("handoff"); a daemon
// hands off only to a build that reads its own format, has the same or a
// newer version and the same or a newer protocol. A build that changes
// the format keeps reading the older ones it may receive.
package handoff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/version"
)

// Format is the state file format this build writes.
const Format = 1

// Reads are the formats this build can resume from.
var Reads = []int{1}

// Build is what `avend version --json` prints.
type Build struct {
	Version  string `json:"version"`
	Protocol uint32 `json:"protocol"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	// Handoff lists the state formats the build resumes from; empty for a
	// build that cannot take over a running daemon.
	Handoff []int `json:"handoff"`
}

// Self is this build.
func Self() Build {
	return Build{Version: version.Version, Protocol: version.Protocol, OS: runtime.GOOS, Arch: runtime.GOARCH, Handoff: Reads}
}

// State is what the old daemon hands over.
type State struct {
	Format      int    `json:"format"`
	FromVersion string `json:"from_version"`
	AtUnixMs    int64  `json:"at_unix_ms"`
	// ToBinary is the avend the old daemon execs.
	ToBinary string `json:"to_binary"`
	// Listener is the local socket's listening descriptor; -1 when none
	// (the new daemon listens again).
	Listener int                       `json:"listener"`
	Sessions []sessions.HandoffSession `json:"sessions"`
	Agents   *agents.HandoffState      `json:"agents,omitempty"`
	// Setups are worktree setup runs (projects), protobuf by worktree id.
	Setups map[string][]byte `json:"setups,omitempty"`
	// Lost is what the old daemon already knows it could not keep.
	Lost []string `json:"lost,omitempty"`
}

// FDs lists the descriptors st keeps open (nil st: none).
func FDs(st *State) []int {
	if st == nil {
		return nil
	}
	fds := sessions.FDs(st.Sessions)
	if st.Listener >= 0 {
		fds = append(fds, st.Listener)
	}
	return fds
}

// Write saves st as a new 0600 file in dir and returns its path.
func Write(dir string, st *State) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(dir, "handoff-*.json")
	if err != nil {
		return "", err
	}
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		os.Remove(f.Name())
		return "", err
	}
	if err := json.NewEncoder(f).Encode(st); err != nil {
		f.Close()
		os.Remove(f.Name())
		return "", err
	}
	if err := f.Close(); err != nil {
		os.Remove(f.Name())
		return "", err
	}
	return f.Name(), nil
}

// Read loads a state file and removes it: it holds terminal scrollback
// and is good for one resume only.
func Read(path string) (*State, error) {
	b, err := os.ReadFile(path)
	os.Remove(path)
	if err != nil {
		return nil, err
	}
	st := &State{Listener: -1}
	if err := json.Unmarshal(b, st); err != nil {
		return nil, fmt.Errorf("hand-off state %s: %w", path, err)
	}
	if !slices.Contains(Reads, st.Format) {
		return nil, fmt.Errorf("hand-off state %s: format %d, this build reads %v", path, st.Format, Reads)
	}
	return st, nil
}

// checkTimeout bounds `<binary> version --json`.
const checkTimeout = 10 * time.Second

// Check returns the build of the avend binary at path if this daemon (cur)
// can hand off to it: an absolute path to a regular, executable file owned
// by this process's user, for this OS and architecture, with the same or
// a newer version and protocol, reading cur's state format.
func Check(ctx context.Context, path string, cur Build) (Build, error) {
	if !filepath.IsAbs(path) {
		return Build{}, fmt.Errorf("%q is not an absolute path", path)
	}
	fi, err := os.Stat(path)
	if err != nil {
		return Build{}, err
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return Build{}, fmt.Errorf("%s is not an executable file", path)
	}
	if err := checkOwner(fi); err != nil {
		return Build{}, fmt.Errorf("%s: %w", path, err)
	}
	ctx, cancel := context.WithTimeout(ctx, checkTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "version", "--json").Output()
	if err != nil {
		return Build{}, fmt.Errorf("%s version --json: %w", path, err)
	}
	var nb Build
	if err := json.Unmarshal(out, &nb); err != nil || nb.Version == "" {
		return Build{}, fmt.Errorf("%s does not report its build (too old for a hand-off?)", path)
	}
	switch {
	case nb.OS != runtime.GOOS || nb.Arch != runtime.GOARCH:
		return nb, fmt.Errorf("%s is built for %s/%s", path, nb.OS, nb.Arch)
	case !slices.Contains(nb.Handoff, Format):
		return nb, fmt.Errorf("avend %s cannot take over from this daemon (hand-off format %d)", nb.Version, Format)
	case nb.Protocol < cur.Protocol:
		return nb, fmt.Errorf("avend %s speaks an older protocol (%d) than this daemon (%d)", nb.Version, nb.Protocol, cur.Protocol)
	case CompareVersions(nb.Version, cur.Version) < 0:
		return nb, fmt.Errorf("avend %s is older than the running %s", nb.Version, cur.Version)
	}
	return nb, nil
}

// CompareVersions orders release versions ("v1.2.3", "1.2.3-beta.1"): -1,
// 0 or 1. A version that is not one (a "dev" build) compares equal to
// anything, so development builds can hand off either way.
func CompareVersions(a, b string) int {
	pa, oka := parseVersion(a)
	pb, okb := parseVersion(b)
	if !oka || !okb {
		return 0
	}
	for i := 0; i < 3; i++ {
		if pa.n[i] != pb.n[i] {
			if pa.n[i] < pb.n[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case pa.pre == pb.pre:
		return 0
	case pa.pre == "": // a release is newer than its pre-releases
		return 1
	case pb.pre == "":
		return -1
	case pa.pre < pb.pre:
		return -1
	}
	return 1
}

type semver struct {
	n   [3]int
	pre string
}

func parseVersion(v string) (semver, bool) {
	v = strings.TrimPrefix(v, "v")
	v, _, _ = strings.Cut(v, "+")
	core, pre, _ := strings.Cut(v, "-")
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return semver{}, false
	}
	var s semver
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return semver{}, false
		}
		s.n[i] = n
	}
	s.pre = pre
	return s, true
}

// ErrUnsupported: no hand-off on this OS (Windows).
var ErrUnsupported = errors.New("upgrading the background service in place is not supported on this system")
