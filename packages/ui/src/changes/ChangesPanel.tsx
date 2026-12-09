import { useRef, useState } from "react";
import { ChevronRight, RotateCw } from "lucide-react";
import type { GitChange } from "@aven/protocol";
import { fileIcon } from "../filetree/fileIcons.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { listKeys } from "../primitives/focus.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { GitChangesState } from "./gitChanges.js";
import { diffKey, groupLabel, groups, specOf, statusClass, statusWord, summary, type ChangeGroup, type DiffSpec } from "./model.js";
import "./changes.css";

const ROW = ".chg-row";

/**
 * The Changes tab: the worktree's uncommitted files in groups (Conflicts,
 * Staged, Unstaged, Untracked) with counts. A row has the git letter (as
 * in the Files tree), the name, its folder and +/- line counts; a click
 * opens its diff as a preview tab beside the file tabs, a double click or
 * Enter keeps it. Read-only: no staging or committing here.
 */
export function ChangesPanel({
  git,
  activeKey,
  onOpen,
}: {
  git: GitChangesState & { refresh: () => void };
  /** The diff tab in front, marked in the list. */
  activeKey: string | null;
  onOpen: (spec: DiffSpec, preview: boolean) => void;
}) {
  const [closed, setClosed] = useState<ReadonlySet<ChangeGroup>>(new Set());
  const list = useRef<HTMLDivElement>(null);
  const d = git.data;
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
  const total = groups.reduce((n, g) => n + d[g].length, 0);
  return (
    <>
      {head}
      {git.error ? <ErrorState message={`Refresh failed: ${git.error}`} onRetry={git.refresh} /> : null}
      {total === 0 ? (
        <EmptyState>The work tree matches HEAD. Edits, new files and conflicts show here.</EmptyState>
      ) : (
        <div className="chg-groups" ref={list} onKeyDown={(e) => listKeys(e, ROW)}>
          {groups.map((g) => {
            const items = d[g];
            if (items.length === 0) return null;
            const open = !closed.has(g);
            return (
              <section key={g} className={`chg-group chg-${g}`} aria-labelledby={`chg-${g}-h`}>
                <h3 className="chg-group-head" id={`chg-${g}-h`}>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setClosed((s) => toggle(s, g))}
                  >
                    <span className={open ? "chg-caret open" : "chg-caret"} aria-hidden>
                      <Icon icon={ChevronRight} size={ICON.sm} />
                    </span>
                    {groupLabel(g)}
                    <span className="tab-count">{items.length}</span>
                  </button>
                </h3>
                {open ? (
                  <ul className="chg-list">
                    {items.map((c) => (
                      <ChangeRow key={`${g}:${c.path}`} change={c} group={g} active={activeKey === diffKey(specOf(c, g))} onOpen={onOpen} />
                    ))}
                  </ul>
                ) : null}
              </section>
            );
          })}
          {d.truncated ? <p className="chg-notice">Showing the first 2,000 changes.</p> : null}
        </div>
      )}
      <p className="chg-foot quiet">Read-only: stage and commit from a terminal or your agent.</p>
    </>
  );
}

function ChangeRow({ change: c, group, active, onOpen }: { change: GitChange; group: ChangeGroup; active: boolean; onOpen: (s: DiffSpec, preview: boolean) => void }) {
  const slash = c.path.lastIndexOf("/");
  const name = c.path.slice(slash + 1);
  const dir = slash >= 0 ? c.path.slice(0, slash) : "";
  const spec = specOf(c, group);
  // A pure rename has nothing to count.
  const counts = c.binary ? "binary" : c.added > 0 || c.removed > 0 ? `+${c.added} −${c.removed}` : "";
  const label = `${c.path}, ${statusWord(c.status)}${c.origPath ? ` from ${c.origPath}` : ""}${c.binary ? ", binary" : c.added >= 0 ? `, ${c.added} added, ${c.removed} removed` : ""}`;
  return (
    <li>
      <button
        type="button"
        className={`chg-row ${active ? "active" : ""}`}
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
                <span className="diff-add-n">+{c.added}</span> <span className="diff-del-n">−{c.removed}</span>
              </>
            )}
          </span>
        ) : null}
        <span className={`git-mark ${statusClass(c.status)}`} aria-hidden>
          {c.status === "?" ? "U" : c.status === "U" ? "C" : c.status}
        </span>
      </button>
    </li>
  );
}

function toggle<T>(s: ReadonlySet<T>, v: T): ReadonlySet<T> {
  const n = new Set(s);
  if (n.has(v)) n.delete(v);
  else n.add(v);
  return n;
}
