import { BookOpen } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { GraphNote, Vault } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { candidates as defaultStore, useCandidates, type Candidate, type CandidateStore } from "./candidates.js";
import type { GraphClient } from "./graph/KnowledgeGraph.js";
import { LocalGraph } from "./graph/LocalGraph.js";
import { projectId as projectNodeId } from "./graph/model.js";
import "./knowledge.css";

export interface WorktreeKnowledgeProps {
  /** The host's client: it owns the vaults. */
  client: GraphClient | null;
  /** Machine id ("" = host) and id of the worktree. */
  machine: string;
  worktreeId: string;
  /** The worktree's label, for the Open Knowledge button. */
  label: string;
  /** The worktree's project: its name centres the graph; its id picks the default vault on the host. */
  projectName?: string | undefined;
  projectId?: string | undefined;
  /** Opens the Knowledge page for this worktree (Review when drafts wait). */
  onOpen: () => void;
  store?: CandidateStore;
}

type Load = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; vault: Vault | undefined; notes: GraphNote[] };

/**
 * The worktree panel's Knowledge tab: drafts distilled from this worktree
 * that wait for review, the project's local graph (its notes, one or two
 * steps out), and the way into the Knowledge page.
 */
export function WorktreeKnowledge({ client, machine, worktreeId, label, projectName, projectId, onOpen, store = defaultStore }: WorktreeKnowledgeProps) {
  useCandidates(store);
  const waiting: Candidate[] = store
    .vaultIds()
    .flatMap((v) => store.list(v))
    .filter((c) => c.status === "draft" && c.source.worktreeId === worktreeId && (c.source.machine ?? "") === machine);

  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!client) return;
    let live = true;
    setLoad({ state: "loading" });
    (async () => {
      const vaults = await client.listVaults();
      const vault = vaults.find((v) => projectId && v.defaultForProjectIds.includes(projectId)) ?? vaults[0];
      const notes = vault ? await client.getVaultGraph(vault.id) : [];
      if (live) setLoad({ state: "ready", vault, notes });
    })().catch((e) => live && setLoad({ state: "error", error: describeError(e) }));
    return () => {
      live = false;
    };
  }, [client, projectId, reload]);

  const options = useMemo(() => ({ showSources: true }), []);
  const hasProjectNotes = load.state === "ready" && !!projectName && load.notes.some((n) => n.project === projectName);

  return (
    <div className="ctx-knowledge">
      <section className="ctx-kn-section" aria-label="Waiting for review">
        <h2 className="ctx-kn-head">
          Waiting for review <span className="kg-count">{waiting.length}</span>
        </h2>
        {waiting.length ? (
          <ul className="ctx-kn-drafts">
            {waiting.map((c) => (
              <li key={c.id}>
                <button type="button" className="ctx-kn-draft" onClick={onOpen}>
                  <span className="kn-kind">{c.kind || "note"}</span>
                  <span className="ctx-kn-title">{c.title}</span>
                  {c.reason ? <span className="ctx-kn-reason">{c.reason}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing from this worktree is waiting.</p>
        )}
      </section>

      <section className="ctx-kn-section ctx-kn-graph" aria-label="Project graph">
        {!client ? (
          <EmptyState>Not connected to the host.</EmptyState>
        ) : load.state === "loading" ? (
          <LoadingState label="Reading the vault…" />
        ) : load.state === "error" ? (
          <ErrorState message={`Could not read the vault: ${load.error}`} onRetry={() => setReload((n) => n + 1)} />
        ) : !load.vault ? (
          <EmptyState title="No vault connected">
            <p>Connect a vault in Settings → Knowledge to see this project's notes.</p>
          </EmptyState>
        ) : load.notes.length === 0 ? (
          <EmptyState title={`${load.vault.name} has no notes yet`}>
            <p>Distill this worktree's transcripts to start.</p>
          </EmptyState>
        ) : !hasProjectNotes ? (
          <EmptyState title={projectName ? `No notes for ${projectName} yet` : "No project"}>
            <p>Notes distilled here carry the project in their frontmatter and show up in this graph.</p>
          </EmptyState>
        ) : (
          <LocalGraph key={projectName} notes={load.notes} center={projectNodeId(projectName!)} options={options} />
        )}
      </section>

      <button type="button" className="btn" onClick={onOpen}>
        <Icon icon={BookOpen} size={ICON.sm} />
        Open Knowledge for {label}
      </button>
    </div>
  );
}
