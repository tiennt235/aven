import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { GitPullRequestIcon } from "@primer/octicons-react";
import { PanelTop } from "lucide-react";
import type { AgentChatState, AvenClient, ChatArtifact, ChatShell, ChatShellOutput, PullRequest } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON, Octicon } from "../icons.js";
import { useOverlay } from "../overlay.js";
import { displaySafe } from "../paste.js";
import { prStateKey, PrStateIcon } from "../pr.js";
import { Dialog } from "../primitives/Dialog.js";
import { ErrorState, LoadingState } from "../primitives/States.js";
import { formatBytes } from "../updates/useUpdates.js";
import { artifactMeta, lastLine, runningFor } from "./model.js";
import "./status.css";

/** How often an open list or output view reads the shells' output again. */
const OUTPUT_MS = 2000;
/** How much of a shell's output the list reads for its last line. */
const LAST_LINE_BYTES = 4096;
/** Artifacts listed before "N more…". */
const FIRST_ARTIFACTS = 3;

/**
 * What Claude Code's footer shows, beside the model in the composer (docs/chat.md "Footer items"): the pull request,
 * the shells running in the background and the artifacts published. Only what exists shows. The PR opens on GitHub;
 * the other two open a list over the composer.
 */
export function ComposerStatus({
  client,
  agentId,
  state: st,
  narrow,
  pullRequest,
  onTerminal,
  onGone,
}: {
  client: AvenClient | null;
  agentId: string;
  state: AgentChatState | null;
  narrow: boolean;
  /** The worktree's tracked pull request, for the state of the one the footer names. */
  pullRequest?: PullRequest;
  onTerminal: () => void;
  /** The list that held focus closed because nothing is left to list. */
  onGone: () => void;
}) {
  const [open, setOpen] = useState<"shells" | "artifacts" | null>(null);
  const [output, setOutput] = useState<ChatShell | null>(null);
  const [said, setSaid] = useState("");
  const shellsButton = useRef<HTMLButtonElement>(null);
  const pr = st?.pullRequest;
  const shells = st?.runningShells ?? 0;
  const artifacts = st?.publishedArtifacts ?? 0;
  // The last shell ended while its list was open: the list goes, and focus must not fall to the page.
  const openNow = open === "shells" && !shells ? null : open;
  useEffect(() => {
    if (open === "shells" && !shells) {
      setOpen(null);
      if (document.activeElement === document.body) onGone();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the count reaches 0
  }, [open, shells]);
  // Kept when the last item goes, so "Stopped …" is still read out.
  const live = (
    <span key="said" className="visually-hidden" aria-live="polite">
      {said}
    </span>
  );
  if (!pr && !shells && !artifacts && !output) return <>{live}</>;
  const tracked = pr && pullRequest?.number === pr.number ? pullRequest : undefined;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  return (
    <>
      {live}
      <div className="chat-extras">
        {pr || shells || artifacts ? <span className="chat-extras-sep" aria-hidden /> : null}
        {pr ? <PrChip number={pr.number} url={pr.url} tracked={tracked} narrow={narrow} /> : null}
        {shells ? (
          <Chip
            id="shells"
            title="Background shells"
            name={`${plural(shells, "background shell")} running`}
            open={openNow === "shells"}
            setOpen={(o) => setOpen(o ? "shells" : null)}
            button={shellsButton}
            label={
              <>
                <span className="chat-shell-dot" aria-hidden />
                {narrow ? shells : plural(shells, "shell")}
              </>
            }
          >
            <ShellList
              client={client}
              agentId={agentId}
              shells={st!.shells}
              count={shells}
              onTerminal={onTerminal}
              onOutput={(s) => {
                setOpen(null);
                setOutput(s);
              }}
              onStopped={(s) => setSaid(`Stopped ${s.description || s.command}`)}
            />
          </Chip>
        ) : null}
        {artifacts ? (
          <Chip
            id="artifacts"
            title="Artifacts from this chat"
            name={`${plural(artifacts, "artifact")} from this chat`}
            open={openNow === "artifacts"}
            setOpen={(o) => setOpen(o ? "artifacts" : null)}
            label={
              <>
                <Icon icon={PanelTop} size={ICON.sm} />
                {narrow ? artifacts : plural(artifacts, "artifact")}
              </>
            }
          >
            <ArtifactList artifacts={st!.artifacts} count={artifacts} onTerminal={onTerminal} />
          </Chip>
        ) : null}
        {output && client ? (
          <ShellOutputDialog
            client={client}
            agentId={agentId}
            shell={output}
            running={st?.shells.some((s) => s.id === output.id) ?? false}
            onClose={() => setOutput(null)}
            returnFocus={() => (shellsButton.current ? shellsButton.current.focus() : onGone())}
          />
        ) : null}
      </div>
    </>
  );
}

/** "PR #193" in its state's colour when Aven tracks it (merged purple stays for merged ones), a link to GitHub. */
function PrChip({ number, url, tracked, narrow }: { number: number; url: string; tracked: PullRequest | undefined; narrow: boolean }) {
  const state = tracked ? prStateKey(tracked) : "";
  const body = (
    <>
      {tracked ? <PrStateIcon pr={tracked} /> : <Octicon icon={GitPullRequestIcon} size={ICON.sm} />}
      {narrow ? `#${number}` : `PR #${number}`}
    </>
  );
  const name = `Pull request #${number}${state ? `, ${state}` : ""}`;
  const cls = `chat-extra ${state ? `pr-${state}` : ""}`;
  const title = tracked ? displaySafe(tracked.title) : undefined;
  if (!/^https:\/\//.test(url)) {
    return (
      <span className={`${cls} plain`} title={title}>
        {body}
      </span>
    );
  }
  return (
    <a className={cls} href={url} target="_blank" rel="noreferrer" aria-label={`${name}, open on GitHub`} title={title ?? "Open on GitHub"}>
      {body}
    </a>
  );
}

/** A quiet button of the row and the list it opens over the composer. */
function Chip({
  id,
  title,
  name,
  label,
  open,
  setOpen,
  button: given,
  children,
}: {
  id: string;
  title: string;
  name: string;
  label: ReactNode;
  open: boolean;
  setOpen: (open: boolean) => void;
  button?: React.RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const own = useRef<HTMLButtonElement>(null);
  const button = given ?? own;
  const pop = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(0);
  useOverlay(pop, open);
  // Over its button, kept inside the composer (its positioned ancestor).
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = pop.current?.offsetParent;
      if (!box || !button.current || !pop.current) return;
      const at = button.current.getBoundingClientRect().left - box.getBoundingClientRect().left;
      setLeft(Math.max(0, Math.min(at, box.clientWidth - pop.current.offsetWidth)));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, button]);
  const close = useRef(setOpen);
  close.current = setOpen;
  useEffect(() => {
    if (!open) return;
    const inside = (n: Node | null) => Boolean(pop.current?.contains(n) || button.current?.contains(n));
    const down = (e: MouseEvent) => inside(e.target as Node) || close.current(false);
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape closes the list first, not the agent's turn.
      e.preventDefault();
      e.stopPropagation();
      const back = inside(document.activeElement) || document.activeElement === document.body;
      close.current(false);
      if (back) button.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open, button]);
  return (
    <>
      <button ref={button} type="button" className="chat-extra" data-extra={id} aria-label={name} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open ? (
        <div ref={pop} className="chat-extras-pop" role="dialog" aria-label={title} style={{ left }}>
          <span className="chat-mode-h" aria-hidden>
            {title}
          </span>
          {children}
        </div>
      ) : null}
    </>
  );
}

