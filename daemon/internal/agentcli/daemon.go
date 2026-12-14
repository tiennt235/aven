package agentcli

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/handoff"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The machine's daemon from a shell (docs/agent-cli.md, "Update a
// machine's daemon from a shell"): status, and upgrade, which installs a
// newer avend and asks the daemon to hand off to it in place
// (upgrade_daemon), as the app does for a remote. upgrade_daemon is local
// only, so a paired device cannot call it; upgrade also wants a terminal
// on stdin, so an agent's tool call cannot upgrade the daemon unnoticed.

// hostOS is this machine's OS (a variable for tests).
var hostOS = runtime.GOOS

// upgradeWait is how long upgrade waits for the new build to answer.
var upgradeWait = 15 * time.Second

func (r *runner) daemon(ctx context.Context, sub string, args []string) (int, error) {
	code, err := r.daemonCmd(ctx, sub, args)
	var de *dialError
	if errors.As(err, &de) {
		err = fmt.Errorf("%w\nNo Aven daemon runs on this machine for this user: connect to this machine from the Aven app once (that starts avend), then run this again", err)
	}
	return code, err
}

func (r *runner) daemonCmd(ctx context.Context, sub string, args []string) (int, error) {
	fs := flag.NewFlagSet("daemon "+sub, flag.ContinueOnError)
	switch sub {
	case "status":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		return 0, r.daemonStatus(ctx)
	case "upgrade":
		bin := fs.String("binary", "", "")
		rel := fs.String("release", "", "")
		yes := fs.Bool("yes", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		if len(pos) > 0 {
			return 1, &usageError{"daemon upgrade takes no arguments: --binary PATH or --release vX.Y.Z|latest"}
		}
		if (*bin == "") == (*rel == "") {
			return 1, &usageError{"daemon upgrade needs one of --binary PATH or --release vX.Y.Z|latest"}
		}
		return r.daemonUpgrade(ctx, *bin, *rel, *yes)
	}
	return 1, &usageError{fmt.Sprintf("unknown command daemon %q", sub)}
}

func (r *runner) dataDir() (string, error) {
	if r.env.DataDir != "" {
		return r.env.DataDir, nil
	}
	return paths.DataDir()
}

func (r *runner) getInfo(ctx context.Context) (*avenv1.GetInfoResponse, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if err != nil {
		return nil, err
	}
	if f.GetGetInfo() == nil {
		return nil, errors.New("unexpected get_info reply")
	}
	return f.GetGetInfo(), nil
}

// liveSessions counts running terminal sessions, and those running an agent.
func (r *runner) liveSessions(ctx context.Context) (terminals, agents int, err error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}})
	if err != nil {
		return 0, 0, err
	}
	for _, s := range f.GetSessionList().GetSessions() {
		if s.GetState() != avenv1.SessionState_SESSION_STATE_RUNNING {
			continue
		}
		terminals++
		if s.GetAgentId() != "" {
			agents++
		}
	}
	return terminals, agents, nil
}

// daemonStatusJSON is status's --json answer.
type daemonStatusJSON struct {
	Info         json.RawMessage `json:"info"`
	LiveSessions int             `json:"liveSessions"`
	LiveAgents   int             `json:"liveAgents"`
	Socket       string          `json:"socket"`
}

func (r *runner) daemonStatus(ctx context.Context) error {
	info, err := r.getInfo(ctx)
	if err != nil {
		return err
	}
	terms, agents, err := r.liveSessions(ctx)
	if err != nil {
		return err
	}
	if r.json {
		ij, err := jsonMarshal(info)
		if err != nil {
			return err
		}
		b, err := jsonStd(daemonStatusJSON{Info: ij, LiveSessions: terms, LiveAgents: agents, Socket: r.env.Socket})
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(r.env.Stdout, string(b))
		return err
	}
	now := time.Now()
	return r.print(nil, func(w io.Writer) {
		fmt.Fprintf(w, "Version:     %s (protocol %d, %s/%s)\n", info.GetVersion(), info.GetProtocolVersion(), info.GetOs(), info.GetArch())
		fmt.Fprintf(w, "PID:         %d, up %s\n", info.GetPid(), uptime(info.GetStartedAtUnixMs(), now))
		fmt.Fprintf(w, "Binary:      %s\n", orDash(info.GetBinaryPath()))
		fmt.Fprintf(w, "Socket:      %s\n", r.env.Socket)
		fmt.Fprintf(w, "Sessions:    %s\n", sessionsPhrase(terms, agents))
		h := info.GetLastHandoff()
		if h == nil {
			fmt.Fprintln(w, "Hand-off:    none since the daemon started")
			return
		}
		fmt.Fprintf(w, "Hand-off:    from %s, %s", h.GetFromVersion(), ago(h.GetAtUnixMs(), now))
		if len(h.GetLost()) == 0 {
			fmt.Fprintln(w, "; everything carried over")
			return
		}
		fmt.Fprintln(w, "; not carried over:")
		for _, l := range h.GetLost() {
			fmt.Fprintf(w, "  - %s\n", oneLine(l))
		}
	})
}

