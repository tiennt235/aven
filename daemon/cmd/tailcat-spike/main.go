// Command tailcat-spike drives the tailcat link of a running avend for the
// spike's end-to-end runs and measurements. Not shipped.
//
//	tailcat-spike on|off|status         set or show the link (local socket)
//	tailcat-spike pair -out F           make a tailcat pairing; writes {address,url} to F (0600)
//	tailcat-spike device -pairing F -state S
//	                                    pair a Go client over the pairing address; saves
//	                                    key, token and stable address to S (0600)
//	tailcat-spike bench -state S        over the stable address: time to first RPC, RTT of
//	                                    get_info, terminal output throughput
//
// Secrets go to 0600 files, never to stdout or logs.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/tailscale/tailcat"
	"google.golang.org/protobuf/proto"
	"tailscale.com/types/key"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: tailcat-spike on|off|status|pair|device|bench")
		os.Exit(2)
	}
	var err error
	switch cmd, args := os.Args[1], os.Args[2:]; cmd {
	case "on", "off", "status":
		err = setting(cmd)
	case "pair":
		err = pair(args)
	case "device":
		err = device(args)
	case "bench":
		err = bench(args)
	default:
		err = fmt.Errorf("unknown command %q", cmd)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "tailcat-spike:", err)
		os.Exit(1)
	}
}

// conn is a minimal frame client over a WebSocket.
type conn struct {
	ws *websocket.Conn
	id uint64
}

func (c *conn) send(f *avenv1.ClientFrame) uint64 {
	c.id++
	f.Id = c.id
	b, _ := proto.Marshal(f)
	if err := c.ws.Write(context.Background(), websocket.MessageBinary, b); err != nil {
		panic(err)
	}
	return f.Id
}

func (c *conn) next(ctx context.Context) (*avenv1.ServerFrame, error) {
	_, b, err := c.ws.Read(ctx)
	if err != nil {
		return nil, err
	}
	f := &avenv1.ServerFrame{}
	return f, proto.Unmarshal(b, f)
}

// call sends f and returns its final frame.
func (c *conn) call(f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	id := c.send(f)
	for {
		r, err := c.next(ctx)
		if err != nil {
			return nil, err
		}
		if r.Id == id && r.End {
			if e := r.GetError(); e != nil {
				return nil, errors.New(e.GetMessage())
			}
			return r, nil
		}
	}
}

func local() (*conn, error) {
	sock, err := paths.SocketPath()
	if err != nil {
		return nil, err
	}
	hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return rpc.DialLocal(ctx, sock)
	}}}
	ws, _, err := websocket.Dial(context.Background(), "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(64 << 20)
	return &conn{ws: ws}, nil
}

func setting(cmd string) error {
	c, err := local()
	if err != nil {
		return err
	}
	var r *avenv1.ServerFrame
	if cmd == "status" {
		r, err = c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTailcatAccess{GetTailcatAccess: &avenv1.GetTailcatAccessRequest{}}})
	} else {
		r, err = c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTailcatAccess{SetTailcatAccess: &avenv1.SetTailcatAccessRequest{Enabled: cmd == "on"}}})
	}
	if err != nil {
		return err
	}
	ta := r.GetTailcatAccess()
	fmt.Printf("enabled=%v listening=%v address_len=%d error=%q\n", ta.Enabled, ta.Listening, len(ta.Address), ta.Error)
	return nil
}

func writeSecret(path string, v any) error {
	b, _ := json.MarshalIndent(v, "", "  ")
	return os.WriteFile(path, b, 0o600)
}

type pairingFile struct {
	Address string `json:"address"`
	URL     string `json:"url"`
}

func pair(args []string) error {
	fs := flag.NewFlagSet("pair", flag.ExitOnError)
	out := fs.String("out", "", "file for the pairing address and url")
	fs.Parse(args)
	c, err := local()
	if err != nil {
		return err
	}
	t0 := time.Now()
	r, err := c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{DeviceNameHint: "spike", Tailcat: true}}})
	if err != nil {
		return err
	}
	p := r.GetPairing()
	fmt.Printf("pairing ready in %v (address %d chars)\n", time.Since(t0).Round(time.Millisecond), len(p.TailcatAddress))
	return writeSecret(*out, pairingFile{Address: p.TailcatAddress, URL: p.Url})
}

type stateFile struct {
	Key     string `json:"key"`
	Token   string `json:"token"`
	Address string `json:"address"`
}

func httpVia(c *tailcat.Client) *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return c.DialTCPPort(ctx, 80)
	}}, Timeout: 60 * time.Second}
}

func quiet(string, ...any) {}

