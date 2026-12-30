package telegram

import (
	"context"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestTokenIsCheckedStoredAndNeverShown(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	if _, err := h.s.SetToken(ctx, "not a token"); err == nil || !strings.Contains(err.Error(), "not a bot token") {
		t.Fatalf("bad format: %v", err)
	}
	// A well-formed token Telegram does not know.
	if _, err := h.s.SetToken(ctx, "987654321:"+"AAHunknownunknownunknownunknown1234"); err == nil || !strings.Contains(err.Error(), "does not know this token") {
		t.Fatalf("unknown token: %v", err)
	}
	if h.toks.tok != "" {
		t.Fatal("stored a refused token")
	}
	st, err := h.s.SetToken(ctx, testToken)
	if err != nil {
		t.Fatal(err)
	}
	if !st.GetTokenSet() || st.GetBotUsername() != "devbox_bot" || !st.GetEnabled() || h.toks.tok != testToken {
		t.Fatalf("status %v", st)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
	b, _ := protojson.Marshal(h.s.Status(ctx))
	if strings.Contains(string(b), "AAHtest") || strings.Contains(h.logs.String(), "AAHtest") {
		t.Fatal("the token leaked into the status or the log")
	}
	// Removing it forgets the bot.
	st, err = h.s.SetToken(ctx, "")
	if err != nil || st.GetTokenSet() || st.GetBotUsername() != "" || h.toks.tok != "" {
		t.Fatalf("remove: %v %v", st, err)
	}
}

func TestAPIErrorsAreScrubbedAndRetryAfterIsHonoured(t *testing.T) {
	tg := newFakeTG(t)
	api := newAPI("http://127.0.0.1:1", testToken, nil)
	_, err := api.GetMe(context.Background())
	if err == nil || strings.Contains(err.Error(), "AAHtest") || !strings.Contains(err.Error(), "<token>") {
		t.Fatalf("network error not scrubbed: %v", err)
	}
	api = newAPI(tg.srv.URL, testToken, nil)
	tg.retryOnce = "sendMessage"
	start := time.Now()
	if _, err := api.SendMessage(context.Background(), htmlMessage(1, 0, "hi", nil)); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) < 900*time.Millisecond || len(tg.callsOf("sendMessage")) != 2 {
		t.Fatalf("429 not waited out: %v, %d calls", time.Since(start), len(tg.callsOf("sendMessage")))
	}
}

func TestSettingsCallsAreLocalOnly(t *testing.T) {
	h := newHarness(t)
	c := rpc.StartTest(t, h.srv)
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramToken{SetTelegramToken: &avenv1.SetTelegramTokenRequest{Token: testToken}}})
	if f.GetTelegramStatus().GetBotUsername() != "devbox_bot" {
		t.Fatalf("set token: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateTelegramPairing{CreateTelegramPairing: &avenv1.CreateTelegramPairingRequest{}}})
	p := f.GetTelegramPairing()
	if len(p.GetCode()) != 8 || p.GetLink() != "https://t.me/devbox_bot?start="+p.GetCode() {
		t.Fatalf("pairing: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelTelegramPairing{CancelTelegramPairing: &avenv1.CancelTelegramPairingRequest{Code: p.GetCode()}}})
	if f.GetOk() == nil || h.s.takePairing(p.GetCode()) {
		t.Fatalf("cancel: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, NotificationsOnly: true}}})
	if !f.GetTelegramStatus().GetNotificationsOnly() || f.GetTelegramStatus().GetNotificationsOff() {
		t.Fatalf("settings: %v", f)
	}
	// Notifications off, then a request without the field (an older
	// client) keeps them off.
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, NotificationsOnly: true, NotificationsOff: proto.Bool(true)}}})
	if !f.GetTelegramStatus().GetNotificationsOff() || !f.GetTelegramStatus().GetNotificationsOnly() {
		t.Fatalf("notifications off: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true}}})
	if !f.GetTelegramStatus().GetNotificationsOff() || f.GetTelegramStatus().GetNotificationsOnly() {
		t.Fatalf("unset kept: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, NotificationsOff: proto.Bool(false)}}})
	if f.GetTelegramStatus().GetNotificationsOff() {
		t.Fatalf("notifications on: %v", f)
	}
	// Agent replies: on by default, off on its own, kept by a request
	// without the field.
	if f.GetTelegramStatus().GetRepliesOff() {
		t.Fatalf("replies off by default: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, RepliesOff: proto.Bool(true)}}})
	if !f.GetTelegramStatus().GetRepliesOff() || f.GetTelegramStatus().GetNotificationsOff() {
		t.Fatalf("replies off: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, NotificationsOff: proto.Bool(true)}}})
	if !f.GetTelegramStatus().GetRepliesOff() || !f.GetTelegramStatus().GetNotificationsOff() {
		t.Fatalf("replies unset kept: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{Enabled: true, NotificationsOff: proto.Bool(false), RepliesOff: proto.Bool(false)}}})
	if f.GetTelegramStatus().GetRepliesOff() || f.GetTelegramStatus().GetNotificationsOff() {
		t.Fatalf("replies on: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UnpairTelegram{UnpairTelegram: &avenv1.UnpairTelegramRequest{UserId: 42}}})
	if f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unpair nobody: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTelegram{GetTelegram: &avenv1.GetTelegramRequest{}}})
	if !f.GetTelegramStatus().GetTokenSet() {
		t.Fatalf("get: %v", f)
	}
	// Telegram itself, or a paired phone, cannot change any of it.
	for _, call := range []*avenv1.ClientFrame{
		{Call: &avenv1.ClientFrame_GetTelegram{GetTelegram: &avenv1.GetTelegramRequest{}}},
		{Call: &avenv1.ClientFrame_SetTelegramToken{SetTelegramToken: &avenv1.SetTelegramTokenRequest{}}},
		{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{}}},
		{Call: &avenv1.ClientFrame_CreateTelegramPairing{CreateTelegramPairing: &avenv1.CreateTelegramPairingRequest{}}},
		{Call: &avenv1.ClientFrame_UnpairTelegram{UnpairTelegram: &avenv1.UnpairTelegramRequest{UserId: 42}}},
	} {
		if _, err := h.srv.CallAs(context.Background(), Origin, call); err == nil || err.Error() != "local only" {
			t.Fatalf("%T from Telegram: %v", call.Call, err)
		}
	}
	if h.toks.tok != testToken {
		t.Fatal("token changed")
	}
}

func TestPairingAndStrangers(t *testing.T) {
	h := newHarness(t)
	h.setup()
	events := h.bus.Subscribe(h.ctx)
	p, err := h.s.CreatePairing()
	if err != nil {
		t.Fatal(err)
	}
	// A stranger guessing gets nothing back.
	h.tg.push(Update{Message: privateMsg(stranger, "/start WRONGCOD")})
	h.tg.none("sendMessage", nil, "wrong code")
	h.tg.push(Update{Message: privateMsg(owner, "/start "+strings.ToLower(p.GetCode()))})
	h.tg.wait("sendMessage", textHas("Paired with Aven on <b>devbox</b>"))
	st := h.s.Status(context.Background())
	if st.GetUser().GetId() != 42 || st.GetUser().GetUsername() != "tien" || !st.GetPrivateChat() {
		t.Fatalf("status %v", st)
	}
	paired := false
	for !paired {
		select {
		case e := <-events:
			paired = e.GetTelegramUpdated().GetUser().GetId() == 42
		case <-time.After(3 * time.Second):
			t.Fatal("no telegram_updated event")
		}
	}
	// The code is used up; the stranger cannot pair with it.
	n := len(h.tg.callsOf("sendMessage"))
	h.tg.push(Update{Message: privateMsg(stranger, "/start "+p.GetCode())})
	// Nor talk to the bot, run commands or press buttons.
	h.tg.push(Update{Message: privateMsg(stranger, "/agents")})
	h.tg.push(Update{Message: privateMsg(stranger, "what is running?")})
	cb := h.s.callback(context.Background(), stranger.ID, "stop", "agt_x")
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "cq1", From: stranger, Data: cb, Message: &Message{MessageID: 5, Chat: Chat{ID: stranger.ID}}}})
	ans := h.tg.wait("answerCallbackQuery", func(c call) bool { return c.str("callback_query_id") == "cq1" })
	if ans.str("text") != "" {
		t.Fatalf("told the stranger something: %v", ans.p)
	}
	h.tg.none("sendMessage", func(call) bool { return len(h.tg.callsOf("sendMessage")) > n }, "stranger")
	if len(h.aven.snap().stopped) != 0 || len(h.asst.requests()) != 0 || h.s.Status(context.Background()).GetUser().GetId() != 42 {
		t.Fatal("a stranger got through")
	}
	if !strings.Contains(h.logs.String(), "not paired") {
		t.Fatal("strangers are not logged at debug")
	}
	// Unpair forgets the user.
	if err := h.s.Unpair(context.Background(), 41); err == nil {
		t.Fatal("unpaired someone else")
	}
	if err := h.s.Unpair(context.Background(), 42); err != nil || h.s.Status(context.Background()).GetUser() != nil {
		t.Fatalf("unpair: %v", err)
	}
}

func TestConflictStopsPolling(t *testing.T) {
	h := newHarness(t)
	h.setup()
	h.tg.mu.Lock()
	h.tg.conflict = true
	h.tg.mu.Unlock()
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_CONFLICT)
	st := h.s.Status(context.Background())
	if !strings.Contains(st.GetError(), "polled elsewhere") {
		t.Fatalf("error %q", st.GetError())
	}
	h.tg.mu.Lock()
	polls := h.tg.polls
	h.tg.mu.Unlock()
	time.Sleep(300 * time.Millisecond)
	h.tg.mu.Lock()
	again := h.tg.polls
	h.tg.conflict = false
	h.tg.mu.Unlock()
	if again != polls {
		t.Fatalf("kept polling after 409: %d -> %d", polls, again)
	}
	// Saving the settings again starts it.
	if _, err := h.s.SetSettings(context.Background(), true, false, nil, nil); err != nil {
		t.Fatal(err)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
}

func TestTopicsArePerProjectAndRecreated(t *testing.T) {
	h := newHarness(t)
	h.pair()
	h.bind()
	a := newAgent("agt_aaaaaaaa1111", "wt_auth", "ses_1")
	h.aven.setAgent(a)
	h.aven.tails["ses_1"] = "Do you want to proceed?\n❯ 1. Yes\n  2. No\n"
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Bash: rm -rf build")
	topic := h.tg.wait("createForumTopic", nil)
	if topic.num("chat_id") != groupID || topic.str("name") != "web" {
		t.Fatalf("topic %v", topic.p)
	}
	msg := h.tg.wait("sendMessage", textHas("Needs input"))
	if msg.num("message_thread_id") != 11 || strings.Contains(msg.str("text"), "<b>web</b>") {
		t.Fatalf("not in the project's topic: %v", msg.p)
	}
	if st := h.s.Status(context.Background()); st.GetGroup().GetTopics() != 1 || !st.GetGroup().GetForum() {
		t.Fatalf("group %v", st.GetGroup())
	}
	// The user deletes the topic: the next notice makes a new one.
	h.tg.mu.Lock()
	h.tg.gone[11] = true
	h.tg.mu.Unlock()
	time.Sleep(10 * time.Millisecond)
	h.s.notes.mu.Lock()
	h.s.notes.sent = map[string]sentNote{} // not an edit
	h.s.notes.mu.Unlock()
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_ERROR, "exit 1")
	h.tg.wait("sendMessage", func(c call) bool {
		return strings.Contains(c.str("text"), "<b>Failed</b>") && c.num("message_thread_id") == 12
	})
	if n := len(h.tg.callsOf("createForumTopic")); n != 2 {
		t.Fatalf("%d topics made", n)
	}
	// A message in the topic asks with the project as context.
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "ok"}}})
		return nil
	})
	h.tg.push(Update{Message: groupMsg(owner, 12, "how is it going?")})
	h.tg.wait("editMessageText", textHas("ok"))
	if got := h.asst.requests()[0].GetContext().GetProjectId(); got != "prj_web" {
		t.Fatalf("context project %q", got)
	}
}

