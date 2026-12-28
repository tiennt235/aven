package assistant

import (
	"path"
	"regexp"
	"strings"
	"unicode"
)

// readOnlyCommand decides whether a command may run without a card, and if
// so returns the argv that runs. It is an allowlist: a command it does not
// understand completely gets a card. The argv runs without a shell, so
// what is checked here is what runs.
//
// Read-only does not mean harmless: what a command prints goes to the
// model. Files that usually hold secrets therefore need a card too.
func readOnlyCommand(command string) ([]string, bool) {
	for _, r := range command {
		// Refused inside quotes too: a filter that needs these is rare,
		// and a card costs one click.
		if strings.ContainsRune(";|&<>`$\\(){}*?[]!#", r) || r != ' ' && (unicode.IsControl(r) || unicode.IsSpace(r)) || unicode.Is(unicode.Cf, r) {
			return nil, false
		}
	}
	argv, err := shellWords(command)
	if err != nil || len(argv) == 0 {
		return nil, false
	}
	for _, a := range argv {
		// ~/ is the home directory; ~user is somebody else's.
		if strings.HasPrefix(a, "~") && a != "~" && !strings.HasPrefix(a, "~/") || sensitivePath(a) {
			return nil, false
		}
	}
	args := argv[1:]
	ok := false
	switch argv[0] {
	case "ls":
		ok = flagsOK(args, "aAbBcCdFgGhHiklLmnNopqQrRsStuUvxX1", "all", "almost-all", "human-readable", "recursive", "reverse", "size", "directory", "color=", "sort=", "time=", "time-style=")
	case "cat":
		ok = flagsOK(args, "AbeEnstTuv", "number", "show-all", "squeeze-blank")
	case "head", "tail":
		// Not -f: it never ends.
		ok = flagsOK(args, "cnqvz0123456789", "lines=", "bytes=", "quiet", "verbose")
	case "pwd":
		ok = flagsOK(args, "LP")
	case "which":
		ok = flagsOK(args, "a", "all")
	case "df":
		ok = flagsOK(args, "ahHiklmPTtx", "all", "human-readable", "inodes", "local", "total", "type=", "print-type", "portability")
	case "free":
		ok = flagsOK(args, "bkmghtwlv", "bytes", "kibi", "mebi", "gibi", "human", "si", "total", "wide")
	case "ps":
		ok = psOK(args)
	case "git":
		return gitReadOnly(args)
	case "aven":
		ok = avenOK(args)
	}
	return argv, ok
}

// flagsOK reports whether every flag of args is known: bundles of the
// letters in short, and the long names (a trailing "=" takes a value,
// only as --name=value). Everything after "--" is an operand.
func flagsOK(args []string, short string, long ...string) bool {
	for _, a := range args {
		switch {
		case a == "--":
			return true
		case strings.HasPrefix(a, "--"):
			name, _, value := strings.Cut(a[2:], "=")
			if value {
				name += "="
			}
			found := false
			for _, l := range long {
				found = found || l == name
			}
			if !found {
				return false
			}
		case len(a) > 1 && a[0] == '-':
			if strings.Trim(a[1:], short) != "" {
				return false
			}
		}
	}
	return true
}

var psValue = regexp.MustCompile(`^[A-Za-z0-9_,.%-]+$`)

// psOK allows ps's selections and columns, but not the spellings that
// print environments (BSD e, macOS -E, an environ column).
func psOK(args []string) bool {
	value := false
	for i, a := range args {
		switch {
		case value:
			if !psValue.MatchString(a) || strings.Contains(strings.ToLower(a), "env") || a[0] == '-' {
				return false
			}
			value = false
		case strings.HasPrefix(a, "--"):
			if a != "--forest" && a != "--no-headers" && !strings.HasPrefix(a, "--sort=") {
				return false
			}
		case strings.HasPrefix(a, "-"):
			if len(a) < 2 || strings.Trim(a[1:], "AaefFlHLjMwxropuUtC") != "" {
				return false
			}
			// A flag that takes a value takes the next argument, so it has
			// to be the last letter of its bundle.
			if k := strings.IndexAny(a[1:], "opuUtC"); k >= 0 {
				if k != len(a)-2 {
					return false
				}
				value = true
			}
		default:
			// BSD options, only first: "ps aux".
			if i != 0 || strings.Trim(a, "auxwfjlr") != "" {
				return false
			}
		}
	}
	return !value
}

const (
	gitDiffShort = "psnSGUMCwbziRmctL0123456789"
)

