//go:build windows

package sessions

// Windows hosts run the desktop app; remote targets with terminals are
// Linux and macOS. ConPTY support can come later.
func startProcess(argv []string, cwd string, env []string, cols, rows uint16) (process, error) {
	return nil, ErrUnsupported
}

func loginShell() []string { return []string{"cmd.exe"} }
