package agentcli

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/term"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The Telegram bridge from a shell on the machine (docs/telegram.md): the
// same local-only calls as Settings › Telegram, for a remote without an
// Aven window. setup, pair, unpair and enable want a terminal on stdin, so
// an agent's tool call cannot run them; the daemon logs who ran each.

// readSecretTTY reads a line from the terminal on stdin without echo.
func readSecretTTY(prompt string, out io.Writer) (string, error) {
	fmt.Fprint(out, prompt)
	b, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Fprintln(out)
	return strings.TrimSpace(string(b)), err
}

func (r *runner) telegram(ctx context.Context, sub string, args []string) (int, error) {
	code, err := r.telegramCmd(ctx, sub, args)
	var de *dialError
	if errors.As(err, &de) {
		err = fmt.Errorf("%w\nNo Aven daemon runs on this machine for this user, and aven telegram never starts one: connect to this machine from the Aven app once (that starts avend in the background), then run this again", err)
	}
	return code, err
}

func (r *runner) requireTTYTelegram(cmd string) error {
	if r.stdinTTY() {
		return nil
	}
	return fmt.Errorf("aven telegram %s needs an interactive terminal (stdin is not a TTY): run it yourself in a terminal on this machine; agents cannot set up, pair or unpair Telegram", cmd)
}

func (r *runner) telegramCmd(ctx context.Context, sub string, args []string) (int, error) {
	fs := flag.NewFlagSet("telegram "+sub, flag.ContinueOnError)
	switch sub {
	case "status":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		st, err := r.telegramStatus(ctx)
		if err != nil {
			return 1, err
		}
		return 0, r.print(st, func(w io.Writer) { printTelegram(w, st) })
	case "setup":
		notif := fs.Bool("notifications-only", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if err := r.requireTTYTelegram("setup"); err != nil {
			return 1, err
		}
		return 0, r.telegramSetup(ctx, *notif)
	case "pair":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if err := r.requireTTYTelegram("pair"); err != nil {
			return 1, err
		}
		return r.telegramPair(ctx)
	case "unpair":
		yes := fs.Bool("yes", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "user (id, @username or name)")
		if err != nil {
			return 1, err
		}
		if err := r.requireTTYTelegram("unpair"); err != nil {
			return 1, err
		}
		return 0, r.telegramUnpair(ctx, sel, *yes)
	case "enable", "disable":
		notif := fs.Bool("notifications-only", false, "")
		full := fs.Bool("full", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if sub == "enable" {
			if err := r.requireTTYTelegram("enable"); err != nil {
				return 1, err
			}
		}
		st, err := r.telegramStatus(ctx)
		if err != nil {
			return 1, err
		}
		only := st.GetNotificationsOnly()
		if *notif {
			only = true
		}
		if *full {
			only = false
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{
			Enabled: sub == "enable", NotificationsOnly: only, Actor: r.actor(),
		}}})
		if err != nil {
			return 1, err
		}
		st = f.GetTelegramStatus()
		return 0, r.print(st, func(w io.Writer) { printTelegram(w, st) })
	case "notifications", "replies":
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		v, err := one(pos, "on or off")
		if err != nil {
			return 1, err
		}
		if v != "on" && v != "off" {
			return 1, &usageError{fmt.Sprintf("aven telegram %s: want on or off, not %q", sub, v)}
		}
		// Turning them on sends more to Telegram: a person's call, as enable.
		if v == "on" {
			if err := r.requireTTYTelegram(sub + " on"); err != nil {
				return 1, err
			}
		}
		st, err := r.telegramStatus(ctx)
		if err != nil {
			return 1, err
		}
		if !st.GetTokenSet() {
			return 1, errors.New("no bot set up: run `aven telegram setup` first")
		}
		req := &avenv1.SetTelegramSettingsRequest{Enabled: st.GetEnabled(), NotificationsOnly: st.GetNotificationsOnly(), Actor: r.actor()}
		if sub == "replies" {
			req.RepliesOff = proto.Bool(v == "off")
		} else {
			req.NotificationsOff = proto.Bool(v == "off")
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: req}})
		if err != nil {
			return 1, err
		}
		st = f.GetTelegramStatus()
		return 0, r.print(st, func(w io.Writer) { printTelegram(w, st) })
	}
	return 1, &usageError{fmt.Sprintf("unknown command telegram %q", sub)}
}

func (r *runner) telegramStatus(ctx context.Context) (*avenv1.TelegramStatus, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTelegram{GetTelegram: &avenv1.GetTelegramRequest{}}})
	if err != nil {
		return nil, err
	}
	return f.GetTelegramStatus(), nil
}

