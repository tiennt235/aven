import { AgentStatus, BoardClosedBy, BoardItemKind, BoardPriority, BoardSourceKind } from "@aven/protocol";
import type { FakeDaemon } from "../fakeDaemon.js";

/** The approved mock's board, on the sample's aven project. */
export function seedBoard(d: FakeDaemon): void {
  const aven = [...d.projects.values()].find((p) => p.name === "aven")!;
  const login = [...d.worktrees.values()].find((w) => w.branch === "fix-login")!;
  const ago = (min: number) => BigInt(Date.now() - min * 60_000);
  const agent = (title: string, status = AgentStatus.IDLE) => d.addAgent({ worktreeId: login.id, kind: "claude-code", title, status });
  const lead = agent("orchestrator", AgentStatus.WORKING);
  const gzip = agent("web-gzip");
  const sync = agent("chat-sync");
  const from = (a: { id: string; title: string }) => ({ kind: BoardSourceKind.AGENT_CHAT, label: a.title, agentId: a.id });
  d.boardColumns.set(aven.id, [
    { id: "col_mac", name: "Test on my Mac" },
    { id: "col_later", name: "Later" },
  ]);
  const add = (i: Parameters<FakeDaemon["addBoardItem"]>[0]) => d.addBoardItem({ projectId: aven.id, ...i });
  const { DECISION, QUESTION, FOLLOW_UP } = BoardItemKind;
  add({ kind: DECISION, title: "Approve the board mock-up?", priority: BoardPriority.P1, blocks: "orchestrator", blocksAgentId: lead.id, source: from(lead), createdAtUnixMs: ago(2) });
  const upgrade = add({
    kind: DECISION,
    title: "Upgrade the build box to v0.5.81?",
    body: "Five fixes wait for it: chat sync, the gzip change, two terminal fixes and the usage poller.\n\nThe upgrade restarts the daemon. Running agents stay in their terminals and reconnect; a chat that is in the middle of a reply loses the last few lines on screen and shows them again after a reload.\n\nNothing else has to stop.",
    priority: BoardPriority.P1,
    source: from(lead),
    createdAtUnixMs: ago(1500),
  });
  add({ kind: QUESTION, title: "Can we upgrade the daemon now?", duplicateOf: upgrade.id, source: from(gzip), createdAtUnixMs: ago(1440) });
  add({
    kind: QUESTION,
    title: "Keep the old login endpoint?",
    source: from(sync),
    merged: [{ itemId: "itm_merged", title: "Remove /login v1?", source: from(gzip) }],
    createdAtUnixMs: ago(300),
  });
  add({ kind: QUESTION, title: "Remove /login v1?", source: from(gzip), closedAtUnixMs: ago(200), closedBy: BoardClosedBy.USER, resolution: "Merged into “Keep the old login endpoint?”", mergedInto: "itm_x" });
  add({ kind: QUESTION, title: "Do you want the noVNC browser view back?", priority: BoardPriority.P3, source: { kind: BoardSourceKind.AGENT_CHAT, label: "browser-view", agentId: "agt_gone" }, createdAtUnixMs: ago(1600) });
  add({ title: "Try macOS notifications: allow, Send a test, click a banner", columnId: "col_mac", source: { kind: BoardSourceKind.MANUAL }, prioritySetByUser: true, createdAtUnixMs: ago(4400) });
  add({ kind: QUESTION, title: "Did the phone load faster after v0.5.80?", columnId: "col_mac", source: from(gzip), createdAtUnixMs: ago(3000), answer: "Yes, about twice as fast on 4G.", answeredAtUnixMs: ago(5), answerSent: true, answerToAgentId: gzip.id, answerToLabel: gzip.title });
  add({ kind: FOLLOW_UP, title: "“Queued” bubble for messages sent while Claude is busy", columnId: "col_later", source: from(sync), createdAtUnixMs: ago(2900) });
  add({ title: "Review PR #185: aven project list and add", columnId: "col_later", source: { kind: BoardSourceKind.PULL_REQUEST, label: "PR #185", url: "https://github.com/dev/aven/pull/185" }, createdAtUnixMs: ago(10) });
  add({ projectId: "", title: "Run aven access pair on the new laptop", source: { kind: BoardSourceKind.MANUAL }, createdAtUnixMs: ago(5900) });
  add({ kind: DECISION, title: "Make the aven project CLI PR?", closedAtUnixMs: ago(40), closedBy: BoardClosedBy.AGENT, closedByLabel: "orchestrator", resolution: "ok" });
  for (let n = 184; n > 159; n--)
    add({ title: `Review PR #${n}`, source: { kind: BoardSourceKind.PULL_REQUEST, label: `PR #${n}` }, closedAtUnixMs: ago(1440 * (185 - n)), closedBy: BoardClosedBy.EVENT, resolution: "merged" });
}