func TestBindNeedsTopics(t *testing.T) {
	h := newHarness(t)
	h.pair()
	m := groupMsg(owner, 0, "/bind")
	m.Chat.IsForum = false
	h.tg.push(Update{Message: m})
	h.tg.wait("sendMessage", textHas("no topics"))
	if h.s.Status(context.Background()).GetGroup() != nil {
		t.Fatal("bound a group without topics")
	}
	// A stranger's /bind in a forum does nothing.
	h.tg.push(Update{Message: groupMsg(stranger, 0, "/bind")})
	time.Sleep(200 * time.Millisecond)
	if h.s.Status(context.Background()).GetGroup() != nil {
		t.Fatal("a stranger bound a group")
	}
}

func TestNoticeFormatScrubAndOptions(t *testing.T) {
	h := newHarness(t, func(o *Options) { o.OpenURL = func() string { return "http://100.64.0.5:7420/" } })
	h.pair()
	a := newAgent("agt_bbbbbbbb2222", "wt_auth", "ses_2")
	h.aven.setAgent(a)
	h.aven.tails["ses_2"] = "\x1b[1mexport API_TOKEN=sk-livesecretsecretsecret123\x1b[0m\r\n" +
		"curl -H 'Authorization: Bearer abcdefghijklmnop'\r\n" +
		"Do you want to make this edit to <main.go>?\r\n" +
		"\x1b[36m❯\x1b[0m 1. Yes\r\n" +
		"  2. Yes, and don't ask again this session (shift+tab)\r\n" +
		"  3. No, and tell Claude what to do differently (esc)\r\n"
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Edit main.go")
	msg := h.tg.wait("sendMessage", textHas("Needs input"))
	text := msg.str("text")
	for _, want := range []string{"<b>web</b>\n<b>Needs input</b> · claude-code · <code>auth-fix</code>", "Edit main.go", "<pre>", "&lt;main.go&gt;", "[redacted]", "Reply to this message"} {
		if !strings.Contains(text, want) {
			t.Errorf("notice lacks %q:\n%s", want, text)
		}
	}
	for _, leak := range []string{"sk-livesecret", "abcdefghijklmnop", "\x1b"} {
		if strings.Contains(text, leak) {
			t.Errorf("notice leaks %q", leak)
		}
	}
	// Telegram refused the bare-IP URL button: sent again without it.
	if msg.button("Open in Aven") != "" {
		t.Fatal("sent with the URL button")
	}
	for _, b := range []string{"1. Yes", "Show more"} {
		if msg.button(b) == "" {
			t.Errorf("no %q button: %v", b, msg.buttons())
		}
	}
	if len(msg.buttons()) != 4 { // three long options, one a row, then Show more
		t.Errorf("rows %v", msg.buttons())
	}

	// Option 2: types "2" (no Enter) as the Telegram origin.
	data := ""
	for _, row := range msg.buttons() {
		if strings.HasPrefix(row[0]["text"].(string), "2.") {
			data = row[0]["callback_data"].(string)
		}
	}
	sentMsg := &Message{MessageID: msg.num("message_id"), Chat: Chat{ID: owner.ID, Type: "private"}}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "s1", From: stranger, Data: data, Message: sentMsg}})
	h.tg.wait("answerCallbackQuery", func(c call) bool { return c.str("callback_query_id") == "s1" })
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "o1", From: owner, Data: data, Message: sentMsg}})
	h.tg.wait("answerCallbackQuery", func(c call) bool { return c.str("callback_query_id") == "o1" && c.str("text") == "Chose 2" })
	ws := h.aven.writesSnapshot()
	if len(ws) != 1 || ws[0].data != "2" || ws[0].session != "ses_2" || !ws[0].remote {
		t.Fatalf("writes %v", ws)
	}
	h.tg.wait("editMessageText", textHas("Chose <b>2. Yes, and don"))
	// Once it no longer waits, the button does nothing.
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "o2", From: owner, Data: data, Message: sentMsg}})
	h.tg.wait("answerCallbackQuery", func(c call) bool {
		return c.str("callback_query_id") == "o2" && strings.Contains(c.str("text"), "not waiting")
	})
	if len(h.aven.writesSnapshot()) != 1 {
		t.Fatal("typed into an agent that does not wait")
	}
}

