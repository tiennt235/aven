//go:build !windows

package sshx

import (
	"net"
	"os"
	"time"
)

// DefaultAgentSocket is $SSH_AUTH_SOCK.
func DefaultAgentSocket() string { return os.Getenv("SSH_AUTH_SOCK") }

func dialAgent(sock string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("unix", sock, timeout)
}