func device(args []string) error {
	fs := flag.NewFlagSet("device", flag.ExitOnError)
	pf := fs.String("pairing", "", "pairing file from `pair`")
	sf := fs.String("state", "", "state file to write")
	fs.Parse(args)
	var p pairingFile
	b, err := os.ReadFile(*pf)
	if err != nil {
		return err
	}
	json.Unmarshal(b, &p)
	k := key.NewNode()
	c := &tailcat.Client{Server: tailcat.Addr(p.Address), Key: k, Logf: quiet}
	defer c.Close()
	body, _ := json.Marshal(map[string]any{"secret": strings.TrimPrefix(p.URL, "/pair#"), "name": "spike-go", "return_token": true})
	t0 := time.Now()
	resp, err := httpVia(c).Post("http://127.0.0.1/api/pair", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var pr struct {
		Token          string `json:"token"`
		TailcatAddress string `json:"tailcat_address"`
		Error          string `json:"error"`
	}
	json.NewDecoder(resp.Body).Decode(&pr)
	if resp.StatusCode != 200 {
		return fmt.Errorf("pair: %d %s", resp.StatusCode, pr.Error)
	}
	fmt.Printf("paired over the one-time address in %v\n", time.Since(t0).Round(time.Millisecond))
	kt, _ := k.MarshalText()
	return writeSecret(*sf, stateFile{Key: string(kt), Token: pr.Token, Address: pr.TailcatAddress})
}

func bench(args []string) error {
	fs := flag.NewFlagSet("bench", flag.ExitOnError)
	sf := fs.String("state", "", "state file from `device`")
	n := fs.Int("rtt", 50, "get_info round trips")
	mb := fs.Int("mb", 16, "MiB of terminal output")
	limit := fs.Duration("timeout", 5*time.Minute, "give up on the output after")
	fs.Parse(args)
	var st stateFile
	b, err := os.ReadFile(*sf)
	if err != nil {
		return err
	}
	json.Unmarshal(b, &st)
	var k key.NodePrivate
	if err := k.UnmarshalText([]byte(st.Key)); err != nil {
		return err
	}
	t0 := time.Now()
	tc := &tailcat.Client{Server: tailcat.Addr(st.Address), Key: k, Logf: quiet}
	defer tc.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws://127.0.0.1"+rpc.Path, &websocket.DialOptions{
		HTTPClient: httpVia(tc), Subprotocols: []string{"aven.v1", "aven.token." + st.Token},
	})
	if err != nil {
		return fmt.Errorf("dial rpc: %w", err)
	}
	ws.SetReadLimit(64 << 20)
	c := &conn{ws: ws}
	if _, err := c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}); err != nil {
		return err
	}
	fmt.Printf("first connect (tunnel + websocket + get_info): %v\n", time.Since(t0).Round(time.Millisecond))
	if pr, err := tc.DiscoPing(ctx); err == nil {
		fmt.Printf("path: endpoint=%q derp_region=%d latency=%.1fms\n", pr.Endpoint, pr.DERPRegionID, pr.LatencySeconds*1000)
	}

	var rtts []time.Duration
	for range *n {
		t := time.Now()
		if _, err := c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}); err != nil {
			return err
		}
		rtts = append(rtts, time.Since(t))
	}
	sort.Slice(rtts, func(i, j int) bool { return rtts[i] < rtts[j] })
	fmt.Printf("get_info rtt over %d: min %v p50 %v p90 %v max %v\n", *n,
		rtts[0].Round(10*time.Microsecond), rtts[len(rtts)/2].Round(10*time.Microsecond),
		rtts[len(rtts)*9/10].Round(10*time.Microsecond), rtts[len(rtts)-1].Round(10*time.Microsecond))

	// Terminal output throughput: a session that prints mb MiB and exits.
	home, _ := os.UserHomeDir()
	r, err := c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Cwd: home, Cols: 120, Rows: 40,
		Argv: []string{"sh", "-c", fmt.Sprintf("sleep 0.5; head -c %d /dev/zero | tr '\\0' 'x'; echo; echo tailcat-e2e-$((6*7))", *mb<<20)},
	}}})
	if err != nil {
		return fmt.Errorf("create session: %w", err)
	}
	sid := r.GetSession().GetId()
	id := c.send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: sid}}})
	var got int
	var tail []byte
	var first time.Time
	rctx, rcancel := context.WithTimeout(context.Background(), *limit)
	defer rcancel()
	for !bytes.Contains(tail, []byte("tailcat-e2e-42")) {
		f, err := c.next(rctx)
		if err != nil {
			return fmt.Errorf("after %d bytes in %v: %w", got, time.Since(first).Round(time.Millisecond), err)
		}
		if f.Id != id || f.GetSessionOutput() == nil {
			continue
		}
		d := f.GetSessionOutput().GetData()
		if first.IsZero() && len(d) > 0 {
			first = time.Now()
		}
		got += len(d)
		tail = append(tail, d...)
		if len(tail) > 64 {
			tail = tail[len(tail)-64:]
		}
	}
	el := time.Since(first)
	fmt.Printf("terminal output: %d bytes in %v = %.1f Mbit/s (saw the marker)\n", got, el.Round(time.Millisecond), float64(got)*8/el.Seconds()/1e6)
	c.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: sid, Forget: true}}})
	return nil
}
