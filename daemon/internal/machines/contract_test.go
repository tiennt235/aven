package machines

import (
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/ports"
)

// The host wires *Service into these packages.
var (
	_ files.Remote = (*Service)(nil)
	_ ports.Dialer = (*Service)(nil)
)
