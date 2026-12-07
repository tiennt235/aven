package rpc

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// whoAmI answers list_projects with the caller's origin as an error text.
func whoAmI(srv *Server) {
	srv.Unary("list_projects", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		o := OriginOf(ctx)
		return nil, InvalidArgument("local=%v device=%s addr=%s", IsLocal(ctx), DeviceID(ctx), o.Address)
	})
}

func TestLocalSocketIsLocal(t *testing.T) {
	srv := NewTestServer(t)
	whoAmI(srv)
	c := StartTest(t, srv)
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if got := f.GetError().GetMessage(); got != "local=true device= addr=" {
		t.Fatalf("origin over the socket = %q", got)
	}
}

func TestHandlerForMarksRemote(t *testing.T) {
	srv := NewTestServer(t)
	whoAmI(srv)
	hs := httptest.NewServer(srv.HandlerFor(Origin{DeviceID: "dev_1", Address: "100.64.0.9:5000"}))
	defer hs.Close()

	for _, protos := range [][]string{nil, {Subprotocol, "aven.token.x"}} {
		ws, resp, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(hs.URL, "http")+Path, &websocket.DialOptions{Subprotocols: protos})
		if err != nil {
			t.Fatal(err)
		}
		if protos != nil && resp.Header.Get("Sec-WebSocket-Protocol") != Subprotocol {
			t.Fatalf("selected subprotocol = %q", resp.Header.Get("Sec-WebSocket-Protocol"))
		}
		b, _ := proto.Marshal(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
		ws.Write(context.Background(), websocket.MessageBinary, b)
		_, data, err := ws.Read(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		f := &avenv1.ServerFrame{}
		proto.Unmarshal(data, f)
		if got, want := f.GetError().GetMessage(), fmt.Sprintf("local=false device=dev_1 addr=100.64.0.9:5000"); got != want {
			t.Fatalf("origin = %q, want %q", got, want)
		}
		ws.CloseNow()
	}
}