// uptime is "3 h 12 min" since ms ("-" when unknown).
func uptime(ms int64, now time.Time) string {
	if ms == 0 {
		return "-"
	}
	d := max(0, now.Sub(time.UnixMilli(ms)).Round(time.Minute))
	switch {
	case d < time.Minute:
		return "less than a minute"
	case d < time.Hour:
		return fmt.Sprintf("%d min", int(d.Minutes()))
	case d < 24*time.Hour:
		return fmt.Sprintf("%d h %d min", int(d.Hours()), int(d.Minutes())%60)
	}
	return fmt.Sprintf("%d d %d h", int(d.Hours())/24, int(d.Hours())%24)
}

func sessionsPhrase(terms, agents int) string {
	s := fmt.Sprintf("%d live terminal", terms)
	if terms != 1 {
		s += "s"
	}
	if agents > 0 {
		s += fmt.Sprintf(" (%d running an agent)", agents)
	}
	return s
}

// probeBinary runs `<path> version --json`, what the daemon checks a new
// build by (handoff.Check).
func probeBinary(ctx context.Context, path string) (handoff.Build, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, path, "version", "--json")
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			err = fmt.Errorf("%w: %s", err, oneLine(msg))
		}
		return handoff.Build{}, fmt.Errorf("%s version --json: %w (is it an avend binary for this machine?)", path, err)
	}
	var b handoff.Build
	if err := json.Unmarshal(out, &b); err != nil || b.Version == "" {
		return handoff.Build{}, fmt.Errorf("%s does not report its build (an avend from before in-place upgrades?)", path)
	}
	return b, nil
}

// checkBuild refuses a build the running daemon (info) would refuse, with
// the reason in the user's terms. The daemon checks again (handoff.Check);
// its hand-off format is its own, so here only "can take over at all".
func checkBuild(nb handoff.Build, info *avenv1.GetInfoResponse) error {
	switch {
	case nb.OS != info.GetOs() || nb.Arch != info.GetArch():
		return fmt.Errorf("the binary is avend for %s/%s; this daemon runs on %s/%s", nb.OS, nb.Arch, info.GetOs(), info.GetArch())
	case len(nb.Handoff) == 0:
		return fmt.Errorf("avend %s cannot take over a running daemon (it reads no hand-off state)", nb.Version)
	case nb.Protocol < info.GetProtocolVersion():
		return fmt.Errorf("avend %s speaks an older protocol (%d) than the running daemon (%d)", nb.Version, nb.Protocol, info.GetProtocolVersion())
	case handoff.CompareVersions(nb.Version, info.GetVersion()) < 0:
		return fmt.Errorf("avend %s is older than the running %s: the daemon only moves to the same or a newer build", nb.Version, info.GetVersion())
	}
	return nil
}

var unsafeVersionChars = regexp.MustCompile(`[^A-Za-z0-9._+-]`)

// installName is the app's name for a version's binary in <data>/bin
// (machines.remoteBinary).
func installName(v string) string {
	v = unsafeVersionChars.ReplaceAllString(v, "_")
	if v == "" {
		v = "dev"
	}
	return "avend-" + v
}

func fileSum(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

// install copies src to <binDir>/avend-<version> (0755) unless that file
// holds the same bytes already, and returns its path and whether it was
// written. A different file there is replaced atomically: the running
// daemon execs from a private copy, never from this path.
func install(src, binDir, ver string) (string, bool, error) {
	dst := filepath.Join(binDir, installName(ver))
	if same, err := sameFile(src, dst); err != nil {
		return "", false, err
	} else if same {
		return dst, false, nil
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return "", false, err
	}
	in, err := os.Open(src)
	if err != nil {
		return "", false, err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(binDir, ".avend-install-*")
	if err != nil {
		return "", false, err
	}
	_, err = io.Copy(tmp, in)
	if err == nil {
		err = tmp.Chmod(0o755)
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), dst)
	}
	if err != nil {
		os.Remove(tmp.Name())
		return "", false, fmt.Errorf("install %s: %w", dst, err)
	}
	return dst, true, nil
}

