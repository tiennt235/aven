import { useState, type FormEvent, type ReactNode } from "react";
import { CheckIcon, EyeIcon, FileDiffIcon, GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestDraftIcon, GitPullRequestIcon, MarkGithubIcon } from "@primer/octicons-react";
import { RotateCw, X } from "lucide-react";
import { ICON, Octicon, type OcticonGlyph } from "./icons.js";
import { KindIcon } from "./kinds/kindIcons.js";
import { kindLabel } from "./kinds/kindLabel.js";
import { useTooltip } from "./primitives/Tooltip.js";
import { IconButton } from "./primitives/IconButton.js";
import { displaySafe, pasteSafe, type PasteSafe } from "./paste.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import {
  AgentStatus,
  ChecksState,
  Mergeable,
  PullRequestState,
  ReviewDecision,
  type Agent,
  type CheckLog,
  type CheckRun,
  type PullRequest,
  type Worktree,
  type WorktreePullRequest,
} from "@aven/protocol";
import { statusLabel } from "./model.js";
import type { Store, StoreState } from "./store.js";
import { useAction } from "./useAction.js";

// --- labels ---

export function prStateKey(pr: PullRequest): "draft" | "open" | "merged" | "closed" {
  if (pr.state === PullRequestState.MERGED) return "merged";
  if (pr.state === PullRequestState.CLOSED) return "closed";
  return pr.isDraft ? "draft" : "open";
}

/** GitHub's own Octicon for each pull request state, wherever a PR state shows (panel tag, worktree badges). */
const prStateGlyph: Record<ReturnType<typeof prStateKey>, OcticonGlyph> = {
  open: GitPullRequestIcon,
  draft: GitPullRequestDraftIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
};

/** The state's Octicon, decorative: the badge or tag around it names the state in words. */
export function PrStateIcon({ pr, size = ICON.sm }: { pr: PullRequest; size?: number }) {
  return <Octicon icon={prStateGlyph[prStateKey(pr)]} size={size} />;
}

const checksText: Record<ChecksState, string> = {
  [ChecksState.UNSPECIFIED]: "unknown",
  [ChecksState.NONE]: "no checks",
  [ChecksState.PENDING]: "pending",
  [ChecksState.SUCCESS]: "passing",
  [ChecksState.FAILURE]: "failing",
};

/** The review decision in words, with GitHub's own Octicon for it (decorative: the words name it). */
const review: Record<ReviewDecision, { icon: OcticonGlyph; text: string; cls: string } | null> = {
  [ReviewDecision.UNSPECIFIED]: null,
  [ReviewDecision.NONE]: null,
  [ReviewDecision.REVIEW_REQUIRED]: { icon: EyeIcon, text: "review required", cls: "muted" },
  [ReviewDecision.APPROVED]: { icon: CheckIcon, text: "approved", cls: "ok" },
  [ReviewDecision.CHANGES_REQUESTED]: { icon: FileDiffIcon, text: "changes requested", cls: "bad" },
};

function checksClass(s: ChecksState): string {
  return s === ChecksState.FAILURE ? "bad" : s === ChecksState.PENDING ? "pending" : s === ChecksState.SUCCESS ? "ok" : "none";
}

function runClass(state: string): string {
  return /fail|error|cancel|timed_out|action_required/.test(state) ? "bad" : "pending";
}

/** "fix-login" → "Fix login": a starting point for a PR title. */
export function titleFromBranch(branch: string): string {
  const words = branch.split("/").pop()!.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : branch;
}

// --- sidebar badge ---

/** Compact PR marker for a worktree row: number in its state colour, checks dot, review icon. */
export function PrBadge({ entry }: { entry: WorktreePullRequest | undefined }) {
  const pr = entry?.pullRequest;
  if (!pr) return null;
  const r = review[pr.reviewDecision];
  const title = [
    `#${pr.number} ${displaySafe(pr.title)}`,
    `${prStateKey(pr)}`,
    `checks ${checksText[pr.checksState]}`,
    r ? r.text : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span className={`pr-badge pr-${prStateKey(pr)}`} title={title} aria-label={title}>
      <PrStateIcon pr={pr} size={12} />
      #{pr.number}
      {pr.checksState !== ChecksState.NONE && pr.checksState !== ChecksState.UNSPECIFIED ? (
        <span className={`checks-dot ${checksClass(pr.checksState)}`} aria-hidden />
      ) : null}
      {r ? (
        <span className={`review-icon ${r.cls}`}>
          <Octicon icon={r.icon} size={12} />
        </span>
      ) : null}
    </span>
  );
}