func TestNoticesSettleAndEdit(t *testing.T) {
	h := newHarness(t, func(o *Options) { o.Settle = 150 * time.Millisecond })
	h.pair()
	a := newAgent("agt_cccccccc3333", "wt_main", "ses_3")
	h.aven.setAgent(a)
	h.aven.tails["ses_3"] = "line 1\nline 2\n"
	// A flap back to work within the settle time sends nothing.
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.tg.none("sendMessage", textHas("Needs input"), "flap")
	// Repeated updates of one state send one message.
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "q1")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "q2")
	first := h.tg.wait("sendMessage", textHas("Needs input"))
	if !strings.Contains(first.str("text"), "q2") || !strings.Contains(first.str("text"), "<b>api</b>") {
		t.Fatalf("notice %q", first.str("text"))
	}
	time.Sleep(200 * time.Millisecond)
	if n := len(h.tg.callsOf("sendMessage")); n != 2 { // Paired, then this
		t.Fatalf("%d messages", n)
	}
	// Finished within a minute: the message is edited.
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
	ed := h.tg.wait("editMessageText", textHas("<b>Finished</b>"))
	if ed.num("message_id") != 102 || !strings.Contains(ed.str("text"), "<blockquote expandable>line 1\nline 2</blockquote>") {
		t.Fatalf("edit %v", ed.p)
	}
	if n := len(h.tg.callsOf("sendMessage")); n != 2 {
		t.Fatalf("sent a new message instead: %d", n)
	}
	// Reply to it: typed into the agent as a submit, so the daemon that
	// owns the terminal writes the Enter on its own after a pause.
	h.tg.push(Update{Message: &Message{MessageID: 900, From: &owner, Chat: Chat{ID: owner.ID, Type: "private"}, Text: "run the tests",
		ReplyToMessage: &Message{MessageID: 102, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("sendMessage", textHas("Typed into the agent"))
	ws := h.aven.writesSnapshot()
	if len(ws) != 1 || ws[0].data != "run the tests\r" || !ws[0].submit || ws[0].session != "ses_3" {
		t.Fatalf("writes %v", ws)
	}
	if !ws[0].remote || !strings.Contains(h.logs.String(), "typed into agent") {
		t.Fatal("not as Telegram, or not audited")
	}
}

func TestCommands(t *testing.T) {
	h := newHarness(t)
	h.pair()
	a := newAgent("agt_dddddddd4444", "wt_auth", "ses_4")
	a.Status = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	h.aven.setAgent(a)
	h.aven.tails["ses_4"] = strings.Repeat("output line\n", 50)
	say := func(text string) { h.tg.push(Update{Message: privateMsg(owner, text)}) }

	say("/agents")
	h.tg.wait("sendMessage", func(c call) bool {
		return strings.Contains(c.str("text"), "<b>claude-code</b> · web / auth-fix · ") && strings.Contains(c.str("text"), "<code>d4444</code>\nNeeds input")
	})
	say("/worktrees web")
	h.tg.wait("sendMessage", textHas("<code>auth-fix</code> · 1 agent"))
	say("/read auth-fix 5")
	r := h.tg.wait("sendMessage", textHas("<pre>output line"))
	if strings.Count(r.str("text"), "output line") != 5 {
		t.Fatalf("read %q", r.str("text"))
	}
	say("/read nobody")
	h.tg.wait("sendMessage", textHas("no agent"))

	say("/stop d4444")
	card := h.tg.wait("sendMessage", textHas("Stop <b>claude-code</b>"))
	stop := card.button("Stop claude-code")
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "x", From: owner, Data: stop, Message: &Message{MessageID: 1, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("editMessageText", textHas("Stopped."))
	if len(h.aven.snap().stopped) != 1 || h.aven.snap().stopped[0] != "agt_dddddddd4444" {
		t.Fatalf("stopped %v", h.aven.snap().stopped)
	}

	say("/new web login-page Build the login page")
	card = h.tg.wait("sendMessage", textHas("<b>New worktree</b>"))
	if !strings.Contains(card.str("text"), "Build the login page") {
		t.Fatalf("card %q", card.str("text"))
	}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "y", From: owner, Data: card.button("Run"), Message: &Message{MessageID: 2, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("editMessageText", textHas("Done: worktree <code>login-page</code>"))
	if len(h.aven.snap().created) != 1 || h.aven.snap().created[0].GetProjectId() != "prj_web" || h.aven.snap().started[0].GetPrompt() != "Build the login page" {
		t.Fatalf("created %v started %v", h.aven.snap().created, h.aven.snap().started)
	}
	say("/help")
	h.tg.wait("sendMessage", textHas("/worktrees [project]"))
}

func TestAskStreamsWithThrottledEditsAndSplits(t *testing.T) {
	h := newHarness(t)
	h.pair()
	long := strings.Repeat("word ", 1200) // over one message
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Started{Started: &avenv1.AssistantStarted{Thread: &avenv1.AssistantThread{Id: "ath_1"}}}})
		for i := 0; i < 30; i++ {
			_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_TextDelta{TextDelta: "**two** agents <wait> "}})
			time.Sleep(10 * time.Millisecond)
		}
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "Two agents wait.\n\n" + long}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "which agents wait for me?")})
	h.tg.wait("sendMessage", func(c call) bool { return c.str("text") == "…" })
	h.tg.wait("editMessageText", textHas("Two agents wait."))
	edits := h.tg.callsOf("editMessageText")
	// 300 ms of deltas at most once per 100 ms, plus the final one.
	if len(edits) > 6 {
		t.Fatalf("%d edits", len(edits))
	}
	if !strings.Contains(edits[0].str("text"), "<b>two</b> agents &lt;wait&gt;") {
		t.Fatalf("not converted: %q", edits[0].str("text"))
	}
	cont := h.tg.wait("sendMessage", textHas("word word"))
	if n := len([]rune(cont.str("text"))); n > maxMessage {
		t.Fatalf("continuation is %d long", n)
	}
	for _, e := range h.tg.callsOf("editMessageText") {
		if len([]rune(e.str("text"))) > maxMessage {
			t.Fatal("an edit is over the limit")
		}
	}
	// The second message continues the same thread.
	h.tg.push(Update{Message: privateMsg(owner, "and now?")})
	deadline := time.Now().Add(3 * time.Second)
	for len(h.asst.requests()) < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if len(h.asst.requests()) != 2 || h.asst.requests()[1].GetThreadId() != "ath_1" || h.asst.requests()[0].GetThreadId() != "" {
		t.Fatalf("threads %v", h.asst.requests())
	}
}