func telegramState(st *avenv1.TelegramStatus) string {
	switch st.GetState() {
	case avenv1.TelegramState_TELEGRAM_STATE_RUNNING:
		if st.GetError() != "" {
			return "on, retrying"
		}
		return "on"
	case avenv1.TelegramState_TELEGRAM_STATE_CONFLICT:
		return "stopped: polled elsewhere"
	case avenv1.TelegramState_TELEGRAM_STATE_ERROR:
		return "stopped: error"
	}
	return "off"
}

func printTelegram(w io.Writer, st *avenv1.TelegramStatus) {
	if !st.GetTokenSet() {
		fmt.Fprintln(w, "Telegram: no bot set up. Run `aven telegram setup` with a token from @BotFather.")
		return
	}
	fmt.Fprintf(w, "Bot:      @%s (token in the %s)\n", st.GetBotUsername(), orDash(st.GetTokenStorage()))
	mode := "full"
	if st.GetNotificationsOnly() {
		mode = "notifications only"
	}
	fmt.Fprintf(w, "State:    %s, %s\n", telegramState(st), mode)
	if e := st.GetError(); e != "" {
		fmt.Fprintf(w, "Error:    %s\n", oneLine(e))
	}
	switch {
	case !st.GetNotificationsOff():
		fmt.Fprintln(w, "Notifications: on")
	case st.GetNotificationsOnly():
		fmt.Fprintln(w, "Notifications: off (with notifications only, the bot sends nothing)")
	default:
		fmt.Fprintln(w, "Notifications: off (the bot still answers)")
	}
	switch {
	case st.GetRepliesOff():
		fmt.Fprintln(w, "Agent replies: off")
	case st.GetNotificationsOnly():
		fmt.Fprintln(w, "Agent replies: on (none while notifications only: nothing is typed into agents)")
	default:
		fmt.Fprintln(w, "Agent replies: on (an agent typed into from Telegram answers in that chat)")
	}
	if u := st.GetUser(); u != nil {
		name := oneLine(u.GetName())
		if u.GetUsername() != "" {
			name += " (@" + oneLine(u.GetUsername()) + ")"
		}
		fmt.Fprintf(w, "Paired:   %s, id %d\n", name, u.GetId())
	} else {
		fmt.Fprintln(w, "Paired:   nobody. Run `aven telegram pair`.")
	}
	if g := st.GetGroup(); g != nil {
		fmt.Fprintf(w, "Group:    %s, %d project topic%s\n", oneLine(g.GetTitle()), g.GetTopics(), map[bool]string{true: "", false: "s"}[g.GetTopics() == 1])
	} else if st.GetUser() != nil {
		fmt.Fprintln(w, "Group:    none (messages go to the private chat; /bind in a group with topics)")
	}
	fmt.Fprintln(w, "Telegram bot messages are not end-to-end encrypted.")
}

func (r *runner) telegramSetup(ctx context.Context, notifOnly bool) error {
	read := r.env.ReadSecret
	if read == nil {
		read = func(p string) (string, error) { return readSecretTTY(p, r.env.Stderr) }
	}
	fmt.Fprintln(r.env.Stderr, "Make a bot with @BotFather in Telegram (/newbot), one bot per machine, and copy its token.")
	tok, err := read("Bot token (not shown): ")
	if err != nil {
		return err
	}
	if tok == "" {
		return errors.New("no token given; nothing changed")
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramToken{SetTelegramToken: &avenv1.SetTelegramTokenRequest{Token: tok, Actor: r.actor()}}})
	if err != nil {
		return err
	}
	st := f.GetTelegramStatus()
	if notifOnly != st.GetNotificationsOnly() {
		f, err = r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTelegramSettings{SetTelegramSettings: &avenv1.SetTelegramSettingsRequest{
			Enabled: true, NotificationsOnly: notifOnly, Actor: r.actor(),
		}}})
		if err != nil {
			return err
		}
		st = f.GetTelegramStatus()
	}
	return r.print(st, func(w io.Writer) {
		printTelegram(w, st)
		if st.GetUser() == nil {
			fmt.Fprintln(w, "\nNext: `aven telegram pair`.")
		}
	})
}

