package agentcli_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
	"github.com/tiennt235/aven/daemon/internal/telegram"
)

const cliToken = "123456789:" + "AAHcliTOKENcliTOKENcliTOKENcli12345"

// botAPI is a minimal Bot API: getMe, and getUpdates serving the updates
// pushed so far.
type botAPI struct {
	mu      sync.Mutex
	updates []map[string]any
	sent    []string
}

func (b *botAPI) push(u map[string]any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	u["update_id"] = len(b.updates) + 1
	b.updates = append(b.updates, u)
}

func (b *botAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.URL.Path, "/bot"+cliToken+"/") {
		w.WriteHeader(401)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error_code": 401, "description": "Unauthorized"})
		return
	}
	var p map[string]any
	_ = json.NewDecoder(r.Body).Decode(&p)
	ok := func(v any) { _ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": v}) }
	switch strings.TrimPrefix(r.URL.Path, "/bot"+cliToken+"/") {
	case "getMe":
		ok(map[string]any{"id": 123456789, "is_bot": true, "first_name": "Box", "username": "box_bot"})
	case "getUpdates":
		time.Sleep(20 * time.Millisecond)
		off := int(p["offset"].(float64))
		b.mu.Lock()
		var out []map[string]any
		for _, u := range b.updates {
			if u["update_id"].(int) >= off {
				out = append(out, u)
			}
		}
		b.mu.Unlock()
		if out == nil {
			out = []map[string]any{}
		}
		ok(out)
	case "sendMessage":
		b.mu.Lock()
		b.sent = append(b.sent, p["text"].(string))
		b.mu.Unlock()
		ok(map[string]any{"message_id": 1, "chat": map[string]any{"id": p["chat_id"]}})
	default:
		ok(true)
	}
}

type tgDaemon struct {
	sock string
	bot  *botAPI
	tok  string
}