func TestActionCardsRunAndDismiss(t *testing.T) {
	h := newHarness(t)
	h.pair()
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_TextDelta{TextDelta: "I can do that."}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{
			Id: "act_1", Tool: "start_agent", Title: "Start agent reviewer on auth-fix",
			ParamsJson: `{"worktree":"auth-fix","profile":"reviewer","prompt":"Review <it>"}`,
		}}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{Id: "act_2", Tool: "apply_theme", Title: "Use the dark theme"}}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "I can do that."}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "start the reviewer")})
	card := h.tg.wait("sendMessage", textHas("<b>Proposed:</b> Start agent reviewer"))
	for _, want := range []string{"on devbox", "prompt: <code>Review &lt;it&gt;</code>", "profile: <code>reviewer</code>", "worktree: <code>auth-fix</code>"} {
		if !strings.Contains(card.str("text"), want) {
			t.Errorf("card lacks %q: %s", want, card.str("text"))
		}
	}
	theme := h.tg.wait("sendMessage", textHas("Use the dark theme"))
	if len(theme.buttons()) != 0 {
		t.Fatal("a theme card has buttons")
	}
	run := card.button("Run")
	msg := &Message{MessageID: 7, Chat: Chat{ID: owner.ID}}
	// A stranger's press is ignored.
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "s", From: stranger, Data: run, Message: msg}})
	h.tg.wait("answerCallbackQuery", func(c call) bool { return c.str("callback_query_id") == "s" })
	time.Sleep(100 * time.Millisecond)
	if len(h.aven.snap().resolved) != 0 {
		t.Fatal("a stranger ran the action")
	}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "o", From: owner, Data: run, Message: msg}})
	h.tg.wait("editMessageText", textHas("Done."))
	sn := h.aven.snap()
	res := sn.resolved
	origin := sn.origins[len(sn.origins)-1]
	if len(res) != 1 || res[0].GetActionId() != "act_1" || !res[0].GetRun() || !origin.Remote || origin.DeviceID != "telegram" {
		t.Fatalf("resolved %v as %v", res, origin)
	}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "d", From: owner, Data: card.button("Dismiss"), Message: msg}})
	h.tg.wait("editMessageText", textHas("Dismissed."))
	if len(h.aven.snap().resolved) != 2 || h.aven.snap().resolved[1].GetRun() {
		t.Fatalf("dismiss %v", h.aven.snap().resolved)
	}
	if !strings.Contains(h.logs.String(), "ran assistant action") {
		t.Fatal("not audited")
	}
}

