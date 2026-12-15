package agentcli

import (
	"context"
	"fmt"
	"net"
	"net/http"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// dialError: no daemon answers on the socket.
type dialError struct {
	sock string
	err  error
}

func (e *dialError) Error() string {
	return fmt.Sprintf("cannot reach the Aven daemon at %s: %v", e.sock, e.err)
}

func (e *dialError) Unwrap() error { return e.err }

// client is one connection to the daemon's local socket.
type client struct {
	ws     *websocket.Conn
	nextID uint64
}

func dial(ctx context.Context, sock string) (*client, error) {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return rpc.DialLocal(ctx, sock)
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return nil, &dialError{sock: sock, err: err}
	}
	ws.SetReadLimit(16 << 20)
	return &client{ws: ws}, nil
}

func (c *client) close() { c.ws.CloseNow() }

func (c *client) send(ctx context.Context, f *avenv1.ClientFrame) (uint64, error) {
	c.nextID++
	f.Id = c.nextID
	b, err := proto.Marshal(f)
	if err != nil {
		return 0, err
	}
	return f.Id, c.ws.Write(ctx, websocket.MessageBinary, b)
}

// next reads the next frame answering id; an error frame becomes an
// *rpc.Error.
func (c *client) next(ctx context.Context, id uint64) (*avenv1.ServerFrame, error) {
	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			return nil, err
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(data, f); err != nil {
			return nil, err
		}
		if f.Id != id {
			continue
		}
		if e := f.GetError(); e != nil {
			return nil, &rpc.Error{Code: e.Code, Message: e.Message}
		}
		return f, nil
	}
}

// call sends a unary call and returns its answer.
func (c *client) call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	id, err := c.send(ctx, f)
	if err != nil {
		return nil, err
	}
	return c.next(ctx, id)
}

// command sends one agent_command as the caller: the terminal it runs in,
// with its token, or the user outside an Aven terminal.
func (c *client) command(ctx context.Context, env Env, req *avenv1.AgentCommandRequest) (*avenv1.ServerFrame, error) {
	req.Caller = callerOf(env)
	return c.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_AgentCommand{AgentCommand: req}})
}

func callerOf(env Env) *avenv1.AgentCaller {
	if env.SessionID == "" && env.AgentID == "" {
		return &avenv1.AgentCaller{User: true}
	}
	return &avenv1.AgentCaller{SessionId: env.SessionID, AgentId: env.AgentID, SessionToken: env.SessionToken}
}
