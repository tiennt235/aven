import { useCallback, useEffect, useId, useRef, useState } from "react";
import { TelegramState, type AvenClient, type TelegramPairing, type TelegramStatus } from "@aven/protocol";
import { KeyRound, RotateCw, X } from "lucide-react";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { BrandMark } from "../kinds/kindIcons.js";
import { IconButton } from "../primitives/IconButton.js";
import { QrCode } from "../access/qr.js";
import "../access/access.css";
import "./telegram.css";

/** The client calls this section uses (AvenClient has them all). */
export type TelegramClient = Pick<
  AvenClient,
  "getTelegram" | "setTelegramToken" | "setTelegramSettings" | "createTelegramPairing" | "cancelTelegramPairing" | "unpairTelegram" | "watchEvents"
>;

export interface TelegramMachine {
  /** "" is the host. */
  id: string;
  label: string;
  client: TelegramClient | null;
}

/** The token as @BotFather gives it: digits, a colon, then about 35 characters. */
export const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;

/** "Running", "Off", … in plain words; problem says whether it needs the user. */
export function stateLine(st: TelegramStatus): { text: string; problem: boolean } {
  switch (st.state) {
    case TelegramState.RUNNING:
      return st.error ? { text: "Can’t reach Telegram; retrying", problem: true } : { text: "Running", problem: false };
    case TelegramState.CONFLICT:
      return { text: "Stopped: this bot is polled elsewhere", problem: true };
    case TelegramState.ERROR:
      return { text: "Stopped: Telegram refused the token", problem: true };
    default:
      return { text: "Off", problem: false };
  }
}

function userName(st: TelegramStatus): string {
  const u = st.user;
  if (!u) return "";
  return u.username ? `${u.name} (@${u.username})` : u.name;
}

/**
 * Settings › Telegram: a bot paired with one machine's daemon. The bot
 * runs inside that daemon, so a remote's bot works while this computer is
 * off. The calls are local only; a paired phone sees a note instead.
 */