// The notice quotes the screen as the user sees it: Claude Code moves the
// cursor between words and redraws its prompt in place, which stripped
// bytes turn into run-together words and stale lines.
func TestNoticeQuotesTheRenderedScreen(t *testing.T) {
	h := newHarness(t)
	h.pair()
	a := newAgent("agt_ffffffff6666", "wt_auth", "ses_6")
	h.aven.setAgent(a)
	h.aven.mu.Lock()
	h.aven.render = true
	h.aven.tails["ses_6"] = "\x1b[2GRun\x1b[6Gthe\x1b[10Gtests?\r\n" +
		"\x1b[2G\x1b[36m❯\x1b[39m\x1b[4G1.\x1b[7GYes\r\n\x1b[4G2.\x1b[7GNo\r\n" +
		"\x1b[2Gold\x1b[6Gfooter\r\x1b[2K\x1b[2Gesc\x1b[6Gto\x1b[9Gcancel"
	h.aven.mu.Unlock()
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Bash: make test")
	msg := h.tg.wait("sendMessage", textHas("Needs input"))
	text := msg.str("text")
	if !strings.Contains(text, "<pre>Run the tests?\n ❯ 1. Yes\n   2. No\n esc to cancel</pre>") {
		t.Errorf("notice does not quote the screen:\n%s", text)
	}
	if strings.Contains(text, "footer") {
		t.Errorf("notice quotes a line drawn over:\n%s", text)
	}
	for _, b := range []string{"1. Yes", "2. No"} {
		if msg.button(b) == "" {
			t.Errorf("no %q button: %v", b, msg.buttons())
		}
	}
}