func startTelegram(t *testing.T) *tgDaemon {
	t.Helper()
	bot := &botAPI{}
	hs := httptest.NewServer(bot)
	t.Cleanup(hs.Close)
	sock := rpc.TestSocket(t)
	srv := rpc.NewTestServer(t)
	bus := events.New()
	bus.Register(srv)
	svc, err := telegram.New(context.Background(), store.OpenTest(t), telegram.Options{
		APIBase: hs.URL, Tokens: telegram.FileTokens(t.TempDir() + "/token"), Events: bus, PollTimeout: time.Second, Hostname: "box",
	})
	if err != nil {
		t.Fatal(err)
	}
	svc.Register(srv)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { svc.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	rpc.StartTestAt(t, srv, sock)
	return &tgDaemon{sock: sock, bot: bot}
}

func (d *tgDaemon) aven(ctx context.Context, tty bool, stdin string, args ...string) (int, string, string) {
	var out, errb syncBuf
	code := agentcli.Run(ctx, args, agentcli.Env{
		Socket: d.sock, SessionID: "ses_1", Stdout: &out, Stderr: &errb,
		Stdin: strings.NewReader(stdin), StdinTTY: func() bool { return tty },
		ReadSecret: func(string) (string, error) { return d.tok, nil },
	})
	return code, out.String(), errb.String()
}

func TestTelegramCLI(t *testing.T) {
	d := startTelegram(t)
	ctx := context.Background()
	code, out, _ := d.aven(ctx, false, "", "telegram", "status")
	if code != 0 || !strings.Contains(out, "no bot set up") {
		t.Fatalf("status: %d %q", code, out)
	}
	// Agents (no terminal) cannot set it up, pair or unpair.
	for _, args := range [][]string{{"setup"}, {"pair"}, {"unpair", "1"}, {"enable"}} {
		code, _, errs := d.aven(ctx, false, "", append([]string{"telegram"}, args...)...)
		if code == 0 || !strings.Contains(errs, "needs an interactive terminal") {
			t.Fatalf("%v without a TTY: %d %q", args, code, errs)
		}
	}
	d.tok = "999:short"
	if code, _, errs := d.aven(ctx, true, "", "telegram", "setup"); code == 0 || !strings.Contains(errs, "not a bot token") {
		t.Fatalf("bad token: %d %q", code, errs)
	}
	d.tok = cliToken
	code, out, errs := d.aven(ctx, true, "", "telegram", "setup")
	if code != 0 || !strings.Contains(out, "Bot:      @box_bot (token in the file)") || !strings.Contains(out, "aven telegram pair") {
		t.Fatalf("setup: %d %q %q", code, out, errs)
	}
	if strings.Contains(out+errs, "AAHcli") {
		t.Fatal("printed the token")
	}

	// pair waits for /start <code>.
	var pairOut syncBuf
	res := make(chan int, 1)
	go func() {
		res <- agentcli.Run(ctx, []string{"telegram", "pair"}, agentcli.Env{Socket: d.sock, Stdout: &pairOut, Stderr: &pairOut, StdinTTY: func() bool { return true }})
	}()
	re := regexp.MustCompile(`/start ([A-Z0-9]{8})`)
	var codeStr string
	for i := 0; i < 300 && codeStr == ""; i++ {
		if m := re.FindStringSubmatch(pairOut.String()); m != nil {
			codeStr = m[1]
		}
		time.Sleep(10 * time.Millisecond)
	}
	if codeStr == "" || !strings.Contains(pairOut.String(), "https://t.me/box_bot?start="+codeStr) {
		t.Fatalf("pair output %q", pairOut.String())
	}
	d.bot.push(map[string]any{"message": map[string]any{"message_id": 1, "text": "/start " + codeStr,
		"from": map[string]any{"id": 42, "first_name": "Tien", "username": "tien"}, "chat": map[string]any{"id": 42, "type": "private"}}})
	select {
	case c := <-res:
		if c != 0 || !strings.Contains(pairOut.String(), "Paired Tien (id 42)") {
			t.Fatalf("pair: %d %q", c, pairOut.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("pair did not finish: %q", pairOut.String())
	}

	code, out, _ = d.aven(ctx, false, "", "telegram", "disable")
	if code != 0 || !strings.Contains(out, "State:    off") {
		t.Fatalf("disable: %d %q", code, out)
	}
	code, out, _ = d.aven(ctx, true, "", "telegram", "enable", "--notifications-only")
	if code != 0 || !strings.Contains(out, "notifications only") {
		t.Fatalf("enable: %d %q", code, out)
	}
	// Notifications off keeps the bot and its mode; on needs a terminal.
	code, out, _ = d.aven(ctx, false, "", "telegram", "notifications", "off")
	if code != 0 || !strings.Contains(out, "Notifications: off (with notifications only, the bot sends nothing)") || !strings.Contains(out, "State:    on, notifications only") {
		t.Fatalf("notifications off: %d %q", code, out)
	}
	if code, _, errs := d.aven(ctx, false, "", "telegram", "notifications", "on"); code == 0 || !strings.Contains(errs, "needs an interactive terminal") {
		t.Fatalf("notifications on without a TTY: %d %q", code, errs)
	}
	if code, _, _ := d.aven(ctx, true, "", "telegram", "notifications", "maybe"); code == 0 {
		t.Fatal("notifications maybe accepted")
	}
	code, out, _ = d.aven(ctx, true, "", "telegram", "notifications", "on")
	if code != 0 || !strings.Contains(out, "Notifications: on") {
		t.Fatalf("notifications on: %d %q", code, out)
	}
	// Agent replies: on by default, off and on on their own.
	if !strings.Contains(out, "Agent replies: on") {
		t.Fatalf("replies default: %q", out)
	}
	code, out, _ = d.aven(ctx, false, "", "telegram", "replies", "off")
	if code != 0 || !strings.Contains(out, "Agent replies: off") || !strings.Contains(out, "Notifications: on") {
		t.Fatalf("replies off: %d %q", code, out)
	}
	if code, _, errs := d.aven(ctx, false, "", "telegram", "replies", "on"); code == 0 || !strings.Contains(errs, "needs an interactive terminal") {
		t.Fatalf("replies on without a TTY: %d %q", code, errs)
	}
	if code, _, _ := d.aven(ctx, true, "", "telegram", "replies", "maybe"); code == 0 {
		t.Fatal("replies maybe accepted")
	}
	code, out, _ = d.aven(ctx, true, "", "telegram", "replies", "on")
	if code != 0 || !strings.Contains(out, "Agent replies: on") {
		t.Fatalf("replies on: %d %q", code, out)
	}
	if code, _, errs := d.aven(ctx, true, "n\n", "telegram", "unpair", "@tien"); code == 0 || !strings.Contains(errs, "not unpaired") {
		t.Fatalf("unpair declined: %d %q", code, errs)
	}
	code, out, _ = d.aven(ctx, true, "", "telegram", "unpair", "@tien", "--yes")
	if code != 0 || !strings.Contains(out, "Unpaired Tien") {
		t.Fatalf("unpair: %d %q", code, out)
	}
	code, out, _ = d.aven(ctx, false, "", "telegram", "status", "--json")
	var st map[string]any
	if code != 0 || json.Unmarshal([]byte(out), &st) != nil || st["botUsername"] != "box_bot" || st["user"] != nil {
		t.Fatalf("status json: %d %q", code, out)
	}
}