// telegramPair makes an offer, shows it and waits until someone pairs
// (exit 0), the offer expires (exit 2) or Ctrl+C (withdrawn; exit 130).
func (r *runner) telegramPair(ctx context.Context) (int, error) {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	ev, err := dial(ctx, r.env.Socket)
	if err != nil {
		return 1, err
	}
	defer ev.close()
	wid, err := ev.send(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})
	if err != nil {
		return 1, err
	}
	before, err := r.telegramStatus(ctx)
	if err != nil {
		return 1, err
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateTelegramPairing{CreateTelegramPairing: &avenv1.CreateTelegramPairingRequest{Actor: r.actor()}}})
	if err != nil {
		return 1, err
	}
	p := f.GetTelegramPairing()
	out := r.env.Stdout
	if r.json {
		out = r.env.Stderr
	}
	fmt.Fprintf(out, "Open on your phone:\n  %s\n", p.GetLink())
	fmt.Fprintf(out, "Or send this to @%s in Telegram:\n  /start %s\n\n", p.GetBotUsername(), p.GetCode())
	if q, err := renderQR(p.GetLink(), r.env.StdoutTTY && os.Getenv("NO_COLOR") == ""); err == nil {
		fmt.Fprint(out, q)
		fmt.Fprintln(out)
	}
	fmt.Fprintln(out, "Telegram bot messages are not end-to-end encrypted.")
	startedAt := before.GetUser().GetPairedAtUnixMs()

	paired := make(chan *avenv1.TelegramStatus, 1)
	lost := make(chan error, 1)
	go func() {
		for {
			f, err := ev.next(ctx, wid)
			if err != nil {
				lost <- err
				return
			}
			if st := f.GetEvent().GetTelegramUpdated(); st != nil && st.GetUser() != nil && st.GetUser().GetPairedAtUnixMs() != startedAt {
				paired <- st
				return
			}
		}
	}()
	expiry := time.NewTimer(time.Until(time.UnixMilli(p.GetExpiresAtUnixMs())))
	defer expiry.Stop()
	fmt.Fprintln(out, "Waiting for /start. The code expires in 5 minutes. Ctrl+C cancels.")
	cancel := func() (int, error) {
		c, err := dial(context.Background(), r.env.Socket)
		if err == nil {
			defer c.close()
			_, err = c.call(context.Background(), &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelTelegramPairing{CancelTelegramPairing: &avenv1.CancelTelegramPairingRequest{Code: p.GetCode()}}})
		}
		if err != nil {
			return exitInterrupted, fmt.Errorf("cancelled, but could not withdraw the code (it expires by itself): %w", err)
		}
		fmt.Fprintln(r.env.Stderr, "Cancelled: the code no longer works.")
		return exitInterrupted, nil
	}
	select {
	case <-expiry.C:
		return exitTimeout, errors.New("the code expired; run `aven telegram pair` again")
	case st := <-paired:
		u := st.GetUser()
		return 0, r.print(st, func(w io.Writer) {
			fmt.Fprintf(w, "Paired %s (id %d)\n", oneLine(u.GetName()), u.GetId())
		})
	case err := <-lost:
		if ctx.Err() != nil {
			return cancel()
		}
		return 1, fmt.Errorf("lost the daemon while waiting: %w", err)
	case <-ctx.Done():
		return cancel()
	}
}

func (r *runner) telegramUnpair(ctx context.Context, sel string, yes bool) error {
	st, err := r.telegramStatus(ctx)
	if err != nil {
		return err
	}
	u := st.GetUser()
	if u == nil {
		return errors.New("no Telegram user is paired")
	}
	s := strings.TrimPrefix(sel, "@")
	if s != strconv.FormatInt(u.GetId(), 10) && !strings.EqualFold(s, u.GetUsername()) && !strings.EqualFold(sel, u.GetName()) {
		return fmt.Errorf("%q is not the paired user (%s, id %d)", sel, oneLine(u.GetName()), u.GetId())
	}
	if !yes {
		fmt.Fprintf(r.env.Stderr, "Unpair %s (id %d)? The bot stops answering them and forgets the group. [y/N] ", oneLine(u.GetName()), u.GetId())
		in := r.env.Stdin
		if in == nil {
			in = strings.NewReader("")
		}
		line, _ := bufio.NewReader(in).ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(line)); a != "y" && a != "yes" {
			return errors.New("not unpaired")
		}
	}
	if _, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_UnpairTelegram{UnpairTelegram: &avenv1.UnpairTelegramRequest{UserId: u.GetId(), Actor: r.actor()}}}); err != nil {
		return err
	}
	return r.print(u, func(w io.Writer) { fmt.Fprintf(w, "Unpaired %s (id %d)\n", oneLine(u.GetName()), u.GetId()) })
}
