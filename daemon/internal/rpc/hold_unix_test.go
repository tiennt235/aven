//go:build !windows

package rpc

import (
	"context"
	"google.golang.org/protobuf/proto"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A hand-off stops accepting before upgrade_daemon answers: a client that
// connects from then on is never served by the old server (whose terminals
// are frozen) but waits in the socket's queue for the next one, which
// serves it on the same socket. Clients already connected keep working
// until the stop.
func TestStopAcceptingQueuesNewClientsForTheNextServer(t *testing.T) {
	sock := TestSocket(t)
	ln, err := ListenUnix(sock)
	if err != nil {
		t.Fatal(err)
	}
	ul := ln.(*net.UnixListener)
	// What a hand-off passes on: a duplicate of the listening socket.
	f, err := ul.File()
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ul.SetUnlinkOnClose(false)

	serve := func(version string, ln net.Listener) (*Server, context.CancelFunc, chan error) {
		srv := NewServer(&avenv1.GetInfoResponse{Version: version, ProtocolVersion: 1}, slog.New(slog.NewTextHandler(io.Discard, nil)))
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- srv.Serve(ctx, ln) }()
		return srv, cancel, done
	}
	info := func(c *TestClient) string {
		t.Helper()
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}).GetGetInfo().GetVersion()
	}

	oldSrv, stopOld, oldDone := serve("old", ln)
	c1 := DialTest(t, sock)
	if v := info(c1); v != "old" {
		t.Fatalf("c1 before: %q", v)
	}

	oldSrv.StopAccepting()
	// A client dials and asks for the version, reconnecting when a server
	// refuses it with StatusServiceRestart, as real clients do. An Accept
	// already under way can still take a connection after StopAccepting
	// (holdListener.Accept); the old server must then refuse it, never
	// serve it.
	type dialed struct {
		ws      *websocket.Conn
		version string
		err     error
	}
	got := make(chan dialed, 1)
	go func() {
		hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return DialLocal(ctx, sock) }}}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		probe, _ := proto.Marshal(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
		for {
			ws, _, err := websocket.Dial(ctx, "ws://avend"+Path, &websocket.DialOptions{HTTPClient: hc})
			if err != nil {
				got <- dialed{err: err}
				return
			}
			if err := ws.Write(ctx, websocket.MessageBinary, probe); err != nil {
				ws.CloseNow()
				continue
			}
			_, b, err := ws.Read(ctx)
			if websocket.CloseStatus(err) == StatusServiceRestart {
				ws.CloseNow()
				continue
			}
			if err != nil {
				got <- dialed{err: err}
				return
			}
			var f avenv1.ServerFrame
			if err := proto.Unmarshal(b, &f); err != nil {
				got <- dialed{err: err}
				return
			}
			got <- dialed{ws: ws, version: f.GetGetInfo().GetVersion()}
			return
		}
	}()
	select {
	case d := <-got:
		t.Fatalf("a client was answered after StopAccepting: version %q, err %v", d.version, d.err)
	case <-time.After(300 * time.Millisecond):
	}
	if v := info(c1); v != "old" {
		t.Fatalf("c1 while held: %q", v)
	}

	oldSrv.DropOnStop()
	stopOld()
	if err := <-oldDone; err != nil {
		t.Fatalf("old serve: %v", err)
	}
	nl, err := net.FileListener(f)
	if err != nil {
		t.Fatal(err)
	}
	_, stopNew, newDone := serve("new", nl)
	defer func() { stopNew(); <-newDone }()
	d := <-got
	if d.err != nil {
		t.Fatalf("queued client: %v", d.err)
	}
	defer d.ws.CloseNow()
	if d.version != "new" {
		t.Fatalf("queued client served by %q", d.version)
	}
}

// A connection that starts after StopAccepting (one that raced it, or one
// on a listener the server does not hold, such as remote access) is
// closed with StatusServiceRestart before any call runs.
func TestStopAcceptingRefusesLateConnections(t *testing.T) {
	srv := NewTestServer(t)
	hs := httptest.NewServer(srv.Handler())
	defer hs.Close()
	srv.StopAccepting()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(hs.URL, "http")+Path, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	c := &TestClient{t: t, ws: ws}
	c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if _, _, err := ws.Read(ctx); websocket.CloseStatus(err) != StatusServiceRestart {
		t.Fatalf("late connection: %v", err)
	}
}