/** The time, kept current while a list or an output view shows. */
function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The end of a shell's output, read again while `follow`. */
function useShellOutput(client: AvenClient | null, agentId: string, shellId: string, maxBytes: number, follow: boolean) {
  const [out, setOut] = useState<ChatShellOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const o = await client.readAgentShell(agentId, shellId, maxBytes);
        if (!live) return;
        setOut(o);
        setError(null);
      } catch (e) {
        if (live) setError(describeError(e));
      }
      if (live && follow) timer = setTimeout(() => void read(), OUTPUT_MS);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, agentId, shellId, maxBytes, follow]);
  return { out, error };
}

/** Those the footer counts and the transcript does not name, such as a sub-agent's. */
function Unlisted({ n, onTerminal }: { n: number; onTerminal: () => void }) {
  if (n <= 0) return null;
  return (
    <p className="chat-extras-more">
      {n} more, listed only in the terminal
      <button type="button" className="link-btn" onClick={onTerminal}>
        Show terminal
      </button>
    </p>
  );
}

function ShellList({
  client,
  agentId,
  shells,
  count,
  onTerminal,
  onOutput,
  onStopped,
}: {
  client: AvenClient | null;
  agentId: string;
  shells: ChatShell[];
  count: number;
  onTerminal: () => void;
  onOutput: (s: ChatShell) => void;
  onStopped: (s: ChatShell) => void;
}) {
  const now = useNow();
  return (
    <>
      {shells.length ? (
        <ul className="chat-extras-list">
          {shells.map((s) => (
            <ShellRow key={s.id} client={client} agentId={agentId} shell={s} now={now} onOutput={() => onOutput(s)} onStopped={() => onStopped(s)} />
          ))}
        </ul>
      ) : null}
      <Unlisted n={count - shells.length} onTerminal={onTerminal} />
    </>
  );
}

