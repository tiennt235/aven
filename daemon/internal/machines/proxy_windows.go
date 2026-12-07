package machines

import "errors"

// Windows is a host target only; remotes run Linux or macOS.
func startDaemon() error {
	return errors.New("avend proxy is not supported on Windows (remotes run Linux or macOS)")
}
