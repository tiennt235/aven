import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronRight, Minus, Plus, RotateCw, Undo2, X } from "lucide-react";
import type { AvenClient, GitChange } from "@aven/protocol";
import { describeError } from "../errors.js";
import { fileIcon } from "../filetree/fileIcons.js";
import { Icon, ICON } from "../icons.js";
import { isMac } from "../nav.js";
import { IconButton } from "../primitives/IconButton.js";
import { listKeys } from "../primitives/focus.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { GitChangesState } from "./gitChanges.js";
import {
  diffKey,
  listGroupItems,
  listGroupLabel,
  listGroups,
  specOf,
  statusClass,
  statusWord,
  summary,
  type ChangeGroup,
  type DiffSpec,
  type ListGroup,
} from "./model.js";
import "./changes.css";

const ROW = ".chg-row";

/** Commit message drafts by machine/worktree: they survive tab and worktree switches. */
const drafts = new Map<string, string>();

/** For tests: forget the drafts. */
export function resetCommitDrafts() {
  drafts.clear();
}

/** The staging calls, bound to one worktree; null: not connected. */
export interface GitActions {
  stage(paths: string[] | "all"): Promise<void>;
  unstage(paths: string[] | "all"): Promise<void>;
  discard(path: string, untracked: boolean): Promise<void>;
  commit(message: string): Promise<{ shortSha: string; subject: string }>;
}

export function gitActions(client: AvenClient, worktreeId: string): GitActions {
  const scope = (paths: string[] | "all") => (paths === "all" ? { worktreeId, all: true } : { worktreeId, paths });
  return {
    stage: (paths) => client.gitStage(scope(paths)),
    unstage: (paths) => client.gitUnstage(scope(paths)),
    discard: (path, untracked) => client.gitDiscard({ worktreeId, paths: [path], deleteUntracked: untracked }),
    commit: (message) => client.gitCommit({ worktreeId, message }),
  };
}

/**
 * The Changes tab: the worktree's uncommitted files in sections
 * (Conflicts, Staged, Changes) with counts. A row has the git letter (as
 * in the Files tree), the name, its folder and +/- line counts; a click
 * opens its diff as a preview tab beside the file tabs, a double click or
 * Enter keeps it. Each row stages, unstages or discards (with an inline
 * confirm); each section stages or unstages all. Under the list, a commit
 * message and Commit, which runs the user's git (hooks and signing apply).
 */
