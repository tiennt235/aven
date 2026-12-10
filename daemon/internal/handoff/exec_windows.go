//go:build windows

package handoff

import (
	"io/fs"
	"net"
)

func checkOwner(fs.FileInfo) error { return ErrUnsupported }

func Exec(string, []string, []string, []int) error { return ErrUnsupported }

func ListenerFD(net.Listener) (int, error) { return -1, ErrUnsupported }

func Listener(int) (net.Listener, error) { return nil, ErrUnsupported }

func CloseFD(int) {}
