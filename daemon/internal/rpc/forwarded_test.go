package rpc

import (
	"context"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// originServer answers list_projects after recording the caller's origin.
func originServer(t *testing.T) (*Server, chan Origin) {
	t.Helper()
	srv := NewTestServer(t)
	got := make(chan Origin, 1)
	srv.Unary("list_projects", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		got <- OriginOf(ctx)
		return nil, nil
	})
	return srv, got
}

func listProjects(machine string, ff *avenv1.ForwardedFor) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Machine: machine, ForwardedFor: ff, Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}}
}

func originOf(t *testing.T, c *TestClient, got chan Origin, f *avenv1.ClientFrame) Origin {
	t.Helper()
	if r := c.Call(f); r.GetOk() == nil {
		t.Fatalf("call: %v", r)
	}
	return <-got
}

// A frame a host forwarded for a paired device (marked forwarded_for)
// arrives over the local socket, where the host's link connects, and runs
// as that device: not local.
func TestForwardedFrameIsNotLocal(t *testing.T) {
	srv, got := originServer(t)
	c := StartTest(t, srv)

	if o := originOf(t, c, got, listProjects("", nil)); o.Remote {
		t.Fatalf("unmarked local frame: %+v", o)
	}
	o := originOf(t, c, got, listProjects("", &avenv1.ForwardedFor{DeviceId: "dev_phone", Address: "100.64.0.2"}))
	if !o.Remote || !o.Forwarded || o.DeviceID != "dev_phone" || o.Address != "100.64.0.2" {
		t.Fatalf("marked frame: %+v", o)
	}
	// An empty mark still lowers the call.
	if o := originOf(t, c, got, listProjects("", &avenv1.ForwardedFor{})); !o.Remote {
		t.Fatalf("empty mark: %+v", o)
	}
}

// A device's own connection is never local, marked or not, and the mark
// cannot make it another device.
func TestDeviceCannotEscalateWithTheMark(t *testing.T) {
	srv, got := originServer(t)
	phone := StartDeviceTest(t, srv, Origin{DeviceID: "dev_1", Address: "100.64.0.2"})

	for _, ff := range []*avenv1.ForwardedFor{nil, {}, {DeviceId: "dev_other", Address: "127.0.0.1"}} {
		o := originOf(t, phone, got, listProjects("", ff))
		if !o.Remote || o.Forwarded || o.DeviceID != "dev_1" || o.Address != "100.64.0.2" {
			t.Fatalf("mark %v: %+v", ff, o)
		}
	}
}

// Frames a device sends to another machine leave marked with the
// device's own identity, whatever the device put in the field; a local
// client's frames leave unmarked.
func TestForwardedFramesCarryTheDevice(t *testing.T) {
	srv := NewTestServer(t)
	r := echoRouter{got: make(chan *avenv1.ClientFrame, 1)}
	srv.SetRouter(r)
	phone := StartDeviceTest(t, srv, Origin{DeviceID: "dev_1", Address: "100.64.0.2"})
	local := StartTest(t, srv)

	for _, ff := range []*avenv1.ForwardedFor{nil, {}, {DeviceId: "dev_other"}} {
		if f := phone.Call(listProjects("mch_x", ff)); f.GetOk() == nil {
			t.Fatalf("forward: %v", f)
		}
		fwd := (<-r.got).GetForwardedFor()
		if fwd.GetDeviceId() != "dev_1" || fwd.GetAddress() != "100.64.0.2" {
			t.Fatalf("mark %v left as %v", ff, fwd)
		}
	}
	if f := local.Call(listProjects("mch_x", nil)); f.GetOk() == nil {
		t.Fatalf("local forward: %v", f)
	}
	if fwd := (<-r.got).GetForwardedFor(); fwd != nil {
		t.Fatalf("local frame marked: %v", fwd)
	}
	// A local client that marks its own frame keeps the mark: it can
	// only lower its own call.
	local.Call(listProjects("mch_x", &avenv1.ForwardedFor{DeviceId: "dev_9"}))
	if fwd := (<-r.got).GetForwardedFor(); fwd.GetDeviceId() != "dev_9" {
		t.Fatalf("self-marked local frame: %v", fwd)
	}
}