// sameFile: dst exists, is executable and has src's bytes (or is src).
func sameFile(src, dst string) (bool, error) {
	di, err := os.Stat(dst)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	si, err := os.Stat(src)
	if err != nil {
		return false, err
	}
	if os.SameFile(si, di) {
		return true, nil
	}
	if si.Size() != di.Size() || di.Mode().Perm()&0o111 == 0 {
		return false, nil
	}
	a, err := fileSum(src)
	if err != nil {
		return false, err
	}
	b, err := fileSum(dst)
	if err != nil {
		return false, err
	}
	return bytes.Equal(a, b), nil
}

// upgradeJSON is upgrade's --json answer.
type upgradeJSON struct {
	FromVersion string   `json:"fromVersion"`
	ToVersion   string   `json:"toVersion"`
	Binary      string   `json:"binary"`
	Sessions    uint32   `json:"sessions"`
	Pid         uint32   `json:"pid"`
	Kept        bool     `json:"kept"`
	Lost        []string `json:"lost"`
}

func (r *runner) daemonUpgrade(ctx context.Context, binPath, release string, yes bool) (int, error) {
	if hostOS == "windows" {
		return 1, errors.New("aven daemon upgrade runs on Linux and macOS only: on Windows the Aven app updates its daemon")
	}
	if !r.stdinTTY() {
		return 1, errors.New("aven daemon upgrade needs an interactive terminal (stdin is not a TTY): run it yourself in a terminal on this machine; agents cannot upgrade the daemon")
	}
	data, err := r.dataDir()
	if err != nil {
		return 1, err
	}
	info, err := r.getInfo(ctx)
	if err != nil {
		return 1, err
	}
	if info.GetOs() == "windows" {
		return 1, errors.New("the daemon runs on Windows, where it cannot hand off in place; the Aven app updates it")
	}
	// Progress goes to stderr, so --json keeps stdout to the answer.
	msg := r.env.Stderr
	if release != "" {
		goos, goarch := info.GetOs(), info.GetArch()
		rb, dir, err := fetchRelease(ctx, r.env.ReleaseAPI, release, goos, goarch, filepath.Join(data, "tmp"), msg)
		if dir != "" {
			defer os.RemoveAll(dir)
		}
		if err != nil {
			return 1, err
		}
		binPath = rb.Path
	}
	abs, err := filepath.Abs(binPath)
	if err != nil {
		return 1, err
	}
	nb, err := probeBinary(ctx, abs)
	if err != nil {
		return 1, err
	}
	if err := checkBuild(nb, info); err != nil {
		return 1, err
	}
	dst, wrote, err := install(abs, filepath.Join(data, "bin"), nb.Version)
	if err != nil {
		return 1, err
	}
	if wrote {
		fmt.Fprintf(msg, "Installed %s\n", dst)
	}
	terms, agents, err := r.liveSessions(ctx)
	if err != nil {
		return 1, err
	}
	from := info.GetVersion()
	if nb.Version == from {
		fmt.Fprintf(msg, "The daemon runs %s already; upgrading restarts it on the same version in place.\n", from)
	}
	host := info.GetHostname()
	if host == "" {
		host = "this machine"
	}
	fmt.Fprintf(msg, "Upgrade the Aven daemon on %s from %s to %s:\n", host, from, nb.Version)
	fmt.Fprintf(msg, "  binary    %s\n", dst)
	fmt.Fprintf(msg, "  sessions  %s\n", sessionsPhrase(terms, agents))
	fmt.Fprintln(msg, "The daemon hands off in place: the same process execs the new build, so terminals are kept, with the shells and agents running in them. Clients (the app, phones, aven) reconnect by themselves.")
	if !yes {
		fmt.Fprint(msg, "Continue? [y/N] ")
		in := r.env.Stdin
		if in == nil {
			in = strings.NewReader("")
		}
		line, _ := bufio.NewReader(in).ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(line)); a != "y" && a != "yes" {
			return 1, errors.New("not upgraded")
		}
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpgradeDaemon{UpgradeDaemon: &avenv1.UpgradeDaemonRequest{BinaryPath: dst}}})
	var re *rpc.Error
	carried := uint32(terms)
	switch {
	case errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED:
		return 1, fmt.Errorf("the running daemon (%s) cannot upgrade in place: %s.\nIt predates in-place upgrades or runs where they are not possible, so moving it to %s means restarting it, which ends its terminals: let the Aven app do it (it restarts the daemon once nothing runs there), or stop it yourself when nothing runs. %s is installed for that", from, re.Message, nb.Version, dst)
	case re != nil:
		return 1, fmt.Errorf("the daemon refused the upgrade and keeps running %s: %s", from, re.Message)
	case err != nil:
		// The connection dropped before the answer: whether the hand-off
		// started is unknown; the daemon's answer below tells.
		fmt.Fprintf(msg, "Lost the daemon before its answer (%v); checking whether it handed off.\n", err)
	default:
		res := f.GetUpgradeDaemonResult()
		carried = res.GetSessions()
		fmt.Fprintf(msg, "Handing off to %s (%d live sessions carried over)\n", res.GetVersion(), res.GetSessions())
	}
	// Every connection drops at the hand-off: talk to the new build on a
	// fresh one.
	if r.c != nil {
		r.c.close()
		r.c = nil
	}
	got, err := r.waitForBuild(ctx, info, nb.Version)
	logPath := filepath.Join(data, "logs", "avend.log")
	if err != nil {
		return 1, fmt.Errorf("the daemon did not come back as %s within %s: %v.\nSee its log: %s (`aven daemon status` checks again)", nb.Version, upgradeWait, err, logPath)
	}
	if got.GetVersion() != nb.Version {
		why := "the daemon did not change"
		if lost := got.GetLastHandoff().GetLost(); len(lost) > 0 {
			why = lost[len(lost)-1]
		}
		return 1, fmt.Errorf("the hand-off failed and the daemon carries on as %s: %s.\nSee its log: %s", got.GetVersion(), why, logPath)
	}
	kept := got.GetPid() == info.GetPid()
	h := got.GetLastHandoff()
	out := upgradeJSON{FromVersion: from, ToVersion: got.GetVersion(), Binary: dst, Sessions: carried, Pid: got.GetPid(), Kept: kept, Lost: h.GetLost()}
	if out.Lost == nil {
		out.Lost = []string{}
	}
	if r.json {
		b, err := jsonStd(out)
		if err != nil {
			return 1, err
		}
		fmt.Fprintln(r.env.Stdout, string(b))
		return 0, nil
	}
	return 0, r.print(nil, func(w io.Writer) {
		if !kept {
			fmt.Fprintf(w, "The daemon is %s, but as a new process (pid %d, was %d): its terminals did not survive. See %s\n", got.GetVersion(), got.GetPid(), info.GetPid(), logPath)
			return
		}
		fmt.Fprintf(w, "Daemon %s is up (pid %d, same process).\n", got.GetVersion(), got.GetPid())
		for _, l := range h.GetLost() {
			fmt.Fprintf(w, "Not carried over: %s\n", oneLine(l))
		}
	})
}

