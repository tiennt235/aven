//go:build !unix

package files

import "testing"

func syscallUmask(t *testing.T, _ int) { t.Skip("umask is unix only") }
