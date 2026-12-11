package agentcli

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// InstallShim writes the `aven` command into dir (the daemon's shims
// directory, first on every session's PATH): it runs
// `AVEN_SOCKET=<socket> <avend> cli "$@"`, keeping an AVEN_SOCKET the
// terminal already has (agent terminals; plain ones get none, see
// sessions.sessionEnv). Rewritten on every daemon start.
func InstallShim(dir, avendPath, socket string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	name, script := "aven", fmt.Sprintf("#!/bin/sh\n# Written by avend: the aven command for agents (docs/agent-cli.md).\nif [ -z \"${AVEN_SOCKET:-}\" ]; then AVEN_SOCKET=%s; fi\nexport AVEN_SOCKET\nexec %s cli \"$@\"\n", shQuote(socket), shQuote(avendPath))
	if runtime.GOOS == "windows" {
		esc := func(s string) string { return strings.ReplaceAll(s, "%", "%%") }
		name = "aven.cmd"
		script = "@echo off\r\nrem Written by avend: the aven command for agents.\r\n" +
			`if not defined AVEN_SOCKET set "AVEN_SOCKET=` + esc(socket) + `"` + "\r\n" +
			`"` + esc(avendPath) + `" cli %*` + "\r\n"
	}
	p := filepath.Join(dir, name)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, []byte(script), 0o755); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
