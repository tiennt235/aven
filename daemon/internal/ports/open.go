package ports

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// shimNames are the commands sessions run to open a URL.
var shimNames = []string{"xdg-open", "open", "aven-browser"}

// openTimeout bounds how long `avend open` waits for the daemon.
const openTimeout = 2 * time.Second

// InstallShims writes `xdg-open`, `open` and `aven-browser` scripts into
// dir that run `AVEN_SOCKET=<socket> <avendPath> open <url>` (the socket
// is baked in: sessions do not inherit AVEN_SOCKET). On Windows they are
// .cmd batch files. cmd/avend puts dir first on the daemon's PATH and sets
// BROWSER=BrowserShim(dir), so every session inherits them. The scripts
// are rewritten on every start.
func InstallShims(dir, avendPath, socket string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	script := fmt.Sprintf("#!/bin/sh\n# Written by avend: opens URLs in the Aven client's browser.\nAVEN_SOCKET=%s exec %s open \"$@\"\n", shellQuote(socket), shellQuote(avendPath))
	if runtime.GOOS == "windows" {
		script = batchScript(avendPath, socket)
	}
	for _, name := range shimNames {
		p := filepath.Join(dir, shimFile(name))
		tmp := p + ".tmp"
		if err := os.WriteFile(tmp, []byte(script), 0o755); err != nil {
			return err
		}
		if err := os.Chmod(tmp, 0o755); err != nil {
			return err
		}
		if err := os.Rename(tmp, p); err != nil {
			return err
		}
	}
	return nil
}

// BrowserShim is the path to put in $BROWSER after InstallShims(dir, ...).
func BrowserShim(dir string) string { return filepath.Join(dir, shimFile("aven-browser")) }

func shimFile(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".cmd"
	}
	return name
}

// batchScript is the Windows shim. %* passes the arguments on; '%' in the
// baked-in paths is doubled so cmd does not expand it.
func batchScript(avendPath, socket string) string {
	esc := func(s string) string { return strings.ReplaceAll(s, "%", "%%") }
	return "@echo off\r\n" +
		"rem Written by avend: opens URLs in the Aven client's browser.\r\n" +
		`set "AVEN_SOCKET=` + esc(socket) + `"` + "\r\n" +
		`"` + esc(avendPath) + `" open %*` + "\r\n"
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ErrRefused is RunOpen's error when the daemon refused the URL; the
// reason is already on stderr, and avend exits 1.
var ErrRefused = errors.New("URL refused")

// refusedError is the daemon's answer to an open_url it refused.
type refusedError struct{ msg string }

func (e *refusedError) Error() string { return e.msg }

// RunOpen implements `avend open <url>`: it sends open_url (with
// AVEN_SESSION_ID) to the daemon at AVEN_SOCKET, or the default socket.
// A URL the app will not open (file:, app links) prints why and returns
// ErrRefused, so the program that asked sees it failed. Other problems
// (no daemon) go to stderr and leave the exit status 0, so a CLI never
// fails because Aven is not running.
func RunOpen(args []string) error {
	if len(args) == 0 || args[0] == "" {
		fmt.Fprintln(os.Stderr, "usage: avend open <url>")
		return nil
	}
	u := args[0]
	sock := os.Getenv("AVEN_SOCKET")
	if sock == "" {
		var err error
		if sock, err = paths.SocketPath(); err != nil {
			fmt.Fprintln(os.Stderr, "avend open:", err)
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	defer cancel()
	err := sendOpen(ctx, sock, &avenv1.OpenUrlRequest{Url: u, SessionId: os.Getenv("AVEN_SESSION_ID")})
	var refused *refusedError
	switch {
	case errors.As(err, &refused):
		fmt.Fprintln(os.Stderr, "avend open:", refused.msg)
		return ErrRefused
	case err != nil:
		fmt.Fprintln(os.Stderr, "avend open:", err)
	default:
		fmt.Fprintf(os.Stderr, "Opening %s in your browser\n", u)
	}
	return nil
}

func sendOpen(ctx context.Context, sock string, req *avenv1.OpenUrlRequest) error {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return rpc.DialLocal(ctx, sock)
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	b, err := proto.Marshal(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_OpenUrl{OpenUrl: req}})
	if err != nil {
		return err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		return err
	}
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			return err
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(data, f); err != nil {
			return err
		}
		if f.Id != 1 || !f.End {
			continue
		}
		if e := f.GetError(); e != nil {
			return &refusedError{msg: e.Message}
		}
		ws.Close(websocket.StatusNormalClosure, "")
		return nil
	}
}

// openURL validates the URL and tells watching clients to open it. The
// clients open only http, https and mailto links (packages/ui urls.ts
// isOpenable): a file: or app link could start a program on the computer
// running Aven. Another scheme is refused here too, so `avend open` can say
// so and fail; it is still published, so the app tells the user what a
// session tried to open.
func (s *Service) openURL(req *avenv1.OpenUrlRequest) error {
	u, err := url.Parse(req.GetUrl())
	if err != nil {
		return rpc.InvalidArgument("invalid URL: %v", err)
	}
	var refused error
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if u.Host == "" {
			return rpc.InvalidArgument("URL has no host: %q", req.GetUrl())
		}
	case "mailto":
	case "":
		return rpc.InvalidArgument("not a URL (no scheme): %q", req.GetUrl())
	default:
		refused = rpc.InvalidArgument("not opening %s: a session can open only http, https and mailto links, since a %s: link could start a program on the computer running Aven", req.GetUrl(), strings.ToLower(u.Scheme))
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_UrlOpenRequested{UrlOpenRequested: &avenv1.UrlOpenRequested{
		Url:       req.GetUrl(),
		SessionId: req.GetSessionId(),
		AtUnixMs:  time.Now().UnixMilli(),
	}}})
	return refused
}