// --- worktree panel ---

export function PrPanel({
  store,
  state,
  worktree,
  onActivate,
  fallback = null,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  onActivate: (sessionId: string) => void;
  /** Shown when there is nothing to track (no GitHub origin, main checkout without a PR). */
  fallback?: ReactNode;
}) {
  const entry = state.prs.get(worktree.id);
  const gh = state.github;
  const refresh = useAction();

  if (gh && !gh.authenticated) {
    return (
      <div className="pr-panel quiet-panel">
        <EmptyState title="GitHub is not signed in">
          {gh.error ? `${gh.error}. ` : ""}Run <code>gh auth login</code> on this machine to track pull requests.
        </EmptyState>
      </div>
    );
  }
  if (!entry) {
    const err = state.errors.prs;
    return err && !worktree.isMain ? (
      <div className="pr-panel quiet-panel">
        <ErrorState message={`Pull requests: ${err}`} />
      </div>
    ) : fallback;
  }
  if (!entry.repo) return fallback; // origin is not on GitHub: nothing to track
  if (!entry.pullRequest && worktree.isMain && !entry.error) return fallback;

  const refreshBtn = (
    <IconButton
      icon={RotateCw}
      iconSize={ICON.sm}
      label={refresh.busy ? "Refreshing…" : "Refresh"}
      busy={refresh.busy}
      onClick={() => refresh.run(() => store.refreshPullRequests(worktree.id))}
    />
  );

  return (
    <section className="pr-panel" aria-label="Pull request">
      {entry.pullRequest ? (
        <PrSummary store={store} state={state} worktree={worktree} pr={entry.pullRequest} refresh={refreshBtn} onActivate={onActivate} />
      ) : worktree.isMain ? null : (
        <CreatePr store={store} worktree={worktree} repo={entry.repo} refresh={refreshBtn} />
      )}
      {entry.error ? <ErrorState message={`Last fetch failed: ${entry.error}`} onRetry={() => void refresh.run(() => store.refreshPullRequests(worktree.id))} /> : null}
      {refresh.error ? <p className="form-error">{refresh.error}</p> : null}
    </section>
  );
}

