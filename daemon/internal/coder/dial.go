package coder

import (
	"context"
	"errors"
	"fmt"
	"os/exec"

	"golang.org/x/crypto/ssh"

	"github.com/tiennt235/aven/daemon/internal/sshx"
)

// ErrNoCLI means the coder CLI is not on PATH.
var ErrNoCLI = errors.New("the coder CLI was not found; install the coder CLI and run coder login")

// SSHTarget is the `coder ssh` argument: [owner/]workspace[.agent].
func SSHTarget(owner, workspace, agent string) string {
	t := workspace
	if owner != "" && owner != "me" {
		t = owner + "/" + t
	}
	if agent != "" {
		t += "." + agent
	}
	return t
}

// DialSSH runs `coder ssh --stdio <target>` and speaks SSH over its
// stdin/stdout. The process ends when the returned client is closed.
func DialSSH(ctx context.Context, d *sshx.Dialer, target string) (*ssh.Client, error) {
	bin, err := exec.LookPath("coder")
	if err != nil {
		return nil, ErrNoCLI
	}
	cmd := exec.Command(bin, "ssh", "--stdio", target)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr := &sshx.TailBuffer{Max: 2048}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start coder ssh: %w", err)
	}
	exited := make(chan struct{})
	go func() {
		cmd.Wait()
		close(exited)
	}()
	conn := &sshx.PipeConn{R: stdout, W: stdin, OnClose: func() {
		cmd.Process.Kill()
		<-exited
	}}
	c, err := d.DialConn(ctx, conn, "")
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("coder ssh %s: %w%s", target, err, stderr.Suffix())
	}
	// The process exiting (workspace stopped, network gone) ends the
	// client; closing the client ends the process.
	go func() {
		select {
		case <-exited:
			c.Close()
		case <-waitDone(c):
			conn.Close()
		}
	}()
	return c, nil
}

func waitDone(c *ssh.Client) <-chan struct{} {
	ch := make(chan struct{})
	go func() {
		c.Wait()
		close(ch)
	}()
	return ch
}