var gitLong = []string{
	"oneline", "stat", "stat=", "shortstat", "numstat", "name-only", "name-status", "summary", "graph", "decorate", "decorate=",
	"all", "branches", "tags", "remotes", "merges", "no-merges", "first-parent", "reverse", "cached", "staged", "patch", "no-patch",
	"follow", "abbrev-commit", "abbrev=", "no-color", "color=", "word-diff", "ignore-all-space", "ignore-space-change", "no-renames",
	"minimal", "patience", "histogram", "merge-base", "check", "topo-order", "date-order", "since=", "until=", "after=", "before=",
	"author=", "committer=", "grep=", "format=", "pretty=", "date=", "max-count=", "skip=", "unified=", "diff-filter=",
}

// gitReadOnly allows git status, log, diff, show and branch listings. A
// repository's own config can name programs for git to run; the argv turns
// off the ones these commands would start.
func gitReadOnly(args []string) ([]string, bool) {
	argv := []string{"git", "--no-pager"}
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch {
		case args[0] == "--no-pager":
			args = args[1:]
		case args[0] == "-C" && len(args) > 1:
			argv = append(argv, "-C", args[1])
			args = args[2:]
		default:
			return nil, false
		}
	}
	if len(args) == 0 {
		return nil, false
	}
	for _, kv := range []string{"core.fsmonitor=false", "gpg.program=false", "gpg.openpgp.program=false", "gpg.ssh.program=false", "gpg.x509.program=false"} {
		argv = append(argv, "-c", kv)
	}
	sub, rest := args[0], args[1:]
	argv = append(argv, sub)
	switch sub {
	case "log", "diff", "show":
		if !flagsOK(rest, gitDiffShort, gitLong...) {
			return nil, false
		}
		argv = append(argv, "--no-ext-diff", "--no-textconv")
	case "status":
		if !flagsOK(rest, "sbuvz", "short", "long", "branch", "porcelain", "porcelain=", "ignored", "untracked-files=", "show-stash", "ahead-behind") {
			return nil, false
		}
	case "branch":
		if !flagsOK(rest, "arv", "all", "remotes", "list", "show-current", "verbose", "no-color", "contains=", "merged=", "no-merged=") {
			return nil, false
		}
		list := false
		for _, a := range rest {
			if a == "--list" {
				list = true
			} else if (a == "--" || !strings.HasPrefix(a, "-")) && !list {
				return nil, false // a name creates a branch
			}
		}
	default:
		return nil, false
	}
	return append(argv, rest...), true
}

// avenOK allows `aven <noun> list` and `aven agent|daemon status`.
func avenOK(args []string) bool {
	if len(args) < 2 {
		return false
	}
	switch args[0] + " " + args[1] {
	case "project list", "worktree list", "terminal list", "agent list", "agent status", "orchestration list", "board list", "daemon status":
	default:
		return false
	}
	for _, a := range args[2:] {
		if !strings.HasPrefix(a, "-") {
			continue
		}
		switch name, _, _ := strings.Cut(a, "="); name {
		case "--json", "--project", "--worktree", "--mine", "--all", "--done":
		default:
			return false
		}
	}
	return true
}

// sensitivePath reports whether an argument names something that usually
// holds secrets, or a device. A name can hide one (a symlink); this keeps
// the common ones from being read without a click.
func sensitivePath(arg string) bool {
	// Also --flag=path and git's REV:path.
	for _, p := range strings.FieldsFunc(strings.ToLower(arg), func(r rune) bool { return r == '=' || r == ':' }) {
		p = path.Clean(p)
		// The same places reached from the working directory.
		if up := strings.TrimLeft(p, "./"); strings.HasPrefix(up, "proc/") || strings.HasPrefix(p, "../") && strings.HasPrefix(up, "dev/") {
			if !procFiles["/"+up] {
				return true
			}
		}
		if p == "/dev" || strings.HasPrefix(p, "/dev/") || p == "/proc" || strings.HasPrefix(p, "/proc/") && !procFiles[p] {
			return true
		}
		for _, el := range strings.Split(p, "/") {
			switch el {
			case ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".netrc", "_netrc", ".pgpass", ".npmrc", ".pypirc", ".claude", ".claude.json", ".codex", ".gemini", ".aven", "gcloud", "gh", "rclone", "shadow", "gshadow", "sudoers":
				return true
			}
			if strings.HasPrefix(el, ".env") || strings.HasSuffix(el, ".env") || strings.HasPrefix(el, "id_") || strings.HasSuffix(el, "_history") {
				return true
			}
			for _, s := range []string{"secret", "credential", "password", "passwd", "token", ".pem", ".key", ".p12", ".pfx", ".kdbx", "keychain"} {
				if strings.Contains(el, s) {
					return true
				}
			}
		}
	}
	return false
}

var procFiles = map[string]bool{"/proc/cpuinfo": true, "/proc/meminfo": true, "/proc/loadavg": true, "/proc/uptime": true, "/proc/version": true, "/proc/mounts": true}