function ShellRow({ client, agentId, shell: s, now, onOutput, onStopped }: { client: AvenClient | null; agentId: string; shell: ChatShell; now: number; onOutput: () => void; onStopped: () => void }) {
  const { out } = useShellOutput(client, agentId, s.id, LAST_LINE_BYTES, true);
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const last = out ? lastLine(out.text) : "";
  const name = s.description || s.command;
  const stop = async () => {
    if (!client) return;
    setStopping(true);
    setError(null);
    try {
      await client.stopAgentShell(agentId, s.id);
      onStopped();
    } catch (e) {
      setError(describeError(e));
      setStopping(false);
      setAsking(false);
    }
  };
  const cancel = () => {
    setAsking(false);
    requestAnimationFrame(() => stopButton.current?.focus());
  };
  return (
    <li className="chat-extras-row">
      <span className="chat-shell-dot" aria-hidden />
      <div className="chat-extras-text">
        <code title={s.command}>{s.command}</code>
        <small title={last || undefined}>{[s.description, runningFor(now - Number(s.startedAtUnixMs)), last ? `“${last}”` : ""].filter(Boolean).join(" · ")}</small>
        {error ? (
          <small className="bad" role="alert">
            Not stopped: {error}
          </small>
        ) : null}
      </div>
      {asking ? (
        <div className="chat-extras-actions" role="group" aria-label={`Stop ${name}?`}>
          <span>{stopping ? "Stopping…" : "Stop it?"}</span>
          <button type="button" className="btn danger" disabled={stopping} onClick={() => void stop()}>
            Stop
          </button>
          <button type="button" className="btn ghost" autoFocus disabled={stopping} onClick={cancel}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="chat-extras-actions">
          <button type="button" className="btn" aria-label={`Output of ${name}`} onClick={onOutput}>
            Output
          </button>
          <button ref={stopButton} type="button" className="btn" aria-label={`Stop ${name}`} onClick={() => setAsking(true)}>
            Stop
          </button>
        </div>
      )}
    </li>
  );
}

function ArtifactList({ artifacts, count, onTerminal }: { artifacts: ChatArtifact[]; count: number; onTerminal: () => void }) {
  const [all, setAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const now = Date.now();
  const shown = all ? artifacts : artifacts.slice(0, FIRST_ARTIFACTS);
  const more = artifacts.length - shown.length;
  return (
    <>
      {shown.length ? (
        <ul className="chat-extras-list" ref={list}>
          {shown.map((a) => (
            <li key={a.url} className="chat-extras-row">
              <div className="chat-extras-text">
                <span title={displaySafe(a.title)}>{displaySafe(a.title) || "Untitled artifact"}</span>
                <small>{artifactMeta(a, now)}</small>
              </div>
              <a className="btn" href={a.url} target="_blank" rel="noreferrer" aria-label={`Open ${displaySafe(a.title) || "untitled artifact"}`}>
                Open
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {more > 0 ? (
        <button
          type="button"
          className="chat-extras-more"
          onClick={() => {
            setAll(true);
            // The button goes: focus moves to the first of the rows it showed.
            requestAnimationFrame(() => list.current?.querySelectorAll<HTMLElement>("a.btn")[FIRST_ARTIFACTS]?.focus());
          }}
        >
          {more} more…
        </button>
      ) : null}
      {more <= 0 ? <Unlisted n={count - artifacts.length} onTerminal={onTerminal} /> : null}
    </>
  );
}

/** A shell's output, following its end while it runs and the reader is there. */
function ShellOutputDialog({ client, agentId, shell: s, running, onClose, returnFocus }: { client: AvenClient; agentId: string; shell: ChatShell; running: boolean; onClose: () => void; returnFocus: () => void }) {
  const { out, error } = useShellOutput(client, agentId, s.id, 0, running);
  const now = useNow();
  const pre = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = pre.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [out]);
  return createPortal(
    <Dialog title={s.description || "Background shell"} onClose={onClose} wide className="chat-shell-output" returnFocus={returnFocus}>
      <code className="chat-shell-command">{s.command}</code>
      {out ? (
        <pre
          ref={pre}
          className="chat-code out cmd"
          tabIndex={0}
          aria-label="Output"
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {out.text || (running ? "No output yet" : "No output")}
        </pre>
      ) : error ? (
        <ErrorState message={error} />
      ) : (
        <LoadingState label="Reading the output…" />
      )}
      <div className="row chat-viewer-actions">
        <small className="chat-shell-foot">
          {[running ? `Running for ${runningFor(now - Number(s.startedAtUnixMs))}` : "Ended", out?.cut ? `the end of ${formatBytes(Number(out.size))}` : ""].filter(Boolean).join(" · ")}
          {out && error ? ` · Not updating: ${error}` : ""}
        </small>
        <button type="button" className="btn primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>,
    document.body,
  );
}
