package sessions

import (
	"bytes"
	"context"
	"errors"
	"math"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/vtscreen"
)

// Register serves the session calls on srv.
func (m *Manager) Register(srv *rpc.Server) {
	srv.Unary("list_sessions", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetListSessions()
		list := m.ListFiltered(req.GetWorktreeId(), req.GetInstant())
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionList{SessionList: &avenv1.SessionList{Sessions: list}}}, nil
	})

	srv.Unary("create_session", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetCreateSession()
		cols, rows, err := size(req.GetCols(), req.GetRows())
		if err != nil {
			return nil, err
		}
		s, err := m.Create(ctx, CreateOptions{
			WorktreeID: req.GetWorktreeId(),
			Cwd:        req.GetCwd(),
			Argv:       req.GetArgv(),
			Env:        req.GetEnv(),
			Cols:       cols,
			Rows:       rows,
			Title:      req.GetTitle(),
			Instant:    req.GetInstant(),
		})
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Session{Session: s}}, nil
	})

	srv.Stream("attach_session", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		req := f.GetAttachSession()
		ch, err := m.Watch(ctx, req.GetSessionId(), req.GetAfterSeq())
		if err != nil {
			return wireErr(err, req.GetSessionId())
		}
		for o := range ch {
			err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{
				Data:     o.Data,
				Seq:      o.Seq,
				Exited:   o.Exited,
				ExitCode: int32(o.ExitCode),
			}}})
			if err != nil {
				return err
			}
			if o.Exited {
				return nil
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Closed without an exit: forgotten, or this client fell behind.
		if _, err := m.Get(req.GetSessionId()); err != nil {
			return wireErr(err, req.GetSessionId())
		}
		return rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "attach fell behind session output; attach again with after_seq")
	})

	srv.Unary("read_session_tail", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetReadSessionTail()
		if req.GetScreen() {
			sc, err := m.Screen(req.GetSessionId(), int(min(req.GetScrollbackLines(), vtscreen.MaxScrollback)))
			if err != nil {
				return nil, wireErr(err, req.GetSessionId())
			}
			return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{
				Seq: sc.Seq, Exited: sc.Exited, ExitCode: int32(sc.ExitCode),
				Rendered: true, Text: sc.Text, AltScreen: sc.AltScreen,
			}}}, nil
		}
		o, err := m.Tail(req.GetSessionId(), int(req.GetMaxBytes()))
		if err != nil {
			return nil, wireErr(err, req.GetSessionId())
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{
			Data: o.Data, Seq: o.Seq, Exited: o.Exited, ExitCode: int32(o.ExitCode),
		}}}, nil
	})

	srv.Unary("read_session_log", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		id := f.GetReadSessionLog().GetSessionId()
		if id == "" {
			return nil, rpc.InvalidArgument("session_id is required")
		}
		in, err := m.LogInfo(id)
		if err != nil {
			return nil, wireErr(err, id)
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionLog{SessionLog: &avenv1.SessionLog{
			Path: in.Path, Bytes: uint64(in.Bytes), Rotated: in.Rotated,
		}}}, nil
	})

	// Input and resizes run inline so they apply in the order the client sent them.
	srv.UnaryInline("write_session", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetWriteSession()
		if req.GetSubmit() {
			// The Enter is data's final CR; Submit writes it on its own.
			text := bytes.TrimSuffix(req.GetData(), []byte("\r"))
			return nil, wireErr(m.SubmitUser(req.GetSessionId(), text), req.GetSessionId())
		}
		return nil, wireErr(m.WriteUser(req.GetSessionId(), req.GetData()), req.GetSessionId())
	})

	srv.UnaryInline("resize_session", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetResizeSession()
		cols, rows, err := size(req.GetCols(), req.GetRows())
		if err != nil {
			return nil, err
		}
		return nil, wireErr(m.Resize(req.GetSessionId(), cols, rows), req.GetSessionId())
	})

	srv.Unary("kill_session", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetKillSession()
		if req.GetForget() {
			return nil, wireErr(m.Forget(req.GetSessionId()), req.GetSessionId())
		}
		// The app's Stop: the session closes once it has exited.
		if err := m.CloseWhenExited(req.GetSessionId()); err != nil {
			return nil, wireErr(err, req.GetSessionId())
		}
		return nil, wireErr(m.Kill(req.GetSessionId()), req.GetSessionId())
	})
}

func size(cols, rows uint32) (uint16, uint16, error) {
	if cols > math.MaxUint16 || rows > math.MaxUint16 {
		return 0, 0, rpc.InvalidArgument("terminal size %dx%d is too large", cols, rows)
	}
	return uint16(cols), uint16(rows), nil
}

// wireErr maps package errors to typed rpc errors (nil stays nil).
func wireErr(err error, id string) error {
	var re *rpc.Error
	switch {
	case err == nil:
		return nil
	case errors.As(err, &re):
		return re
	case errors.Is(err, ErrNotFound):
		return rpc.NotFound("session %s not found", id)
	case errors.Is(err, ErrExited):
		return rpc.InvalidArgument("session %s has exited", id)
	}
	return err
}
