package machines

import (
	"context"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The host's own stream on a machine gets every frame in order, then the
// final one; cancelling it cancels the call there.
func TestHostStream(t *testing.T) {
	r := newRouted(t)
	cancelled := make(chan struct{})
	r.up.srv.Stream("clone_project", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		if f.GetCloneProject().GetUrl() == "bad" {
			return rpc.InvalidArgument("not a URL")
		}
		for i := range int32(3) {
			if err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_CloneEvent{CloneEvent: &avenv1.CloneEvent{Kind: &avenv1.CloneEvent_Progress{Progress: &avenv1.CloneProgress{Percent: i}}}}}); err != nil {
				return err
			}
		}
		if f.GetCloneProject().GetUrl() == "hang" {
			<-ctx.Done()
			close(cancelled)
		}
		return nil
	})
	clone := func(url string) *avenv1.ClientFrame {
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CloneProject{CloneProject: &avenv1.CloneProjectRequest{Url: url}}}
	}
	var got []int32
	end, err := r.svc.Stream(context.Background(), r.id, clone("ok"), func(f *avenv1.ServerFrame) {
		got = append(got, f.GetCloneEvent().GetProgress().GetPercent())
	})
	if err != nil || !end.GetEnd() || len(got) != 3 || got[0] != 0 || got[2] != 2 {
		t.Fatalf("stream: %v %v %v", got, end, err)
	}
	if end, err := r.svc.Stream(context.Background(), r.id, clone("bad"), func(*avenv1.ServerFrame) {}); err != nil || end.GetError().GetMessage() != "not a URL" {
		t.Errorf("failed stream: %v %v", end, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := r.svc.Stream(ctx, r.id, clone("hang"), func(*avenv1.ServerFrame) { cancel() }); err != context.Canceled {
		t.Errorf("cancelled stream: %v", err)
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Error("the machine's call was not cancelled")
	}
}