func TestNotificationsOnly(t *testing.T) {
	h := newHarness(t)
	h.pair()
	if _, err := h.s.SetSettings(context.Background(), true, true, nil, nil); err != nil {
		t.Fatal(err)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
	a := newAgent("agt_eeeeeeee5555", "wt_auth", "ses_5")
	h.aven.setAgent(a)
	h.aven.tails["ses_5"] = "❯ 1. Yes\n  2. No\n"
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "")
	n := h.tg.wait("sendMessage", textHas("Needs input"))
	if n.button("1. Yes") != "" || strings.Contains(n.str("text"), "Reply to this message") {
		t.Fatalf("offers input: %v", n.p)
	}
	if n.button("Show more") == "" {
		t.Fatal("no Show more")
	}
	h.tg.push(Update{Message: privateMsg(owner, "/stop eeee5555")})
	h.tg.wait("sendMessage", textHas("Notifications only: I don't take commands"))
	// The notice was message 102.
	h.tg.push(Update{Message: &Message{MessageID: 2, From: &owner, Chat: Chat{ID: owner.ID, Type: "private"}, Text: "yes",
		ReplyToMessage: &Message{MessageID: 102, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("sendMessage", textHas("replies are not typed"))
	// A button from before the switch does nothing either.
	cb := h.s.callback(context.Background(), owner.ID, "stop", a.Id)
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "n", From: owner, Data: cb, Message: &Message{MessageID: 3, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("answerCallbackQuery", func(c call) bool {
		return c.str("callback_query_id") == "n" && strings.Contains(c.str("text"), "Notifications only")
	})
	// Ask Aven answers, but its cards have no Run.
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{Id: "act_9", Tool: "stop_agent", Title: "Stop it", ParamsJson: `{}`}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "stop it")})
	card := h.tg.wait("sendMessage", textHas("Stop it"))
	if len(card.buttons()) != 0 {
		t.Fatal("card has buttons")
	}
	if len(h.aven.writesSnapshot()) != 0 || len(h.aven.snap().stopped) != 0 {
		t.Fatal("acted in notifications-only mode")
	}
}

func TestNotificationsOff(t *testing.T) {
	h := newHarness(t, func(o *Options) { o.Settle = 50 * time.Millisecond })
	h.pair()
	a := newAgent("agt_ffffffff6666", "wt_main", "ses_6")
	h.aven.setAgent(a)
	h.aven.tails["ses_6"] = "line\n"
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "q")
	h.tg.wait("sendMessage", textHas("Needs input"))

	off := true
	st, err := h.s.SetSettings(context.Background(), true, false, &off, nil)
	if err != nil || !st.GetNotificationsOff() || st.GetState() != avenv1.TelegramState_TELEGRAM_STATE_RUNNING {
		t.Fatalf("off: %v %v", st, err)
	}
	// Within the edit window: no edit of the earlier notice, no new one.
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.agentState(a, avenv1.AgentStatus_AGENT_STATUS_ERROR, "boom")
	h.tg.none("editMessageText", nil, "notices off")
	h.tg.none("sendMessage", textHas("Failed"), "notices off")
	// The bot still answers, and says notices are off.
	h.tg.push(Update{Message: privateMsg(owner, "/help")})
	h.tg.wait("sendMessage", textHas("Notifications are off"))
	h.tg.push(Update{Message: privateMsg(owner, "/agents")})
	h.tg.wait("sendMessage", textHas("f6666"))

	// It survives a restart.
	h.stop()
	time.Sleep(50 * time.Millisecond)
	h.start()
	if !h.s.Status(context.Background()).GetNotificationsOff() {
		t.Fatal("notifications_off lost on restart")
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)

	// With notifications only too, the bot says it sends nothing.
	if _, err := h.s.SetSettings(context.Background(), true, true, nil, nil); err != nil {
		t.Fatal(err)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
	h.tg.push(Update{Message: privateMsg(owner, "/help")})
	h.tg.wait("sendMessage", textHas("I send nothing"))

	// On again: notices are sent.
	on := false
	if _, err := h.s.SetSettings(context.Background(), true, false, &on, nil); err != nil {
		t.Fatal(err)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
	b := newAgent("agt_gggggggg7777", "wt_main", "ses_7")
	h.aven.setAgent(b)
	h.aven.tails["ses_7"] = "line\n"
	h.agentState(b, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	h.agentState(b, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "again")
	h.tg.wait("sendMessage", textHas("again"))
}

func TestInboundRateLimit(t *testing.T) {
	h := newHarness(t, func(o *Options) { o.InboundPerMinute = 3 })
	h.pair()
	for i := 0; i < 6; i++ {
		h.tg.push(Update{Message: privateMsg(owner, "/help")})
	}
	h.tg.wait("sendMessage", textHas("Too many messages"))
	time.Sleep(200 * time.Millisecond)
	if n := len(h.tg.callsOf("sendMessage")); n != 1+3+1 {
		t.Fatalf("%d messages", n)
	}
}

func TestStateSurvivesRestart(t *testing.T) {
	h := newHarness(t)
	h.pair()
	h.stop()
	time.Sleep(50 * time.Millisecond)
	h.start()
	st := h.s.Status(context.Background())
	if st.GetUser().GetId() != 42 || st.GetBotUsername() != "devbox_bot" {
		t.Fatalf("after restart: %v", st)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
}

func TestMentions(t *testing.T) {
	got := mentions("why is @agent 1a2b3 stuck on @pr #41, see @file src/a.go and @worktree auth-fix. Again @agent 1a2b3; mail me@agent x")
	want := []string{"agent|1a2b3||1a2b3", "pr|#41||#41", "file||src/a.go|src/a.go", "worktree|auth-fix||auth-fix"}
	var have []string
	for _, r := range got {
		have = append(have, r.GetKind()+"|"+r.GetId()+"|"+r.GetPath()+"|"+r.GetLabel())
	}
	if strings.Join(have, " ") != strings.Join(want, " ") {
		t.Errorf("mentions:\n got %v\nwant %v", have, want)
	}
	if mentions("@pr 7")[0].GetId() != "#7" || len(mentions("no mentions @here")) != 0 || len(mentions("@agent")) != 0 {
		t.Error("edge cases")
	}
	if n := refNotes([]*avenv1.AssistantReference{{Kind: "file", Label: "a.go", Note: "trimmed: first 24 KiB of 30 KiB"}, {Kind: "pr", Label: "#1"}}); n != "@file a.go: trimmed: first 24 KiB of 30 KiB" {
		t.Errorf("notes %q", n)
	}
}

func TestAskSendsMentionsAsReferences(t *testing.T) {
	h := newHarness(t)
	h.pair()
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		refs := []*avenv1.AssistantReference{{Kind: "agent", Label: "1a2b3"}, {Kind: "file", Label: "big.go", Note: "could not attach: no worktree for this file"}}
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Started{Started: &avenv1.AssistantStarted{Thread: &avenv1.AssistantThread{Id: "ath_1"}, UserMessage: &avenv1.AssistantMessage{References: refs}}}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "Looked."}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "what is @agent 1a2b3 doing with @file big.go?")})
	h.tg.wait("editMessageText", textHas("Attached: @file big.go: could not attach: no worktree for this file."))
	reqs := h.asst.requests()
	if len(reqs) != 1 || len(reqs[0].GetReferences()) != 2 || reqs[0].GetReferences()[0].GetId() != "1a2b3" || reqs[0].GetReferences()[1].GetPath() != "big.go" {
		t.Fatalf("requests %v", reqs)
	}
}

func TestNoticeKindDrops(t *testing.T) {
	W, I, D, E, N := avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_DONE,
		avenv1.AgentStatus_AGENT_STATUS_ERROR, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	cases := []struct {
		name     string
		prev     avenv1.AgentStatus
		a        *avenv1.Agent
		wantKind string
	}{
		{"turn finished", W, &avenv1.Agent{Status: I}, noticeIdle},
		{"interrupted by the user", W, &avenv1.Agent{Status: I, StatusDetail: agents.InterruptedDetail}, ""},
		{"exit while working", W, &avenv1.Agent{Status: D}, noticeDone},
		{"exit after a finished turn", I, &avenv1.Agent{Status: D}, ""},
		{"stopped on purpose", W, &avenv1.Agent{Status: D, EndedOnPurpose: true}, ""},
		{"closed on purpose", W, &avenv1.Agent{Status: E, EndedOnPurpose: true}, ""},
		{"child finished", W, &avenv1.Agent{Status: I, ParentAgentId: "agt_p"}, ""},
		{"child exited", W, &avenv1.Agent{Status: D, ParentAgentId: "agt_p"}, ""},
		{"child needs input", W, &avenv1.Agent{Status: N, ParentAgentId: "agt_p"}, noticeInput},
		{"child failed", W, &avenv1.Agent{Status: E, ParentAgentId: "agt_p"}, noticeError},
	}
	for _, c := range cases {
		if got := noticeKind(c.prev, c.a); got != c.wantKind {
			t.Errorf("%s: %q, want %q", c.name, got, c.wantKind)
		}
	}
}

func TestNoticeFormatTitleAndReply(t *testing.T) {
	a := &avenv1.Agent{Kind: "claude-code", Title: "Fix the login redirect loop", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE,
		StatusDetail: "Fixed the loop: the cookie path was wrong.", LastMessage: "Fixed the loop: the cookie path was wrong. Added a test."}
	got := formatNotice(a, "auth-fix", noticeIdle, "screen text", false)
	want := "<b>Finished</b> · Fix the login redirect loop · <code>auth-fix</code>\nFixed the loop: the cookie path was wrong.\n" +
		"<blockquote expandable>Fixed the loop: the cookie path was wrong. Added a test.</blockquote>"
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
	// A reply that is all in its first sentence is not quoted again; no title: the kind.
	a.Title, a.LastMessage = "", a.StatusDetail
	if got = formatNotice(a, "auth-fix", noticeIdle, "screen text", false); got != "<b>Finished</b> · claude-code · <code>auth-fix</code>\nFixed the loop: the cookie path was wrong." {
		t.Fatalf("got %s", got)
	}
	// With no worktree: an instant session, or a bot when it runs from a template.
	a.Instant = true
	if got = formatNotice(a, "", noticeIdle, "", false); !strings.Contains(got, "<code>instant session</code>") {
		t.Fatalf("got %s", got)
	}
	a.Profile = "helper"
	if got = formatNotice(a, "", noticeIdle, "", false); !strings.HasPrefix(got, "<b>Finished</b> · helper · <code>bot</code>") {
		t.Fatalf("got %s", got)
	}
}

func TestFormatAgentList(t *testing.T) {
	now := time.UnixMilli(10_000_000_000)
	at := func(ago time.Duration) int64 { return now.Add(-ago).UnixMilli() }
	S := func(st avenv1.AgentStatus, id string, ago time.Duration, more func(*avenv1.Agent)) *avenv1.Agent {
		a := &avenv1.Agent{Id: "agt_" + id, Kind: "claude-code", WorktreeId: "wt", Status: st, UpdatedAtUnixMs: at(ago)}
		if more != nil {
			more(a)
		}
		return a
	}
	where := func(*avenv1.Agent) string { return "aven / master" }
	agents := []*avenv1.Agent{
		S(avenv1.AgentStatus_AGENT_STATUS_IDLE, "idle1", time.Minute, func(a *avenv1.Agent) {
			a.Title, a.StatusDetail = "Fix the login redirect loop", "Fixed the loop: the cookie path was wrong."
		}),
		S(avenv1.AgentStatus_AGENT_STATUS_WORKING, "work1", 2*time.Minute, func(a *avenv1.Agent) { a.Title = "Coordinator" }),
		// Its workers fold into it.
		S(avenv1.AgentStatus_AGENT_STATUS_WORKING, "child1", time.Minute, func(a *avenv1.Agent) { a.ParentAgentId = "agt_work1" }),
		S(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "child2", time.Minute, func(a *avenv1.Agent) { a.ParentAgentId = "agt_work1" }),
		S(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "ask1", 5*time.Minute, func(a *avenv1.Agent) {
			a.Title, a.StatusDetail = "Notifications <b>", "Allow Bash: pnpm test --filter auth"
		}),
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "done1", time.Hour, func(a *avenv1.Agent) { a.Title, a.StatusDetail = "Bump deps", "All green." }),
		// Not listed: stopped on purpose, finished long ago.
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "stop1", time.Minute, func(a *avenv1.Agent) { a.EndedOnPurpose = true }),
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "old1", 10*time.Hour, nil),
	}
	got := strings.Join(formatAgentList(agents, where, now), "\n")
	want := strings.Join([]string{
		"<b>Notifications &lt;b&gt;</b> · aven / master · 5m <code>ask1</code>\nNeeds input: Allow Bash: pnpm test --filter auth\n",
		"<b>Coordinator</b> · aven / master · 2m <code>work1</code>\nWorking · <i>+2 sessions it opened</i>\n",
		"<b>Fix the login redirect loop</b> · aven / master · 1m <code>idle1</code>\nIdle: Fixed the loop: the cookie path was wrong.\n",
		"<b>Bump deps</b> · aven / master · 1h <code>done1</code>\nFinished: All green.\n",
	}, "\n")
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}

	// A child whose parent is gone stands alone; nothing running says so.
	alone := []*avenv1.Agent{
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "kid", time.Hour, func(a *avenv1.Agent) { a.ParentAgentId = "agt_gone"; a.Title = "Helper" }),
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "d2", 3*time.Hour, nil),
		S(avenv1.AgentStatus_AGENT_STATUS_DONE, "d3", 12*time.Hour, nil),
	}
	lines := formatAgentList(alone, where, now)
	if lines[0] != "Nothing running. 2 finished today." || len(lines) != 3 || !strings.HasPrefix(lines[1], "<b>Helper</b>") {
		t.Fatalf("got %q", lines)
	}
	if got := formatAgentList(nil, where, now); len(got) != 1 || got[0] != "Nothing running." {
		t.Fatalf("empty: %q", got)
	}
}

