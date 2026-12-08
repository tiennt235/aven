package sshx

import (
	"net"
	"os"
	"strings"
	"time"

	"github.com/Microsoft/go-winio"
)

// OpenSSHAgentPipe is the named pipe of Windows' built-in OpenSSH agent
// (the ssh-agent service).
const OpenSSHAgentPipe = `\\.\pipe\openssh-ssh-agent`

// DefaultAgentSocket is $SSH_AUTH_SOCK when set (a pipe, or a unix
// socket from e.g. Git for Windows), else the OpenSSH agent pipe.
func DefaultAgentSocket() string {
	if s := os.Getenv("SSH_AUTH_SOCK"); s != "" {
		return s
	}
	return OpenSSHAgentPipe
}

func dialAgent(sock string, timeout time.Duration) (net.Conn, error) {
	if strings.HasPrefix(sock, `\\.\pipe\`) || strings.HasPrefix(sock, `//./pipe/`) {
		return winio.DialPipe(sock, &timeout)
	}
	// Windows 10+ has AF_UNIX sockets.
	return net.DialTimeout("unix", sock, timeout)
}