function PrSummary({
  store,
  state,
  worktree,
  pr,
  refresh,
  onActivate,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  pr: PullRequest;
  refresh: ReactNode;
  onActivate: (sessionId: string) => void;
}) {
  const key = prStateKey(pr);
  const r = review[pr.reviewDecision];
  const runs = pr.unfinishedOrFailedChecks;
  return (
    <>
      <div className="pr-row">
        <span className={`tag pr-tag pr-${key}`}>
          <PrStateIcon pr={pr} size={12} />
          {key}
        </span>
        <a className="pr-title ellipsis" href={pr.url} target="_blank" rel="noreferrer">
          <span className="muted">#{pr.number}</span> {displaySafe(pr.title)}
        </a>
        <span className="pr-facts">
          <span className="checks" title={`checks ${checksText[pr.checksState]}`}>
            <span className={`checks-dot ${checksClass(pr.checksState)}`} aria-hidden />
            {pr.checksTotal > 0 ? (
              <span>
                {pr.checksPassed}/{pr.checksTotal} passed
                {pr.checksFailed ? (
                  <>
                    , <span className="bad">{pr.checksFailed} failed</span>
                  </>
                ) : null}
                {pr.checksPending ? `, ${pr.checksPending} pending` : null}
              </span>
            ) : (
              checksText[pr.checksState]
            )}
          </span>
          {r ? (
            <span className="review">
              <span className={`review-icon ${r.cls}`}>
                <Octicon icon={r.icon} size={ICON.sm} />
              </span>
              <span className={r.cls === "bad" ? "bad" : undefined}>{r.text}</span>
            </span>
          ) : null}
          {pr.unresolvedThreads > 0 ? (
            <span>
              {pr.unresolvedThreads} unresolved thread{pr.unresolvedThreads === 1 ? "" : "s"}
            </span>
          ) : null}
          {pr.state === PullRequestState.OPEN ? <MergeState m={pr.mergeable} /> : null}
          <GithubLink href={pr.url} label={`Open #${pr.number} on GitHub`} />
          {refresh}
        </span>
      </div>
      {runs.length > 0 ? (
        <ul className="check-runs">
          {runs.map((run) => (
            <CheckRunRow key={run.name} store={store} state={state} worktree={worktree} run={run} onActivate={onActivate} />
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** An icon link to a page on GitHub: GitHub's own mark, the label as its accessible name and tooltip. */
function GithubLink({ href, label }: { href: string; label: string }) {
  const { anchorProps, tooltip } = useTooltip<HTMLAnchorElement>(label, false);
  return (
    <>
      <a className="icon-btn" href={href} target="_blank" rel="noreferrer" aria-label={label} {...anchorProps}>
        <Octicon icon={MarkGithubIcon} size={ICON.sm} />
      </a>
      {tooltip}
    </>
  );
}

function MergeState({ m }: { m: Mergeable }) {
  if (m === Mergeable.CONFLICTING) return <span className="bad">conflicts</span>;
  if (m === Mergeable.MERGEABLE) return <span className="ok">mergeable</span>;
  return <span className="muted">mergeability unknown</span>;
}

/** Agents of a worktree that can take a prompt right now, most recently active first. */
export function readyAgents(state: StoreState, worktreeId: string): Agent[] {
  return [...state.agents.values()]
    .filter((a) => a.worktreeId === worktreeId && (a.status === AgentStatus.IDLE || a.status === AgentStatus.NEEDS_INPUT))
    .sort((a, b) => Number(b.updatedAtUnixMs - a.updatedAtUnixMs));
}

/**
 * The prompt sent to an agent for a failed check, and what was removed to
 * make it safe to paste. The log, check name and URL come from CI and
 * anyone who can post a status, so none of them may end the paste early
 * or carry keys (pasteSafe).
 */
export function logPrompt(log: CheckLog): PasteSafe {
  const name = pasteSafe(log.checkName);
  const url = pasteSafe(log.url);
  const body = pasteSafe(log.text);
  const prompt = `The CI check "${name.text}" failed on this branch${url.text ? ` (${url.text})` : ""}. The end of its log is below. Find the cause and fix it.\n\n${body.text.trimEnd()}\n`;
  // The joined parts cannot form a marker: none holds an ESC any more.
  const removed = [name.removed && `from the check name: ${name.removed}`, url.removed && `from the URL: ${url.removed}`, body.removed]
    .filter(Boolean)
    .join("; ");
  return { text: prompt, removed };
}

/** The row's note after a send: where it went, and what the paste left out. */
function sentNote(what: string, p: PasteSafe): string {
  return p.removed ? `${what} Removed ${p.removed}.` : what;
}

/**
 * Types text into an agent's terminal as one paste, then presses Enter.
 * Bracketed paste keeps the log's newlines from submitting early; Claude
 * Code and Codex both enable it. As a submit, the daemon writes the Enter
 * on its own after a pause: one that arrives with the paste joins it and
 * the message is left unsent.
 */
export async function sendToAgent(store: Store, agent: Agent, text: string): Promise<void> {
  const enc = new TextEncoder();
  await store.writeSession(agent.sessionId, enc.encode(`\x1b[200~${text}\x1b[201~\r`), { submit: true });
}

function CheckRunRow({
  store,
  state,
  worktree,
  run,
  onActivate,
}: {
  store: Store;
  state: StoreState;
  worktree: Worktree;
  run: CheckRun;
  onActivate: (sessionId: string) => void;
}) {
  const failed = runClass(run.state) === "bad";
  // Shown cleaned; the raw name still picks the check for get_check_log.
  const name = displaySafe(run.name);
  const action = useAction();
  const [log, setLog] = useState<CheckLog | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const send = async () => {
    setNote(null);
    const l = await action.run(() => store.getCheckLog(worktree.id, run.name));
    if (!l) return;
    const target = readyAgents(state, worktree.id)[0];
    if (!target) return setLog(l); // let the user choose
    const p = logPrompt(l);
    const ok = await action.run(async () => (await sendToAgent(store, target, p.text), true));
    if (ok) {
      setNote(sentNote(`Sent to ${kindLabel(target.kind, state.agentKinds)}.`, p));
      onActivate(target.sessionId);
    }
  };

  const sendTo = async (a: Agent) => {
    const p = logPrompt(log!);
    const ok = await action.run(async () => (await sendToAgent(store, a, p.text), true));
    if (ok) {
      setLog(null);
      setNote(sentNote(`Sent to ${kindLabel(a.kind, state.agentKinds)}.`, p));
      onActivate(a.sessionId);
    }
  };
  const startWith = async (kind: string) => {
    const p = logPrompt(log!);
    const a = await action.run(() => store.startAgent(worktree.id, kind, p.text, 120, 32));
    if (a) {
      setLog(null);
      setNote(sentNote(`Started ${kindLabel(a.kind, state.agentKinds)} with the log.`, p));
      onActivate(a.sessionId);
    }
  };

  const busyAgents = [...state.agents.values()].filter(
    (a) => a.worktreeId === worktree.id && (a.status === AgentStatus.WORKING || a.status === AgentStatus.STARTING),
  );
  const kinds = (state.agentKinds ?? []).filter((k) => k.installed);

  return (
    <li className="check-run">
      <div className="row">
        <span className={`checks-dot ${runClass(run.state)}`} aria-hidden />
        {run.url ? (
          <a href={run.url} target="_blank" rel="noreferrer">
            {name}
          </a>
        ) : (
          <span>{name}</span>
        )}
        <span className="muted small">{run.state.replace(/_/g, " ")}</span>
        {failed ? (
          <button type="button" className="btn small-btn" disabled={action.busy} onClick={send}>
            Send log to agent
          </button>
        ) : null}
        {note ? <span className="quiet">{note}</span> : null}
        {action.error ? <span className="form-error">{action.error}</span> : null}
      </div>
      {log ? (
        <div className="send-choice" role="group" aria-label={`Send ${name} log`}>
          <span className="quiet">No agent here is waiting for input.</span>
          {busyAgents.map((a) => (
            <button key={a.id} type="button" className="btn small-btn" onClick={() => sendTo(a)}>
              <KindIcon kind={a.kind} size={ICON.sm} />
              Send to {kindLabel(a.kind, state.agentKinds)} ({statusLabel(a.status)})
            </button>
          ))}
          {kinds.map((k) => (
            <button key={k.id} type="button" className="btn small-btn" onClick={() => startWith(k.id)}>
              <KindIcon kind={k.id} size={ICON.sm} />
              Start {k.displayName} with the log
            </button>
          ))}
          <IconButton icon={X} iconSize={ICON.sm} label="Cancel" onClick={() => setLog(null)} />
        </div>
      ) : null}
    </li>
  );
}

function CreatePr({ store, worktree, repo, refresh }: { store: Store; worktree: Worktree; repo: string; refresh: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(() => titleFromBranch(worktree.branch));
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const pr = await run(() => store.createPullRequest(worktree.id, title.trim(), body, draft));
    if (pr) setOpen(false);
  };

  if (!open) {
    return (
      <div className="pr-row">
        <span className="muted">
          No pull request for <code>{worktree.branch}</code> on {repo}.
        </span>
        <span className="pr-facts">
          <button type="button" className="btn small-btn" onClick={() => setOpen(true)}>
            <Octicon icon={GitPullRequestIcon} size={ICON.sm} />
            Create PR
          </button>
          {refresh}
        </span>
      </div>
    );
  }
  return (
    <form className="pr-form" onSubmit={submit} aria-label="Create pull request">
      <input className="input" aria-label="PR title" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
      <textarea className="input" aria-label="PR body" rows={4} placeholder="Description (optional)" value={body} onChange={(e) => setBody(e.target.value)} />
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
          Draft
        </label>
        <button type="submit" className="btn primary" disabled={busy || !title.trim()}>
          {busy ? "Creating…" : "Create pull request"}
        </button>
        <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
    </form>
  );
}