// A page the assistant wants to open: Allow, Always allow <host> and
// Dismiss; a blocked fetch says why, with no buttons.
func TestFetchCard(t *testing.T) {
	h := newHarness(t)
	h.pair()
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{
			Id: "act_fetch1", Tool: "web_fetch", Title: "Open docs.example.com/install?", Status: avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_PENDING,
			ParamsJson: `{"url":"https://docs.example.com/install?os=linux&a=<b>","host":"docs.example.com","reason":"the install steps"}`,
		}}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{
			Id: "act_fetch2", Tool: "web_fetch", Title: "Blocked: 169.254.169.254/latest", Status: avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED,
			ParamsJson: `{"url":"http://169.254.169.254/latest","host":"169.254.169.254"}`, Error: "Blocked without asking: it points at a private or local address (169.254.169.254).",
		}}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "Waiting for you."}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "how do I install it?")})
	card := h.tg.wait("sendMessage", textHas("<b>Open docs.example.com/install?</b>"))
	for _, want := range []string{"https://docs.example.com/install?os=linux&amp;a=&lt;b&gt;", "Why: the install steps", "Nothing opens until you allow it"} {
		if !strings.Contains(card.str("text"), want) {
			t.Errorf("card lacks %q: %s", want, card.str("text"))
		}
	}
	var labels []string
	for _, row := range card.buttons() {
		for _, b := range row {
			labels = append(labels, b["text"].(string))
		}
	}
	if strings.Join(labels, "|") != "Allow|Always allow docs.example.com|Dismiss" {
		t.Errorf("buttons %v", labels)
	}
	blocked := h.tg.wait("sendMessage", textHas("<b>Blocked: 169.254.169.254/latest</b>"))
	if len(blocked.buttons()) != 0 || !strings.Contains(blocked.str("text"), "private or local address") {
		t.Errorf("blocked card %s %v", blocked.str("text"), blocked.buttons())
	}
	msg := &Message{MessageID: 7, Chat: Chat{ID: owner.ID}}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "o", From: owner, Data: card.button("Always allow docs.example.com"), Message: msg}})
	h.tg.wait("editMessageText", textHas("docs.example.com opens without asking from now on."))
	res := h.aven.snap().resolved
	if len(res) != 1 || res[0].GetActionId() != "act_fetch1" || !res[0].GetRun() || !res[0].GetAlwaysAllow() {
		t.Fatalf("resolved %v", res)
	}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "d", From: owner, Data: card.button("Dismiss"), Message: msg}})
	h.tg.wait("editMessageText", textHas("Dismissed. The page was not opened."))
	if res := h.aven.snap().resolved; len(res) != 2 || res[1].GetRun() || res[1].GetAlwaysAllow() {
		t.Fatalf("dismiss %v", res)
	}
}
