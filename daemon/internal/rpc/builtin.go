package rpc

import (
	"context"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func registerBuiltins(s *Server, info *avenv1.GetInfoResponse) {
	s.Unary("get_info", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GetInfo{GetInfo: info}}, nil
	})
	s.Stream("watch_heartbeat", heartbeat)
}

func heartbeat(ctx context.Context, req *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
	interval := time.Duration(req.GetWatchHeartbeat().GetIntervalMs()) * time.Millisecond
	if interval == 0 {
		interval = time.Second
	}
	if interval < 100*time.Millisecond {
		interval = 100 * time.Millisecond
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for seq := uint64(1); ; seq++ {
		hb := &avenv1.Heartbeat{Seq: seq, ServerTimeUnixMs: time.Now().UnixMilli()}
		if err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_Heartbeat{Heartbeat: hb}}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
}
