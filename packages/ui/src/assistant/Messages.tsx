import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { ChevronRight, CircleAlert, ExternalLink } from "lucide-react";
import type { AssistantAction, AssistantMessage, AssistantToolCall } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { activityLine, appLinksThrough, cliName, openInAppLink, parseAppLink, restrictLinks, type AppLink, type TurnError } from "./model.js";
import type { LiveRun } from "./store.js";

type Render = (md: string) => string;
let renderer: Promise<Render> | null = null;

/** Markdown through the shared sanitizing renderer (loaded lazily), with only in-app and http(s) links left. */
export function ReplyMarkdown({ text, onOpenLink, onOpenUrl }: { text: string; onOpenLink: (l: AppLink) => void; onOpenUrl: (url: string) => void }) {
  const [render, setRender] = useState<Render | null>(null);
  useEffect(() => {
    renderer ??= import("../editor/markdown.js").then((m) => m.renderMarkdown);
    let live = true;
    renderer.then(
      (r) => live && setRender(() => r),
      () => live && setRender(null),
    );
    return () => {
      live = false;
    };
  }, []);
  const html = useMemo(() => (render ? restrictLinks(render(appLinksThrough(text))) : null), [render, text]);
  const click = (e: MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest?.("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    const link = parseAppLink(href);
    if (link) onOpenLink(link);
    else if (/^https?:\/\//i.test(href)) onOpenUrl(href);
  };
  if (html === null) return <div className="asst-md asst-plain">{text}</div>;
  return <div className="asst-md markdown-body" onClick={click} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** The muted line for a turn's tool calls, expandable to the calls themselves. */
export function ToolActivity({ tools }: { tools: readonly AssistantToolCall[] }) {
  const [open, setOpen] = useState(false);
  const calls = tools.filter((t) => t.name !== "open_in_app");
  if (calls.length === 0) return null;
  return (
    <div className="asst-tools">
      <button type="button" className="asst-tools-line" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="asst-caret" aria-hidden>
          <Icon icon={ChevronRight} size={ICON.sm} />
        </span>
        <span className="ellipsis">{activityLine(calls)}</span>
      </button>
      {open ? (
        <ul className="asst-calls" aria-label="Tool calls">
          {calls.map((t, i) => (
            <li key={i} className={t.isError ? "bad" : ""}>
              <span className="mono">{t.name}</span>
              {t.argumentsJson && t.argumentsJson !== "{}" ? <span className="mono asst-args">{t.argumentsJson}</span> : null}
              <span className="asst-call-sum">
                {t.isError ? (
                  <>
                    <Icon icon={CircleAlert} size={ICON.sm} />
                    failed{t.summary ? `: ${t.summary}` : ""}
                  </>
                ) : (
                  t.summary
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** open_in_app results: in-app links under the reply. */
function AppLinks({ tools, onOpenLink }: { tools: readonly AssistantToolCall[]; onOpenLink: (l: AppLink) => void }) {
  const links = tools.map(openInAppLink).filter((x): x is NonNullable<typeof x> => Boolean(x));
  if (links.length === 0) return null;
  return (
    <div className="asst-links">
      {links.map((l, i) => (
        <button key={i} type="button" className="btn small-btn" onClick={() => onOpenLink(l.link)}>
          <Icon icon={ExternalLink} size={ICON.sm} />
          {l.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A proposed action (phase A3). Cards are not drawn yet: this is where the
 * card component goes. Until then an action shows as nothing.
 */
function ActionSlot(_: { action: AssistantAction }) {
  return null;
}

interface LinkProps {
  onOpenLink: (l: AppLink) => void;
  onOpenUrl: (url: string) => void;
}

export function UserBubble({ text }: { text: string }) {
  return (
    <div className="asst-msg user">
      <span className="visually-hidden">You said:</span>
      <div className="asst-bubble">{text}</div>
    </div>
  );
}

export function AssistantBubble({ text, tools, actions = [], live = false, ...links }: { text: string; tools: readonly AssistantToolCall[]; actions?: readonly AssistantAction[]; live?: boolean } & LinkProps) {
  const thinking = live && !text && tools.length === 0;
  return (
    <div className={`asst-msg assistant ${live ? "live" : ""}`}>
      <span className="visually-hidden">AVEN said:</span>
      <ToolActivity tools={tools} />
      {thinking ? (
        <div className="asst-thinking" role="status">
          <span className="spinner" aria-hidden />
          Thinking…
        </div>
      ) : text ? (
        <ReplyMarkdown text={text} {...links} />
      ) : null}
      {live && !thinking ? <span className="asst-cursor" aria-hidden /> : null}
      <AppLinks tools={tools} onOpenLink={links.onOpenLink} />
      {actions.map((a) => (
        <ActionSlot key={a.id} action={a} />
      ))}
    </div>
  );
}

/** Stored messages and the reply streaming now. */
export function MessageList({ messages, actions, run, ...links }: { messages: readonly AssistantMessage[]; actions: readonly AssistantAction[]; run: LiveRun | undefined } & LinkProps) {
  const runUserShown = run?.user ? messages.some((m) => m.seq === run.user!.seq) : false;
  return (
    <>
      {messages.map((m) =>
        m.role === "user" ? (
          <UserBubble key={m.seq} text={m.text} />
        ) : (
          <AssistantBubble key={m.seq} text={m.text} tools={m.tools} actions={actions.filter((a) => a.seq === m.seq)} {...links} />
        ),
      )}
      {run ? (
        <>
          {runUserShown ? null : <UserBubble text={run.user?.text ?? run.userText} />}
          <AssistantBubble text={run.answer} tools={run.tools} live {...links} />
        </>
      ) : null}
    </>
  );
}

/** How a failed turn reads, and the next step. */
export function TurnErrorState({
  error,
  cli,
  onRetry,
  onProviders,
}: {
  error: TurnError;
  cli: string;
  onRetry: () => void;
  onProviders: () => void;
}) {
  const name = cliName(cli);
  const login = cli === "codex" ? "codex login" : "claude";
  if (error.kind === "cancelled") {
    return (
      <div className="asst-note" role="status">
        Stopped. What was said so far is kept.{" "}
        <button type="button" className="link-btn" onClick={onRetry}>
          Ask again
        </button>
      </div>
    );
  }
  const copy: Record<Exclude<TurnError["kind"], "cancelled">, { title: string; text: ReactNode; providers?: boolean; retry?: boolean }> = {
    "cli-missing": { title: `${name} is not installed on this computer`, text: `The assistant runs your own ${name} CLI. Install it, log in once in a terminal, then try again.`, providers: true, retry: true },
    "not-logged-in": {
      title: `${name} is not logged in`,
      text: (
        <>
          Run <code>{login}</code> in a terminal and log in, then try again.
        </>
      ),
      providers: true,
      retry: true,
    },
    timeout: { title: "The reply took too long and was stopped", text: "Ask a narrower question, or try again.", retry: true },
    busy: { title: "A reply is already running in this thread", text: "Wait for it to finish, or stop it first." },
    failed: { title: "The reply failed", text: "Try again; if it keeps failing, check the CLI in Agents › Providers.", providers: true, retry: true },
  };
  const c = copy[error.kind];
  return (
    <div className="asst-error" role="alert">
      <p className="asst-error-title">
        <Icon icon={CircleAlert} size={ICON.md} />
        {c.title}
      </p>
      <p>{c.text}</p>
      {error.message && error.kind !== "busy" ? <p className="mono asst-error-detail">{error.message}</p> : null}
      <div className="row">
        {c.retry ? (
          <button type="button" className="btn small-btn" onClick={onRetry}>
            Try again
          </button>
        ) : null}
        {c.providers ? (
          <button type="button" className="btn ghost small-btn" onClick={onProviders}>
            Open Agents › Providers
          </button>
        ) : null}
      </div>
    </div>
  );
}
