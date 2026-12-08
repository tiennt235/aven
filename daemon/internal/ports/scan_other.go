//go:build !linux && !darwin && !windows

package ports

import (
	"context"
	"os"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

var errScanUnsupported = &rpc.Error{Code: avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, Message: "listing ports is not supported on this platform yet"}

func scanListeners(context.Context) ([]listener, procs, error) {
	return nil, nil, errScanUnsupported
}

func currentUID() int { return os.Getuid() }