export function TelegramSettings({ machines, now = Date.now }: { machines: TelegramMachine[]; now?: () => number }) {
  const live = machines.filter((m) => m.client);
  const [chosen, setChosen] = useState(live[0]?.id ?? "");
  const selectId = useId();
  if (live.length === 0) return <p className="quiet">Connect a machine to set up its Telegram bot.</p>;
  const machine = live.find((m) => m.id === chosen) ?? live[0]!;
  return (
    <div className="telegram-settings">
      <p className="quiet">
        Agents that need you, finish or fail message you on Telegram; reply to type into the agent, or ask Aven. The bot runs inside the
        machine’s daemon, so a remote’s bot keeps working while this computer is off. One bot per machine.
      </p>
      <p className="quiet">Bot messages are not end-to-end encrypted: Telegram can read them, including the terminal lines in notifications.</p>
      {live.length > 1 ? (
        <div className="setting">
          <label htmlFor={selectId}>Machine</label>
          <select id={selectId} value={machine.id} onChange={(e) => setChosen(e.target.value)}>
            {live.map((m) => (
              <option key={m.id || "host"} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <MachineTelegram key={machine.id || "host"} label={machine.label} remote={machine.id !== ""} client={machine.client!} now={now} />
    </div>
  );
}

function MachineTelegram({ label, remote, client, now }: { label: string; remote: boolean; client: TelegramClient; now: () => number }) {
  const [st, setSt] = useState<TelegramStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [pairing, setPairing] = useState<TelegramPairing | null>(null);
  const [paired, setPaired] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"unpair" | "remove" | null>(null);
  const [clock, setClock] = useState(now);
  const tokenId = useId();
  const tokenHelp = useId();
  const notifHelp = useId();
  const repliesHelp = useId();
  const pairedAt = useRef<bigint | null>(null);
  const triggers = useRef<{ unpair: HTMLButtonElement | null; remove: HTMLButtonElement | null }>({ unpair: null, remove: null });

  const apply = useCallback((next: TelegramStatus) => {
    setSt(next);
    const at = next.user?.pairedAtUnixMs ?? null;
    if (pairedAt.current !== null && at !== null && at !== pairedAt.current) {
      setPaired(userName(next));
      setPairing(null);
    }
    pairedAt.current = at ?? 0n;
  }, []);

  useEffect(() => {
    client.getTelegram().then(apply, (e) => setError(describeError(e)));
    const sub = client.watchEvents((e) => {
      if (e.kind.case === "telegramUpdated") apply(e.kind.value);
    });
    sub.done.catch(() => {});
    return () => sub.cancel();
  }, [client, apply]);

  useEffect(() => {
    if (!pairing) return;
    setClock(now());
    const t = setInterval(() => setClock(now()), 1000);
    return () => clearInterval(t);
  }, [pairing, now]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const saveToken = () =>
    run(async () => {
      apply(await client.setTelegramToken(token.trim()));
      setToken("");
      setReplacing(false);
    });
  const setSettings = (enabled: boolean, notificationsOnly: boolean) =>
    run(async () => {
      apply(await client.setTelegramSettings({ enabled, notificationsOnly }));
      if (!enabled) setPairing(null);
    });
  const setNotifications = (on: boolean) =>
    run(async () => {
      if (!st) return;
      apply(await client.setTelegramSettings({ enabled: st.enabled, notificationsOnly: st.notificationsOnly, notificationsOff: !on }));
    });
  const setReplies = (on: boolean) =>
    run(async () => {
      if (!st) return;
      apply(await client.setTelegramSettings({ enabled: st.enabled, notificationsOnly: st.notificationsOnly, repliesOff: !on }));
    });
  const pair = () =>
    run(async () => {
      setPaired(null);
      setPairing(await client.createTelegramPairing());
    });
  const closePairing = () => {
    if (pairing) void client.cancelTelegramPairing(pairing.code).catch(() => {});
    setPairing(null);
  };
  const unpair = () =>
    run(async () => {
      if (!st?.user) return;
      await client.unpairTelegram(st.user.id);
      setConfirm(null);
      setPaired(null);
      apply(await client.getTelegram());
    });
  const remove = () =>
    run(async () => {
      apply(await client.setTelegramToken(""));
      setConfirm(null);
      setPairing(null);
      setPaired(null);
    });
  const cancelConfirm = (which: "unpair" | "remove") => {
    setConfirm(null);
    requestAnimationFrame(() => triggers.current[which]?.focus());
  };

  if (!st) {
    return error ? (
      <p className="form-error" role="alert">
        {error}
      </p>
    ) : (
      <p className="quiet">Loading…</p>
    );
  }

  const tokenOk = TOKEN_RE.test(token.trim());
  const tokenForm = (
    <>
      <div className="setting">
        <label htmlFor={tokenId}>Bot token</label>
        <input
          id={tokenId}
          className="input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789:AAH…"
          aria-describedby={tokenHelp}
          value={token}
          disabled={busy}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && tokenOk && void saveToken()}
        />
        <button type="button" className="btn primary" disabled={busy || !tokenOk} onClick={() => void saveToken()}>
          {busy ? "Checking…" : "Save"}
        </button>
        {replacing ? (
          <button type="button" className="btn ghost" onClick={() => (setReplacing(false), setToken(""))}>
            Cancel
          </button>
        ) : null}
      </div>
      <p className="quiet" id={tokenHelp}>
        In Telegram, message @BotFather, send /newbot and copy the token it gives you. Use a new bot for each machine. Aven checks it with
        Telegram, keeps it in the Keychain on a Mac (elsewhere in a file only you can read) and never shows it again.
        {remote ? (
          <>
            {" "}
            Over SSH on {label}: <code>aven telegram setup</code>.
          </>
        ) : null}
      </p>
    </>
  );

  if (!st.tokenSet) {
    return (
      <div className="telegram-machine">
        {tokenForm}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const state = stateLine(st);
  const left = pairing ? Math.max(0, Math.ceil((Number(pairing.expiresAtUnixMs) - clock) / 1000)) : 0;
  const stopped = st.state === TelegramState.CONFLICT || st.state === TelegramState.ERROR;

  return (
    <div className="telegram-machine">
      <div className="setting">
        <span>Bot</span>
        <span className="tg-value">
          <BrandMark brand="telegram" size={ICON.sm} />
          <span className="mono">@{st.botUsername}</span>
        </span>
      </div>
      {replacing ? tokenForm : null}
      <div className="setting">
        <span>Status</span>
        <span className={state.problem ? "warn-text tg-status" : "tg-status"} role="status">
          {state.text}
        </span>
      </div>
      {st.error ? <p className="warn-text tg-note">{st.error}</p> : null}
      {stopped && st.state === TelegramState.CONFLICT ? (
        <div className="tg-note">
          <button type="button" className="btn" disabled={busy} onClick={() => void setSettings(true, st.notificationsOnly)}>
            Try again
          </button>
        </div>
      ) : null}

      <div className="setting">
        <span>Paired with</span>
        {st.user ? (
          <span className="tg-value">
            <span>{userName(st)}</span>
            <button
              type="button"
              className="btn ghost"
              ref={(el) => {
                triggers.current.unpair = el;
              }}
              aria-expanded={confirm === "unpair"}
              onClick={() => (confirm === "unpair" ? cancelConfirm("unpair") : setConfirm("unpair"))}
            >
              Unpair
            </button>
          </span>
        ) : (
          <span className="tg-value">
            <span className="muted">Nobody yet</span>
            {!pairing ? (
              <button type="button" className="btn tg-pair" disabled={busy || !st.enabled || stopped} onClick={() => void pair()}>
                <BrandMark brand="telegram" size={ICON.sm} />
                Pair Telegram
              </button>
            ) : null}
          </span>
        )}
      </div>
      {confirm === "unpair" && st.user ? (
        <Confirm
          label={`Unpair ${st.user.name}`}
          text={`Unpair ${st.user.name}? The bot stops answering them and forgets the group.`}
          action="Unpair Telegram user"
          onConfirm={() => void unpair()}
          onCancel={() => cancelConfirm("unpair")}
        />
      ) : null}
      {paired ? (
        <p className="quiet tg-note" role="status">
          Paired with {paired}. Notifications go to your chat with @{st.botUsername}.
        </p>
      ) : null}
      {!st.user && !st.enabled ? <p className="quiet tg-note">Turn the bot on to pair.</p> : null}
      {!st.user && st.enabled && stopped ? <p className="quiet tg-note">Pairing works once the bot runs again.</p> : null}

      {pairing ? (
        <div className="pairing tg-pairing" aria-label="Pairing">
          <QrCode value={pairing.link} label="Telegram pairing QR code" size={180} />
          <div>
            <p className="quiet">Scan with your phone’s camera to open the chat with @{pairing.botUsername}, then tap Start. Or send it:</p>
            <p className="code" aria-label="Pairing command">
              /start {pairing.code}
            </p>
            <p className="quiet">
              <a href={pairing.link} target="_blank" rel="noreferrer">
                Open in Telegram
              </a>
            </p>
            {left > 0 ? (
              <p className="quiet tg-countdown">
                Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
              </p>
            ) : (
              <p className="warn-text" role="status">
                This code expired.
              </p>
            )}
            <div className="row">
              {left === 0 ? <IconButton icon={RotateCw} label="New code" onClick={() => void pair()} /> : null}
              <IconButton icon={X} label="Close" onClick={closePairing} />
            </div>
          </div>
        </div>
      ) : null}

      {st.user ? (
        <div className="setting">
          <span>Group</span>
          {st.group ? (
            <span>
              {st.group.title} · {st.group.topics} project topic{st.group.topics === 1 ? "" : "s"}
            </span>
          ) : (
            <span className="muted">None: messages go to your chat with the bot</span>
          )}
        </div>
      ) : null}
      {st.user && !st.group ? (
        <p className="quiet tg-note">
          For a topic per project: make a Telegram group, turn on Topics, add @{st.botUsername} as an admin, and send <code>/bind</code> there.
        </p>
      ) : null}

      <label className="setting setting-check">
        <input type="checkbox" checked={st.enabled} disabled={busy} onChange={(e) => void setSettings(e.target.checked, st.notificationsOnly)} />
        <span>Run the bot on {label}</span>
      </label>
      <div>
        <label className="setting setting-check">
          <input type="checkbox" checked={!st.notificationsOff} disabled={busy} aria-describedby={notifHelp} onChange={(e) => void setNotifications(e.target.checked)} />
          <span>Send notifications</span>
        </label>
        <p className="quiet tg-check-help" id={notifHelp}>
          {st.notificationsOff && st.notificationsOnly ? (
            <>
              Off with Notifications only: the bot sends nothing and answers only <code>/help</code>.
            </>
          ) : (
            "Agents that need input, finish or fail send a message. Off, the bot still answers replies, commands and questions."
          )}
        </p>
      </div>
      <div>
        <label className="setting setting-check">
          <input type="checkbox" checked={!st.repliesOff} disabled={busy} aria-describedby={repliesHelp} onChange={(e) => void setReplies(e.target.checked)} />
          <span>Send agent replies to the chat they came from</span>
        </label>
        <p className="quiet tg-check-help" id={repliesHelp}>
          {st.notificationsOnly
            ? "With Notifications only nothing is typed into agents from Telegram, so no reply comes back."
            : "When you type into an agent from Telegram, its answer is posted there once it finishes, even with notifications off."}
        </p>
      </div>
      <div>
        <label className="setting setting-check">
          <input type="checkbox" checked={st.notificationsOnly} disabled={busy} onChange={(e) => void setSettings(st.enabled, e.target.checked)} />
          <span>Notifications only</span>
        </label>
        <p className="quiet tg-check-help">
          The bot only tells you about agents: replies are not typed into them, commands are off and the assistant’s cards have no Run.
        </p>
      </div>

      <div className="setting-actions">
        {!replacing ? (
          <button type="button" className="btn" onClick={() => setReplacing(true)}>
            <Icon icon={KeyRound} size={ICON.sm} />
            Replace token
          </button>
        ) : null}
        <button
          type="button"
          className="btn ghost"
          ref={(el) => {
            triggers.current.remove = el;
          }}
          aria-expanded={confirm === "remove"}
          onClick={() => (confirm === "remove" ? cancelConfirm("remove") : setConfirm("remove"))}
        >
          Remove bot
        </button>
      </div>
      {confirm === "remove" ? (
        <Confirm
          label="Remove the bot"
          text={`Remove @${st.botUsername} from ${label}? Aven forgets its token, the pairing and the topics.`}
          action="Remove bot"
          onConfirm={() => void remove()}
          onCancel={() => cancelConfirm("remove")}
        />
      ) : null}
      {remote ? (
        <p className="quiet">
          Over SSH on {label}: <code>aven telegram status</code>, <code>pair</code>, <code>unpair</code>, <code>disable</code>.
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** An inline confirm: what goes, the danger button, a ghost Cancel (focused); Escape cancels. */
function Confirm({ label, text, action, onConfirm, onCancel }: { label: string; text: string; action: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <div
      className="row tg-confirm"
      role="group"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <span className="warn-text">{text}</span>
      <button type="button" className="btn danger" onClick={onConfirm}>
        {action}
      </button>
      <button type="button" className="btn ghost" autoFocus onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
