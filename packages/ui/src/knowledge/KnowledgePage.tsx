import { useEffect, useState } from "react";
import type { Vault } from "@aven/protocol";
import { describeError } from "../errors.js";
import { ErrorState, LoadingState } from "../primitives/States.js";
import { panelProps, Tabs } from "../primitives/Tabs.js";
import { CandidateReview } from "./CandidateReview.js";
import { candidates as defaultStore, keptSourceData, useCandidates, type CandidateStore, type ResolveSource } from "./candidates.js";
import { KnowledgeGraph, type GraphClient } from "./graph/KnowledgeGraph.js";
import { KnowledgePanel, type Drafted } from "./KnowledgePanel.js";
import type { KnowledgeClient, KnowledgeSource, TranscriptsClient } from "./model.js";

export type KnowledgeTab = "review" | "distill" | "graph";

export interface KnowledgePageProps {
  client: KnowledgeClient & GraphClient;
  transcriptsClient?: TranscriptsClient | undefined;
  /** Machine id ("" = host) and label of the worktree's machine. */
  machine?: string;
  machineLabel?: string;
  /** The worktree the page was opened from, if any. */
  worktree?: { id: string; path: string } | undefined;
  projectId?: string | undefined;
  /** Name of that project, for candidates whose note does not say. */
  projectName?: string | undefined;
  initialSource?: KnowledgeSource | undefined;
  openExternal?: ((url: string) => void) | undefined;
  /** Links a candidate's source to its session (when it still exists) or worktree. */
  sourceLink?: ResolveSource | undefined;
  /** The terminal session a terminal selection (initialSource) came from. */
  sourceSessionId?: string | undefined;
  onClose?: () => void;
  store?: CandidateStore;
}

/**
 * The Knowledge destination: Review (the candidates the agent proposed),
 * Distill (a new distill; its notes become candidates) and Graph. Review is
 * the default when drafts wait, unless the page was opened with a source
 * to distill.
 */
export function KnowledgePage({
  client,
  transcriptsClient,
  machine = "",
  machineLabel = "",
  worktree,
  projectId,
  projectName,
  initialSource,
  openExternal,
  sourceLink,
  sourceSessionId,
  onClose,
  store = defaultStore,
}: KnowledgePageProps) {
  useCandidates(store);
  const drafts = store.draftCount();
  const [tab, setTab] = useState<KnowledgeTab>(() => (!initialSource && drafts > 0 ? "review" : "distill"));
  const [vaults, setVaults] = useState<{ list?: Vault[]; error?: string }>({});
  const [reload, setReload] = useState(0);
  const remote = machine !== "";

  useEffect(() => {
    let live = true;
    client.listVaults().then(
      (list) => live && setVaults({ list }),
      (e) => live && setVaults({ error: describeError(e) }),
    );
    return () => {
      live = false;
    };
  }, [client, reload]);

  const onDrafted = (d: Drafted) => {
    store.add(
      d.vault.id,
      d.draft.notes.map((n) => ({ path: n.path, markdown: n.markdown, append: n.appendToExisting })),
      {
        label: d.sourceLabel,
        ...(worktree ? { machine, worktreeId: worktree.id, worktreePath: worktree.path } : {}),
        ...(d.transcriptPath ? { transcriptPath: d.transcriptPath } : {}),
        ...(d.agentId ? { agentId: d.agentId } : {}),
        ...(d.terminal && sourceSessionId && initialSource?.kind === "terminal" ? { sessionId: sourceSessionId } : {}),
      },
      {
        ...(projectName ? { project: projectName } : {}),
        ...(d.draft.remarks ? { remarks: d.draft.remarks } : {}),
        ...(d.draft.source ? { kept: keptSourceData(d.draft.source) } : {}),
      },
    );
    // The vault list may have changed since the page opened (a new vault).
    setVaults((v) => (v.list?.some((x) => x.id === d.vault.id) ? v : { list: [...(v.list ?? []), d.vault] }));
    setTab("review");
  };

  return (
    <div className={`page knowledge-page${tab === "graph" ? " graph-tab" : ""}`}>
      <Tabs
        className="page-tabs kn-view-tabs"
        label="Knowledge"
        idPrefix="kn-view"
        value={tab}
        onChange={setTab}
        items={[
          {
            id: "review",
            label: (
              <>
                Review
                {drafts > 0 ? (
                  <span className="badge count kn-tab-count" aria-label={`, ${drafts} to review`}>
                    {drafts}
                  </span>
                ) : null}
              </>
            ),
          },
          { id: "distill", label: "Distill" },
          { id: "graph", label: "Graph" },
        ]}
      />
      <div {...panelProps("kn-view", tab)} tabIndex={-1}>
        {tab === "review" ? (
          vaults.error ? (
            <ErrorState message={`Could not list vaults: ${vaults.error}`} onRetry={() => setReload((n) => n + 1)} />
          ) : !vaults.list ? (
            <LoadingState label="Loading candidates…" />
          ) : (
            <CandidateReview
              client={client}
              vaults={vaults.list}
              store={store}
              sourceLink={sourceLink}
              onNewDistill={() => setTab("distill")}
            />
          )
        ) : tab === "graph" ? (
          <KnowledgeGraph client={client} projectId={projectId} openExternal={openExternal} />
        ) : null}
        {/* Kept mounted: switching tabs neither drops the selection nor cancels a running distill. */}
        <div hidden={tab !== "distill"}>
          {worktree ? (
            <p className="quiet mono">
              {remote ? `${machineLabel}: ` : ""}
              {worktree.path}
            </p>
          ) : null}
          {remote ? <p className="quiet">Transcripts come from {machineLabel}; notes are distilled and saved on this computer.</p> : null}
          <KnowledgePanel
            client={client}
            transcriptsClient={transcriptsClient}
            transcriptsMachine={machineLabel}
            cwd={worktree?.path}
            projectId={projectId}
            initialSource={initialSource}
            onDrafted={onDrafted}
            // From a worktree, × goes back to it; from Home the page's back arrow already does.
            onClose={worktree ? onClose : undefined}
          />
        </div>
      </div>
    </div>
  );
}