export function ChangesPanel({
  git,
  activeKey,
  onOpen,
  actions,
  draftKey,
}: {
  git: GitChangesState & { refresh: () => void };
  /** The diff tab in front, marked in the list. */
  activeKey: string | null;
  onOpen: (spec: DiffSpec, preview: boolean) => void;
  actions: GitActions | null;
  /** machine/worktree: keys the commit message draft. */
  draftKey: string;
}) {
  const [closed, setClosed] = useState<ReadonlySet<ListGroup>>(new Set());
  /** Rows (group:path) with a staging call in flight. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [opError, setOpError] = useState<string | null>(null);
  /** The row whose Discard asks first. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  /** After a row moves away, focus goes to the row now at its place. */
  const refocus = useRef<number | null>(null);
  const d = git.data;

  useEffect(() => {
    const i = refocus.current;
    if (i === null || !list.current) return;
    refocus.current = null;
    const rows = [...list.current.querySelectorAll<HTMLElement>(ROW)];
    const to = rows[Math.min(i, rows.length - 1)] ?? list.current.closest(".ctx-changes")?.querySelector<HTMLElement>(".chg-msg");
    to?.focus();
  }, [git.seq]);

  const run = async (keys: string[], op: () => Promise<void>, from?: HTMLElement | null) => {
    if (!actions) return;
    const row = from?.closest("li")?.querySelector<HTMLElement>(ROW);
    const rows = list.current ? [...list.current.querySelectorAll<HTMLElement>(ROW)] : [];
    const at = row ? rows.indexOf(row) : -1;
    setBusy((s) => new Set([...s, ...keys]));
    setOpError(null);
    try {
      await op();
      const f = document.activeElement;
      if (at >= 0 && (f === document.body || f === from || (f && list.current?.contains(f)))) refocus.current = at;
    } catch (e) {
      setOpError(describeError(e));
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        for (const k of keys) n.delete(k);
        return n;
      });
      git.refresh();
    }
  };

  const head = (
    <div className="chg-head">
      <span className="chg-summary" role="status">
        {d ? summary(d) || "No uncommitted changes" : git.loading ? "" : " "}
      </span>
      <IconButton icon={RotateCw} label="Refresh changes" onClick={git.refresh} />
    </div>
  );
  if (git.unsupported) return <EmptyState>This machine's daemon is older and cannot list changes. Update Aven on it.</EmptyState>;
  if (!d) {
    return (
      <>
        {head}
        {git.error ? <ErrorState message={git.error} onRetry={git.refresh} /> : <LoadingState label="Reading git status…" />}
      </>
    );
  }
  const total = d.conflicted.length + d.staged.length + d.unstaged.length + d.untracked.length;
  return (
    <>
      {head}
      {git.error ? <ErrorState message={`Refresh failed: ${git.error}`} onRetry={git.refresh} /> : null}
      {opError ? (
        <div className="chg-op-error" role="alert">
          <span>{opError}</span>
          <IconButton icon={X} label="Dismiss" iconSize={ICON.sm} onClick={() => setOpError(null)} />
        </div>
      ) : null}
      {total === 0 ? (
        <EmptyState>The work tree matches HEAD. Edits, new files and conflicts show here.</EmptyState>
      ) : (
        <div className="chg-groups" ref={list} onKeyDown={(e) => listKeys(e, ROW)}>
          {listGroups.map((g) => {
            const items = listGroupItems(d, g);
            if (items.length === 0) return null;
            const open = !closed.has(g);
            const allKeys = items.map((it) => `${it.group}:${it.change.path}`);
            const groupBusy = allKeys.some((k) => busy.has(k));
            return (
              <section key={g} className={`chg-group chg-${g}`} aria-labelledby={`chg-${g}-h`}>
                <div className="chg-group-bar">
                  <h3 className="chg-group-head" id={`chg-${g}-h`}>
                    <button type="button" aria-expanded={open} onClick={() => setClosed((s) => toggle(s, g))}>
                      <span className={open ? "chg-caret open" : "chg-caret"} aria-hidden>
                        <Icon icon={ChevronRight} size={ICON.sm} />
                      </span>
                      {listGroupLabel(g)}
                      <span className="tab-count">{items.length}</span>
                    </button>
                  </h3>
                  {actions && g === "staged" ? (
                    <IconButton
                      icon={Minus}
                      iconSize={ICON.sm}
                      label="Unstage all"
                      disabled={groupBusy}
                      onClick={() => void run(allKeys, () => actions.unstage("all"))}
                    />
                  ) : null}
                  {actions && g === "changes" ? (
                    <IconButton
                      icon={Plus}
                      iconSize={ICON.sm}
                      label="Stage all changes"
                      disabled={groupBusy}
                      onClick={() => void run(allKeys, () => actions.stage(items.map((it) => it.change.path)))}
                    />
                  ) : null}
                </div>
                {open ? (
                  <ul className="chg-list">
                    {items.map(({ change: c, group }) => {
                      const k = `${group}:${c.path}`;
                      return (
                        <ChangeRow
                          key={k}
                          change={c}
                          group={group}
                          active={activeKey === diffKey(specOf(c, group))}
                          busy={busy.has(k)}
                          confirming={confirming === k}
                          onOpen={onOpen}
                          onStage={actions && group !== "staged" ? (el) => void run([k], () => actions.stage([c.path]), el) : null}
                          onUnstage={actions && group === "staged" ? (el) => void run([k], () => actions.unstage([c.path]), el) : null}
                          onDiscard={actions && (group === "unstaged" || group === "untracked") ? () => setConfirming(k) : null}
                          onConfirm={(el) => {
                            setConfirming(null);
                            void run([k], () => actions!.discard(c.path, group === "untracked"), el);
                          }}
                          onCancel={() => setConfirming(null)}
                        />
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            );
          })}
          {d.truncated ? <p className="chg-notice">Showing the first 2,000 changes.</p> : null}
        </div>
      )}
      {actions ? <CommitBox key={draftKey} draftKey={draftKey} staged={d.staged.length} commit={actions.commit} onDone={git.refresh} /> : null}
    </>
  );
}

function ChangeRow({
  change: c,
  group,
  active,
  busy,
  confirming,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
  onConfirm,
  onCancel,
}: {
  change: GitChange;
  group: ChangeGroup;
  active: boolean;
  busy: boolean;
  confirming: boolean;
  onOpen: (s: DiffSpec, preview: boolean) => void;
  onStage: ((from: HTMLElement) => void) | null;
  onUnstage: ((from: HTMLElement) => void) | null;
  onDiscard: (() => void) | null;
  onConfirm: (from: HTMLElement | null) => void;
  onCancel: () => void;
}) {
  const discardBtn = useRef<HTMLButtonElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) cancelBtn.current?.focus();
    else if (wasConfirming.current && document.activeElement === document.body) discardBtn.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const slash = c.path.lastIndexOf("/");
  const name = c.path.slice(slash + 1);
  const dir = slash >= 0 ? c.path.slice(0, slash) : "";
  const spec = specOf(c, group);
  const untracked = group === "untracked";
  // A pure rename has nothing to count; a side with no lines is left out ("+12", not "+12 −0").
  const counts = c.binary ? "binary" : c.added > 0 || c.removed > 0 ? `+${c.added} −${c.removed}` : "";
  const label = `${c.path}, ${statusWord(c.status)}${c.origPath ? ` from ${c.origPath}` : ""}${c.binary ? ", binary" : c.added >= 0 ? countWords(c.added, c.removed) : ""}`;
  const cancel = () => {
    onCancel();
    discardBtn.current?.focus();
  };
  return (
    <li>
      <div className={`chg-line ${active ? "active" : ""} ${busy ? "busy" : ""} ${confirming ? "asking" : ""}`}>
        <button
          type="button"
          className="chg-row"
          aria-label={label}
          aria-current={active || undefined}
          title={c.origPath ? `${c.origPath} → ${c.path}` : c.path}
          onClick={(e) => e.detail < 2 && onOpen(spec, true)}
          onDoubleClick={() => onOpen(spec, false)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            onOpen(spec, false);
          }}
        >
          <span className="file-icon" aria-hidden>
            <Icon icon={fileIcon(name)} />
          </span>
          <span className="chg-name">{name}</span>
          <span className="chg-dir">{dir}</span>
          {counts ? (
            <span className="chg-n" aria-hidden>
              {c.binary ? (
                counts
              ) : (
                <>
                  {c.added > 0 ? <span className="diff-add-n">+{c.added}</span> : null}
                  {c.added > 0 && c.removed > 0 ? " " : null}
                  {c.removed > 0 ? <span className="diff-del-n">−{c.removed}</span> : null}
                </>
              )}
            </span>
          ) : null}
        </button>
        <span className="chg-acts">
          {onDiscard ? (
            <IconButton
              ref={discardBtn}
              icon={Undo2}
              iconSize={ICON.sm}
              label={untracked ? `Delete ${c.path}` : `Discard changes to ${c.path}`}
              disabled={busy}
              onClick={onDiscard}
            />
          ) : null}
          {onStage ? (
            <IconButton
              icon={group === "conflicted" ? Check : Plus}
              iconSize={ICON.sm}
              label={group === "conflicted" ? `Mark ${c.path} resolved` : `Stage ${c.path}`}
              disabled={busy}
              onClick={(e) => onStage(e.currentTarget)}
            />
          ) : null}
          {onUnstage ? <IconButton icon={Minus} iconSize={ICON.sm} label={`Unstage ${c.path}`} disabled={busy} onClick={(e) => onUnstage(e.currentTarget)} /> : null}
        </span>
        <span className={`git-mark ${statusClass(c.status)}`} aria-hidden>
          {c.status === "?" ? "U" : c.status === "U" ? "C" : c.status}
        </span>
      </div>
      {confirming ? (
        <div
          className="confirm slim chg-confirm"
          role="alertdialog"
          aria-label={untracked ? "Confirm delete" : "Confirm discard"}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            cancel();
          }}
        >
          <span className="chg-confirm-text">
            {untracked ? (
              <>
                Delete <code>{name}</code>? It was never committed, so this can't be undone.
              </>
            ) : (
              <>
                Discard changes to <code>{name}</code>? This can't be undone.
              </>
            )}
          </span>
          <span className="chg-confirm-btns">
            <button type="button" className="btn danger" onClick={() => onConfirm(discardBtn.current)}>
              {untracked ? "Delete file" : "Discard changes"}
            </button>
            <button type="button" className="btn ghost" ref={cancelBtn} onClick={cancel}>
              Cancel
            </button>
          </span>
        </div>
      ) : null}
    </li>
  );
}

/** The commit message, Commit, and git's answer. */
function CommitBox({
  draftKey,
  staged,
  commit,
  onDone,
}: {
  draftKey: string;
  staged: number;
  commit: GitActions["commit"];
  onDone: () => void;
}) {
  const [message, setMessage] = useState(() => drafts.get(draftKey) ?? "");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const empty = message.trim() === "";
  const can = staged > 0 && !empty && !running;
  const keys = isMac() ? "⌘↩" : "Ctrl+Enter";

  const edit = (v: string) => {
    setMessage(v);
    setDone(null);
    if (v) drafts.set(draftKey, v);
    else drafts.delete(draftKey);
  };

  const submit = async () => {
    if (!can) return;
    setRunning(true);
    setError(null);
    setDone(null);
    try {
      const r = await commit(message);
      drafts.delete(draftKey);
      setMessage("");
      setDone(`Committed ${r.shortSha}: ${r.subject}`);
      onDone();
    } catch (e) {
      setError(describeError(e));
      onDone();
    } finally {
      setRunning(false);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || !(isMac() ? e.metaKey : e.ctrlKey)) return;
    e.preventDefault();
    void submit();
  };

  const hint = staged === 0 ? "Stage changes to commit them." : `${staged} staged · ${keys} to commit`;
  return (
    <form
      className="chg-commit"
      aria-label="Commit"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={field}
        className="input chg-msg"
        aria-label="Commit message"
        aria-describedby="chg-commit-hint"
        placeholder="Commit message"
        rows={3}
        spellCheck
        value={message}
        readOnly={running}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={onKey}
      />
      {error ? (
        <div className="chg-commit-error" role="alert">
          <p>Git did not commit:</p>
          <pre>{error}</pre>
        </div>
      ) : null}
      <div className="chg-commit-bar">
        <span className="chg-commit-hint" id="chg-commit-hint" role="status" title={done ?? undefined}>
          {done ?? hint}
        </span>
        <button type="submit" className="btn primary" disabled={!can} aria-disabled={!can}>
          {running ? "Committing…" : "Commit"}
        </button>
      </div>
    </form>
  );
}

function toggle<T>(s: ReadonlySet<T>, v: T): ReadonlySet<T> {
  const n = new Set(s);
  if (n.has(v)) n.delete(v);
  else n.add(v);
  return n;
}

/** ", 3 added, 1 removed" for a row's accessible name, without a zero side. */
function countWords(added: number, removed: number): string {
  return [added > 0 ? `, ${added} added` : "", removed > 0 ? `, ${removed} removed` : ""].join("");
}
