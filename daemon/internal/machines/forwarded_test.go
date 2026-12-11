package machines

import (
	"context"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A paired device's frame for a remote arrives there as that device's
// call, not the host's: a local-only call on the remote refuses it even
// though the host has never heard of the call (a newer remote) and so
// cannot refuse it itself. The host's own frames stay local.
func TestDeviceFramesStayDeviceCallsOnTheRemote(t *testing.T) {
	r := newRouted(t)
	seen := make(chan rpc.Origin, 8)
	// A call only the remote serves (the host registers no handler for
	// it and marks nothing), local socket only there.
	r.up.srv.Unary("set_remote_access", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		seen <- rpc.OriginOf(ctx)
		if !rpc.IsLocal(ctx) {
			return nil, rpc.InvalidArgument("local only")
		}
		return nil, nil
	})
	call := func(machine string) *avenv1.ClientFrame {
		return &avenv1.ClientFrame{Machine: machine, Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{}}}
	}

	phone := rpc.StartDeviceTest(t, r.hostSrv, rpc.Origin{DeviceID: "dev_phone", Address: "100.64.0.2"})
	if f := phone.Call(call(r.id)); f.GetError().GetMessage() != "local only" {
		t.Fatalf("device through the host: %v", f)
	}
	// Clearing or forging the mark changes nothing.
	forged := call(r.id)
	forged.ForwardedFor = &avenv1.ForwardedFor{DeviceId: "dev_other"}
	if f := phone.Call(forged); f.GetError().GetMessage() != "local only" {
		t.Fatalf("device with a forged mark: %v", f)
	}
	for range 2 {
		if o := <-seen; o.DeviceID != "dev_phone" || !o.Forwarded {
			t.Fatalf("remote saw %+v", o)
		}
	}

	// The desktop app on the host still reaches it.
	if f := dial(t, r.host).call(&avenv1.ClientFrame{Id: 1, Machine: r.id, Call: call("").Call}); f.GetOk() == nil {
		t.Fatalf("local client through the host: %v", f)
	}
	// So does the host itself; a call it makes for a device (an assistant
	// action the phone confirmed) is that device's.
	if f, err := r.svc.Call(context.Background(), r.id, call("")); err != nil || f.GetOk() == nil {
		t.Fatalf("host call: %v %v", f, err)
	}
	devCtx := rpc.WithOrigin(context.Background(), rpc.Origin{Remote: true, DeviceID: "dev_phone"})
	if f, err := r.svc.Call(devCtx, r.id, call("")); err != nil || f.GetError().GetMessage() != "local only" {
		t.Fatalf("host call for a device: %v %v", f, err)
	}
}
