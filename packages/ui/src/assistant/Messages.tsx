import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { Check, ChevronRight, CircleAlert, CircleCheck, CircleSlash, ExternalLink, Globe, Play, RotateCw, Save, ShieldX, X } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import type { AssistantAction, AssistantMessage, AssistantToolCall } from "@aven/protocol";
import { Icon, ICON } from "../icons.js";
import { CommandOutput, CommandRuns } from "./Commands.js";
import { actionParams, actionProgress, actionResult, commandResult, actionState, fetchCard, activityLine, appLinksThrough, cliName, linkLabel, openInAppLink, parseAppLink, restrictLinks, type AppLink, type TurnError } from "./model.js";
import type { LiveRun, ShownRef } from "./store.js";
import { RefChip } from "./Composer.js";
import { chipRefs, messageSegments } from "./mentions.js";
import { isThemeAction, themeProposal } from "../theme/proposal.js";
import { ThemeSwatch } from "../theme/ThemeSwatch.js";
import { KindIcon } from "../kinds/kindIcons.js";
import { kindLabel } from "../kinds/kindLabel.js";
import { useFileLinks, useLinkHandlers, useResolved } from "../fileLinks/FileLinks.js";
import { htmlPaths, linkHtml } from "../fileLinks/html.js";
import { firstLines, isProfileAction, permissionText, profileProposal, type ProfileProposal } from "./profileProposal.js";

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
  // File paths that exist become links where the app can open them (fileLinks/; not in the assistant).
  const files = useFileLinks() !== null;
  const raw = useMemo(() => (render ? render(appLinksThrough(text)) : null), [render, text]);
  const paths = useMemo(() => (files && raw !== null ? htmlPaths(raw) : []), [files, raw]);
  const lookup = useResolved(paths);
  const known = paths.map((p) => lookup(p)?.path ?? "").join("\n");
  const { html, targets } = useMemo(() => {
    if (raw === null) return { html: null, targets: [] };
    const linked = known.trim() ? linkHtml(raw, lookup) : { html: raw, targets: [] };
    return { html: restrictLinks(linked.html), targets: linked.targets };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, known]);
  const onFile = useLinkHandlers((e) => {
    const n = (e.target as Element).closest?.("[data-file]")?.getAttribute("data-file");
    return n ? targets[Number(n)] : null;
  });
  const click = (e: MouseEvent<HTMLDivElement>) => {
    onFile.onClick(e);
    const a = (e.target as HTMLElement).closest?.("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    const link = parseAppLink(href);
    if (link) onOpenLink(link);
    else if (/^https?:\/\//i.test(href)) onOpenUrl(href);
  };
  if (html === null) return <div className="asst-md asst-plain">{text}</div>;
  return <div className="asst-md markdown-body" onClick={click} onKeyDown={onFile.onKeyDown} onContextMenu={onFile.onContextMenu} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** The muted line for a turn's tool calls, expandable to the calls themselves. */
export function ToolActivity({ tools }: { tools: readonly AssistantToolCall[] }) {
  const [open, setOpen] = useState(false);
  // Commands that ran have lines of their own (CommandRuns).
  const calls = tools.filter((t) => t.name !== "open_in_app" && !t.command);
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

const stateLabel = { pending: "Waiting for you", running: "Running", done: "Done", failed: "Failed", dismissed: "Dismissed" } as const;

/**
 * A proposed action (spec §5): what will run, where, with every parameter,
 * then Run or Dismiss. Nothing happens until Run. The card is focusable,
 * and its buttons are reached with Tab; no shortcut runs an action.
 */
export function ActionCard({
  action: a,
  error,
  onResolve,
  onSaveProfile,
  onEditProfile,
  onOpenLink,
  onOpenUrl,
}: { action: AssistantAction; error?: string; onResolve: (a: AssistantAction, run: boolean, alwaysAllow?: boolean) => void } & ProfileCardHandlers & LinkProps) {
  if (a.tool === "web_fetch") return <FetchCard action={a} error={error} onResolve={onResolve} />;
  const state = actionState(a);
  const profile = isProfileAction(a) ? profileProposal(a) : null;
  const params = profile ? [] : actionParams(a);
  const result = state === "done" ? actionResult(a) : null;
  const progress = actionProgress(a);
  const command = result ? commandResult(a) : null;
  const titleId = `act-${a.id}-title`;
  return (
    <section className={`asst-card ${state}`} tabIndex={0} aria-labelledby={titleId} aria-describedby={`act-${a.id}-state`} data-action={a.id}>
      <header className="asst-card-head">
        <h3 id={titleId} className="asst-card-title">
          {a.title || a.tool.replace(/_/g, " ")}
        </h3>
        <span id={`act-${a.id}-state`} className={`tag asst-card-state ${state}`}>
          {state === "running" ? <span className="spinner" aria-hidden /> : null}
          {profile && state === "running" ? "Saving" : stateLabel[state]}
        </span>
      </header>
      <p className="asst-card-where">
        on {a.machineName || "this computer"}
      </p>
      {profile ? <ProfileCardBody p={profile} /> : null}
      <dl className="asst-params" hidden={params.length === 0}>
        {params.map((p) => (
          <div key={p.label} className={p.long ? "long" : ""}>
            <dt>{p.label}</dt>
            <dd className={p.kind ? "asst-profile-agent" : "mono"} title={p.id ? `${p.value} (${p.id})` : undefined}>
              {p.kind ? (
                <>
                  <KindIcon kind={p.kind} size={ICON.sm} />
                  {p.value}
                </>
              ) : p.long ? (
                <pre className="asst-param-long" tabIndex={0} aria-label={p.label}>
                  {p.value}
                </pre>
              ) : (
                p.value
              )}
            </dd>
          </div>
        ))}
      </dl>
      {isThemeAction(a) ? <ThemeCardPreview action={a} /> : null}
      {progress ? <progress className="asst-card-progress" aria-label="Clone progress" max={100} value={progress.percent} /> : null}
      {profile && (state === "pending" || state === "running") ? (
        <div className="asst-card-actions">
          <button type="button" className="btn primary small-btn" disabled={state === "running" || !profile.profile || !onSaveProfile} onClick={() => onSaveProfile?.(a, profile)}>
            <Icon icon={Save} size={ICON.sm} />
            Save
          </button>
          <button type="button" className="btn small-btn" disabled={state === "running" || !profile.profile || !onEditProfile} onClick={() => onEditProfile?.(a, profile)}>
            Edit template
          </button>
          <IconButton icon={X} iconSize={ICON.sm} label="Dismiss" disabled={state === "running"} onClick={() => onResolve(a, false)} />
          <span className="asst-card-note">{state === "running" ? "Saving…" : "Nothing is saved until you click Save."}</span>
        </div>
      ) : state === "pending" || state === "running" ? (
        <div className="asst-card-actions">
          <button type="button" className="btn primary small-btn" disabled={state === "running"} onClick={() => onResolve(a, true)}>
            <Icon icon={Play} size={ICON.sm} />
            Run
          </button>
          <IconButton icon={X} iconSize={ICON.sm} label="Dismiss" disabled={state === "running"} onClick={() => onResolve(a, false)} />
          {state === "running" ? <span className="asst-card-note">{progress?.text ?? "Running…"}</span> : <span className="asst-card-note">Nothing runs until you click Run.</span>}
        </div>
      ) : null}
      {result ? (
        <div className="asst-card-result" role="status">
          <span className={`asst-card-outcome ${command?.bad ? "bad" : "good"}`}>
            <Icon icon={command?.bad ? CircleAlert : CircleCheck} size={ICON.sm} />
            {result.summary}
          </span>
          {command ? (
            <div className="asst-cmd-out">
              <CommandOutput output={command.output} truncated={command.truncated} failed={command.bad} />
            </div>
          ) : null}
          {result.link ? (
            <button type="button" className="btn small-btn" onClick={() => onOpenLink(result.link!)}>
              <Icon icon={ExternalLink} size={ICON.sm} />
              {linkLabel(result.link)}
            </button>
          ) : null}
          {result.url ? (
            <button type="button" className="btn small-btn" onClick={() => onOpenUrl(result.url)}>
              <Icon icon={ExternalLink} size={ICON.sm} />
              <span className="mono">{result.url.replace(/^https?:\/\//, "")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {state === "failed" ? (
        <div className="asst-card-result" role="alert">
          <span className="asst-card-outcome bad">
            <Icon icon={CircleAlert} size={ICON.sm} />
            It did not run through
          </span>
          <p className="mono asst-card-error">{a.error || "No reason given."}</p>
        </div>
      ) : null}
      {state === "dismissed" ? (
        <p className="asst-card-outcome muted">
          <Icon icon={CircleSlash} size={ICON.sm} />
          {profile ? "Dismissed. Nothing was saved." : "Dismissed. Nothing ran."}
        </p>
      ) : null}
      {error ? (
        <p className="asst-card-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

const fetchStateLabel = { pending: "Waiting for you", running: "Opening", done: "Allowed", failed: "Blocked", dismissed: "Not opened" } as const;

/** URLs longer than this show cut, with Show full URL. */
const URL_SHOWN = 96;

/**
 * A web page the CLI asks to open (web_fetch): "Open <host><path>?", the full
 * URL (cut past 96 characters, Show full URL expands it), why the model wants it,
 * then Allow, Always allow <host> and Dismiss. Nothing opens until Allow; Dismiss
 * and the daemon's timeout deny it. A URL the daemon blocked without asking is a
 * failed card with the reason and no buttons.
 */
export function FetchCard({ action: a, error, onResolve }: { action: AssistantAction; error?: string; onResolve: (a: AssistantAction, run: boolean, alwaysAllow?: boolean) => void }) {
  const state = actionState(a);
  const f = fetchCard(a);
  const [full, setFull] = useState(false);
  const long = f.url.length > URL_SHOWN;
  const titleId = `act-${a.id}-title`;
  const urlId = `act-${a.id}-url`;
  const busy = state === "running";
  return (
    <section className={`asst-card asst-fetch ${state}`} tabIndex={0} aria-labelledby={titleId} aria-describedby={`act-${a.id}-state`} data-action={a.id}>
      <header className="asst-card-head">
        <span className="asst-fetch-mark" aria-hidden>
          <Icon icon={state === "failed" ? ShieldX : Globe} size={ICON.sm} />
        </span>
        <h3 id={titleId} className="asst-card-title">
          {a.title || "Open a web page?"}
        </h3>
        <span id={`act-${a.id}-state`} className={`tag asst-card-state ${state}`}>
          {busy ? <span className="spinner" aria-hidden /> : null}
          {fetchStateLabel[state]}
        </span>
      </header>
      <dl className="asst-params">
        <div className="long">
          <dt>URL</dt>
          <dd className="mono asst-fetch-url">
            <span id={urlId}>{long && !full ? `${f.url.slice(0, URL_SHOWN)}…` : f.url}</span>
            {long ? (
              <button type="button" className="link-btn asst-fetch-more" aria-expanded={full} aria-controls={urlId} onClick={() => setFull((x) => !x)}>
                {full ? "Show less" : "Show full URL"}
              </button>
            ) : null}
          </dd>
        </div>
        {f.reason ? (
          <div>
            <dt>Why</dt>
            <dd>{f.reason}</dd>
          </div>
        ) : null}
      </dl>
      {state === "pending" || busy ? (
        <div className="asst-card-actions">
          <button type="button" className="btn primary small-btn" disabled={busy} onClick={() => onResolve(a, true)}>
            <Icon icon={Check} size={ICON.sm} />
            Allow
          </button>
          {f.host ? (
            <button type="button" className="btn small-btn" disabled={busy} onClick={() => onResolve(a, true, true)}>
              Always allow <span className="mono">{f.host}</span>
            </button>
          ) : null}
          <IconButton icon={X} iconSize={ICON.sm} label="Dismiss" disabled={busy} onClick={() => onResolve(a, false)} />
          <span className="asst-card-note">{busy ? "Opening…" : "Nothing opens until you allow it."}</span>
        </div>
      ) : null}
      {state === "done" ? (
        <p className="asst-card-outcome good" role="status">
          <Icon icon={CircleCheck} size={ICON.sm} />
          {actionResult(a).summary}
        </p>
      ) : null}
      {state === "failed" ? (
        <div className="asst-card-result" role="alert">
          <span className="asst-card-outcome bad">
            <Icon icon={CircleAlert} size={ICON.sm} />
            Blocked without asking you
          </span>
          <p className="asst-card-error">{f.blockedBecause || a.error || "No reason given."}</p>
        </div>
      ) : null}
      {state === "dismissed" ? (
        <p className="asst-card-outcome muted">
          <Icon icon={CircleSlash} size={ICON.sm} />
          {a.error || "Dismissed. The page was not opened."}
        </p>
      ) : null}
      {error ? (
        <p className="asst-card-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** What a save_agent_profile card's Save and Edit template do. */
export interface ProfileCardHandlers {
  /** Save the proposed profile on the action's machine, then mark the card done. */
  onSaveProfile?: (a: AssistantAction, p: ProfileProposal) => void;
  /** Open the Agents page with the proposal as an unsaved draft. */
  onEditProfile?: (a: AssistantAction, p: ProfileProposal) => void;
}

/**
 * A proposed agent profile, compactly: name, agent (with its product mark),
 * model, permission mode, the first lines of its instructions, a line for
 * the rest, and what it replaces in the saved profile of that name.
 */
function ProfileCardBody({ p }: { p: ProfileProposal }) {
  const prof = p.profile;
  if (!prof) return <p className="asst-card-error">The proposed profile could not be read. Ask Aven again.</p>;
  const instr = firstLines(prof.systemPrompt);
  const soul = firstLines(prof.soul);
  const permission = permissionText(prof);
  const mcp = Object.keys(prof.mcpServers).sort();
  const count = (n: number, one: string) => (n ? `${n} ${one}${n === 1 ? "" : "s"}` : "");
  const extras = [
    count(prof.allowedTools.length, "allowed tool"),
    count(prof.disallowedTools.length, "blocked tool"),
    mcp.length ? `MCP: ${mcp.join(", ")}` : "",
    prof.initialPrompt ? "initial prompt" : "",
    count(prof.extraArgs.length, "extra argument"),
    count(Object.keys(prof.env).length, "environment variable"),
    prof.memory ? "keeps a memory" : "",
    prof.newWorktree ? "new worktree per run" : "",
  ].filter(Boolean);
  return (
    <>
      <dl className="asst-params">
        <div>
          <dt>Name</dt>
          <dd className="mono">{prof.name}</dd>
        </div>
        <div>
          <dt>Agent</dt>
          <dd className="asst-profile-agent">
            <KindIcon kind={prof.kind} size={ICON.sm} />
            {kindLabel(prof.kind)}
          </dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd className={prof.model ? "mono" : "asst-dim"}>{prof.model || "CLI default"}</dd>
        </div>
        <div>
          <dt>Permission</dt>
          <dd className={permission.dim ? "asst-dim" : undefined}>{permission.text}</dd>
        </div>
        {prof.skipPermissions !== undefined && !permission.set ? (
          <div>
            <dt>Skips permission prompts</dt>
            <dd>{prof.skipPermissions ? "yes" : "no"}</dd>
          </div>
        ) : null}
        {p.template ? (
          <div>
            <dt>From template</dt>
            <dd className="mono">{p.template}</dd>
          </div>
        ) : null}
        {prof.skills.length ? (
          <div>
            <dt>Skills</dt>
            <dd className="mono">{prof.skills.join(", ")}</dd>
          </div>
        ) : null}
        {extras.length ? (
          <div>
            <dt>Also</dt>
            <dd>{extras.join(" · ")}</dd>
          </div>
        ) : null}
        {soul.text ? (
          <div className="long">
            <dt>Soul</dt>
            <dd>
              <pre className="asst-param-long asst-profile-instr" tabIndex={0} aria-label="Soul">
                {soul.text}
                {soul.more ? "\n…" : ""}
              </pre>
            </dd>
          </div>
        ) : null}
        {instr.text ? (
          <div className="long">
            <dt>Instructions</dt>
            <dd>
              <pre className="asst-param-long asst-profile-instr" tabIndex={0} aria-label="Instructions">
                {instr.text}
                {instr.more ? "\n…" : ""}
              </pre>
            </dd>
          </div>
        ) : (
          <div>
            <dt>Instructions</dt>
            <dd className="asst-dim">none</dd>
          </div>
        )}
      </dl>
      {p.replace ? (
        <div className="asst-profile-replace">
          <p>
            Replaces the saved profile <span className="mono">{prof.name}</span>:
          </p>
          <ul aria-label="Changes">
            {p.changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** A theme card's preview: the swatch in the scheme it would show, warnings, and the file (collapsed). */
function ThemeCardPreview({ action }: { action: AssistantAction }) {
  const p = themeProposal(action);
  return (
    <div className="asst-theme">
      {p.variant && p.scheme ? (
        <div className="asst-theme-preview">
          <ThemeSwatch variant={p.variant} scheme={p.scheme} className="large" />
          <span className="asst-card-note">
            Preview of {p.theme?.name}, {p.scheme}
            {p.accent ? ` with accent ${p.accent}` : ""}
          </span>
        </div>
      ) : null}
      {p.errors.length ? (
        <ul className="asst-card-error asst-theme-errors" aria-label="Problems">
          {p.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : null}
      {p.warnings.length ? (
        <details className="asst-theme-warn">
          <summary>
            {p.warnings.length} color {p.warnings.length === 1 ? "pair" : "pairs"} below WCAG AA
          </summary>
          <ul>
            {p.warnings.map((w) => (
              <li key={w} className="mono">
                {w}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {p.json ? (
        <details className="asst-theme-json">
          <summary>Theme JSON</summary>
          <pre className="asst-param-long mono" tabIndex={0} aria-label="Theme JSON">
            {p.json}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

interface LinkProps {
  onOpenLink: (l: AppLink) => void;
  onOpenUrl: (url: string) => void;
}

/** The user's message: mentions as inline chips, attachments as chips under it with what became of them. */
export function UserBubble({ text, refs = [] }: { text: string; refs?: readonly ShownRef[] }) {
  const chips = chipRefs(text, refs);
  return (
    <div className="asst-msg user">
      <span className="visually-hidden">You said:</span>
      {text ? (
        <div className="asst-bubble">
          {messageSegments(text, refs).map((sg, i) =>
            "ref" in sg ? (
              <span key={i} className={`asst-mention ${sg.ref.note ? "noted" : ""}`} title={sg.ref.note ? `${sg.ref.label}: ${sg.ref.note}` : undefined}>
                {sg.text}
              </span>
            ) : (
              sg.text
            ),
          )}
        </div>
      ) : null}
      {chips.length ? (
        <div className="asst-msg-chips" aria-label="Attached">
          {chips.map((r, i) => (
            <RefChip key={i} kind={r.kind} label={r.label} note={r.note || undefined} title={r.kind === "selection" && r.text ? r.text : undefined} />
          ))}
        </div>
      ) : null}
      {refs.some((r) => r.note) ? <span className="visually-hidden">{refs.filter((r) => r.note).map((r) => `${r.label}: ${r.note}`).join(". ")}</span> : null}
    </div>
  );
}

/** Cards in a message, with what Run and Dismiss do. */
export interface CardProps extends ProfileCardHandlers {
  actionErrors: ReadonlyMap<string, string>;
  onResolve: (a: AssistantAction, run: boolean, alwaysAllow?: boolean) => void;
}

export function AssistantBubble({
  text,
  tools,
  actions = [],
  live = false,
  cards,
  ...links
}: { text: string; tools: readonly AssistantToolCall[]; actions?: readonly AssistantAction[]; live?: boolean; cards: CardProps } & LinkProps) {
  const thinking = live && !text && tools.length === 0;
  return (
    <div className={`asst-msg assistant ${live ? "live" : ""}`}>
      <span className="visually-hidden">Aven said:</span>
      <ToolActivity tools={tools} />
      <CommandRuns tools={tools} />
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
        <ActionCard
          key={a.id}
          action={a}
          error={cards.actionErrors.get(a.id)}
          onResolve={cards.onResolve}
          onSaveProfile={cards.onSaveProfile}
          onEditProfile={cards.onEditProfile}
          {...links}
        />
      ))}
    </div>
  );
}

/** Stored messages and the reply streaming now; cards go with the message they were proposed in. */
export function MessageList({ messages, actions, run, cards, ...links }: { messages: readonly AssistantMessage[]; actions: readonly AssistantAction[]; run: LiveRun | undefined; cards: CardProps } & LinkProps) {
  const runUserShown = run?.user ? messages.some((m) => m.seq === run.user!.seq) : false;
  const stored = new Set(messages.map((m) => m.seq));
  // Cards of the reply being written (its message is stored when it ends).
  const liveCards = actions.filter((a) => !stored.has(a.seq));
  return (
    <>
      {messages.map((m) =>
        m.role === "user" ? (
          <UserBubble key={m.seq} text={m.text} refs={m.references} />
        ) : (
          <AssistantBubble key={m.seq} text={m.text} tools={m.tools} actions={actions.filter((a) => a.seq === m.seq)} cards={cards} {...links} />
        ),
      )}
      {run ? (
        <>
          {runUserShown || (run.watched && !run.user) ? null : <UserBubble text={run.user?.text ?? run.userText} refs={run.user?.references ?? run.userRefs} />}
          <AssistantBubble text={run.answer} tools={run.tools} actions={liveCards} live cards={cards} {...links} />
        </>
      ) : null}
    </>
  );
}

/** How a failed turn reads, and the next step. */
export function TurnErrorState({
  error,
  cli,
  machine = "",
  onRetry,
  onProviders,
}: {
  error: TurnError;
  cli: string;
  /** A remote daemon's machine: the CLI and its login are that machine's, fixed over SSH. Empty on the host. */
  machine?: string;
  onRetry: () => void;
  onProviders: () => void;
}) {
  const name = cliName(cli);
  const login = cli === "codex" ? "codex login" : "claude";
  if (error.kind === "cancelled") {
    return (
      <div className="asst-note" role="status">
        <span>Stopped. What was said so far is kept.</span>
        <IconButton icon={RotateCw} iconSize={ICON.sm} label="Ask again" onClick={onRetry} />
      </div>
    );
  }
  const copy: Record<Exclude<TurnError["kind"], "cancelled">, { title: string; text: ReactNode; providers?: boolean; retry?: boolean }> = {
    "cli-missing": machine
      ? { title: `${name} is not installed on ${machine}`, text: `The assistant here runs ${name} on ${machine}. Connect to ${machine} over SSH, install ${name} there and log in once, then try again.`, providers: true, retry: true }
      : { title: `${name} is not installed on this computer`, text: `The assistant runs your own ${name} CLI. Install it, log in once in a terminal, then try again.`, providers: true, retry: true },
    "not-logged-in": {
      title: machine ? `${name} is not logged in on ${machine}` : `${name} is not logged in`,
      text: machine ? (
        <>
          Connect to {machine} over SSH, run <code>{login}</code> there and log in, then try again.
        </>
      ) : (
        <>
          Run <code>{login}</code> in a terminal and log in, then try again.
        </>
      ),
      providers: true,
      retry: true,
    },
    timeout: { title: "The reply took too long and was stopped", text: "Ask a narrower question, or try again.", retry: true },
    busy: { title: "A reply is already running in this thread", text: "Wait for it to finish, or stop it first." },
    failed: { title: "The reply failed", text: "Try again; if it keeps failing, check the CLI in Settings › Agents.", providers: true, retry: true },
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
          <IconButton icon={RotateCw} iconSize={ICON.sm} label="Try again" onClick={onRetry} />
        ) : null}
        {c.providers ? (
          <button type="button" className="btn ghost small-btn" onClick={onProviders}>
            Open Settings › Agents
          </button>
        ) : null}
      </div>
    </div>
  );
}
