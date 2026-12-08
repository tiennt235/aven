import { Fragment, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ChecksState, PullRequestState, ReviewDecision, type Project, type WorktreePullRequest } from "@aven/protocol";
import type { MachineEntry } from "./fleet.js";
import { AddProjectForm, type PickDirectory } from "./forms.js";
import { Icon, ICON } from "./icons.js";
import { statusLabel, worktreeBranch, worktreeLabel } from "./model.js";
import { projectWorktrees, sortedProjects } from "./nav.js";
import { PrBadge } from "./pr.js";
import { useRovingRows } from "./primitives/rovingRows.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState, ErrorState, LoadingState } from "./primitives/States.js";
import type { Store, StoreState } from "./store.js";

/** Open PRs of a project's worktrees, with their check rollup and review state. */
export function prRollup(state: StoreState, projectId: string): { open: number; failing: number; pending: number; changes: number; approved: number } {
  const r = { open: 0, failing: 0, pending: 0, changes: 0, approved: 0 };
  for (const w of projectWorktrees(state, projectId)) {
    const pr = state.prs.get(w.id)?.pullRequest;
    if (!pr || pr.state !== PullRequestState.OPEN) continue;
    r.open++;
    if (pr.checksState === ChecksState.FAILURE) r.failing++;
    if (pr.checksState === ChecksState.PENDING) r.pending++;
    if (pr.reviewDecision === ReviewDecision.CHANGES_REQUESTED) r.changes++;
    if (pr.reviewDecision === ReviewDecision.APPROVED) r.approved++;
  }
  return r;
}

const reviewText: Partial<Record<ReviewDecision, string>> = {
  [ReviewDecision.APPROVED]: "approved",
  [ReviewDecision.CHANGES_REQUESTED]: "changes requested",
  [ReviewDecision.REVIEW_REQUIRED]: "review required",
};

/**
 * Projects: the repositories on each connected machine with their worktree
 * and agent counts and open pull requests (checks and review from the
 * daemon's PR tracking). A project row expands to its worktrees.
 */