// waitForBuild polls get_info on fresh connections until a daemon that
// started after old answers (a hand-off restarts serving, so its start
// time moves) or upgradeWait passes. It returns that daemon's info, which
// may be the old build when the hand-off failed.
func (r *runner) waitForBuild(ctx context.Context, old *avenv1.GetInfoResponse, want string) (*avenv1.GetInfoResponse, error) {
	deadline := time.Now().Add(upgradeWait)
	var last error
	for {
		info, err := r.infoOnce(ctx)
		if err == nil {
			restarted := info.GetStartedAtUnixMs() > old.GetStartedAtUnixMs() || info.GetPid() != old.GetPid()
			if info.GetVersion() == want && restarted {
				return info, nil
			}
			if restarted {
				// A new start on another version: the hand-off failed.
				return info, nil
			}
			last = fmt.Errorf("still the old daemon (%s, pid %d)", info.GetVersion(), info.GetPid())
		} else {
			last = err
		}
		if time.Now().After(deadline) {
			return nil, last
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (r *runner) infoOnce(ctx context.Context) (*avenv1.GetInfoResponse, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	c, err := dial(ctx, r.env.Socket)
	if err != nil {
		return nil, err
	}
	defer c.close()
	f, err := c.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if err != nil {
		return nil, err
	}
	if f.GetGetInfo() == nil {
		return nil, errors.New("unexpected get_info reply")
	}
	return f.GetGetInfo(), nil
}