export function ProjectsPage({
  entries,
  machine,
  machineLabel,
  storeOf,
  pickDirectory,
  onOpen,
}: {
  entries: MachineEntry[];
  /** The machine Add project adds to by default (the sidebar's). */
  machine: string;
  machineLabel: (id: string) => string;
  storeOf: (id: string) => Store;
  pickDirectory?: PickDirectory | undefined;
  onOpen: (machineId: string, worktreeId: string) => void;
}) {
  const connected = entries.filter((e) => e.state.client);
  const [target, setTarget] = useState(machine);
  const addOn = connected.find((e) => e.id === target) ?? connected[0];
  if (connected.length === 0) {
    return (
      <div className="page">
        <EmptyState>Not connected. Projects show up once a machine's daemon is reachable.</EmptyState>
      </div>
    );
  }
  const multi = connected.length > 1;
  return (
    <div className="page projects-page">
      {connected.map((e) => (
        <section key={e.id} className="panel projects-panel" aria-label={multi ? `Projects on ${machineLabel(e.id)}` : "Projects"}>
          {multi ? <h2>{machineLabel(e.id)}</h2> : null}
          <MachineProjects machine={e.id} state={e.state} onOpen={onOpen} />
        </section>
      ))}
      {addOn ? (
        <section className="panel" aria-labelledby="add-project-h">
          <div className="panel-head">
            <h2 id="add-project-h">Add project</h2>
            {multi ? (
              <select className="input small" aria-label="On machine" value={addOn.id} onChange={(ev) => setTarget(ev.target.value)}>
                {connected.map((e) => (
                  <option key={e.id} value={e.id}>
                    {machineLabel(e.id)}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          <AddProjectForm key={addOn.id} store={storeOf(addOn.id)} pickDirectory={addOn.id === "" ? pickDirectory : undefined} />
        </section>
      ) : null}
    </div>
  );
}

function MachineProjects({ machine, state, onOpen }: { machine: string; state: StoreState; onOpen: (m: string, wt: string) => void }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const roving = useRovingRows<HTMLTableSectionElement>();
  const projects = sortedProjects(state);
  if (!state.loaded) return <LoadingState label="Loading projects…" />;
  if (state.errors.projects) return <ErrorState message={state.errors.projects} />;
  if (projects.length === 0) return <EmptyState title="No projects yet">Add a git repository below.</EmptyState>;
  const toggle = (id: string) => setOpen((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  return (
    <div className="table-scroll">
      <table className="table projects-table">
        <thead>
          <tr>
            <th>Project</th>
            <th>Path</th>
            <th className="num">Worktrees</th>
            <th className="num">Agents</th>
            <th>Pull requests</th>
          </tr>
        </thead>
        <tbody {...roving}>
          {projects.map((p) => (
            <ProjectRows key={p.id} machine={machine} state={state} project={p} open={open.has(p.id)} onToggle={() => toggle(p.id)} onOpen={onOpen} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProjectRows({
  machine,
  state,
  project: p,
  open,
  onToggle,
  onOpen,
}: {
  machine: string;
  state: StoreState;
  project: Project;
  open: boolean;
  onToggle: () => void;
  onOpen: (m: string, wt: string) => void;
}) {
  const wts = projectWorktrees(state, p.id);
  const ids = new Set(wts.map((w) => w.id));
  const agents = [...state.agents.values()].filter((a) => ids.has(a.worktreeId));
  const r = prRollup(state, p.id);
  const facts = [
    r.failing ? `${r.failing} failing` : "",
    r.pending ? `${r.pending} pending` : "",
    r.changes ? `${r.changes} changes requested` : "",
    r.approved ? `${r.approved} approved` : "",
  ].filter(Boolean);
  return (
    <Fragment>
      <tr data-row={`p/${p.id}`} tabIndex={-1} className="project-tr" onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget && (e.preventDefault(), onToggle())}>
        <td>
          <button type="button" className="expander" aria-expanded={open} onClick={onToggle}>
            <span className={`caret ${open ? "open" : ""}`} aria-hidden>
              <Icon icon={ChevronRight} size={ICON.sm} />
            </span>
            {p.name}
          </button>
        </td>
        <td className="mono muted ellipsis" title={p.path}>
          {p.path}
        </td>
        <td className="num" data-label={wts.length === 1 ? "worktree" : "worktrees"}>
          {wts.length}
        </td>
        <td className="num" data-label={agents.length === 1 ? "agent" : "agents"}>
          {agents.length}
        </td>
        <td>
          {r.open === 0 ? (
            <span className="muted">none open</span>
          ) : (
            <span className={r.failing || r.changes ? "bad" : ""}>
              {r.open} open
              {facts.length ? <span className="muted"> · {facts.join(" · ")}</span> : null}
            </span>
          )}
        </td>
      </tr>
      {open
        ? wts.map((w) => {
            const entry: WorktreePullRequest | undefined = state.prs.get(w.id);
            const pr = entry?.pullRequest;
            const mine = agents.filter((a) => a.worktreeId === w.id);
            return (
              <tr key={w.id} data-row={`w/${w.id}`} tabIndex={-1} className="worktree-tr" onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onOpen(machine, w.id)}>
                <td className="indent-cell">
                  <button type="button" className="link mono" title={w.path} onClick={() => onOpen(machine, w.id)}>
                    {worktreeLabel(w, p.name)}
                  </button>
                </td>
                <td className="ellipsis" title={w.path}>
                  <span className="mono muted">{worktreeBranch(w)}</span>
                  {w.dirty ? <span className="tag warn">uncommitted</span> : null}
                </td>
                <td className="num" />
                <td className="num">
                  <span className="marks">
                    {mine.map((a) => (
                      <StatusMark key={a.id} status={a.status} small label={`${a.kind}: ${statusLabel(a.status)}`} />
                    ))}
                  </span>
                </td>
                <td>
                  {pr ? (
                    <span className="pr-cell">
                      <PrBadge entry={entry} />
                      <span className="ellipsis">{pr.title}</span>
                      {reviewText[pr.reviewDecision] ? <span className="muted small">{reviewText[pr.reviewDecision]}</span> : null}
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            );
          })
        : null}
    </Fragment>
  );
}
