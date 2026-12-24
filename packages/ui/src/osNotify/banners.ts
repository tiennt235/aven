import type { Notice, NoticeKind } from "../notifications.js";
import type { Settings } from "../settings.js";
import type { OsNotification } from "./types.js";

type Topic = "attention" | "finished" | "prs";

/**
 * The checkbox in Settings › Notifications each inbox kind falls under.
 * Kinds missing here stay in the inbox: passing checks and copies are not
 * worth an interruption, and a worker's report is for its coordinator.
 */
const topics: Partial<Record<NoticeKind, Topic>> = {
  "needs-input": "attention",
  "agent-error": "attention",
  "assistant-error": "attention",
  "assistant-action": "attention",
  "agent-done": "finished",
  "assistant-done": "finished",
  "agent-reply": "finished",
  "checks-failing": "prs",
  "changes-requested": "prs",
};

type BannerSettings = Pick<Settings, "osNotify" | "osNotifyAttention" | "osNotifyFinished" | "osNotifyPrs" | "osNotifySound">;

/** Whether this notice is also shown as a system notification. */
export function wantsBanner(n: Notice, s: BannerSettings): boolean {
  const topic = topics[n.kind];
  if (!s.osNotify || !topic) return false;
  return topic === "attention" ? s.osNotifyAttention : topic === "finished" ? s.osNotifyFinished : s.osNotifyPrs;
}

const silent = (list: readonly Notice[], s: BannerSettings) =>
  s.osNotifySound === "never" || (s.osNotifySound === "attention" && !list.some((n) => topics[n.kind] === "attention"));

/** A system notification and the notices it stands for (one, or a summary's). */
export interface Banner {
  notification: OsNotification;
  notices: readonly Notice[];
}

/** From this many at once (the Mac woke and reconnected), one summary replaces the single ones. */
export const SUMMARY_FROM = 4;

/** The id of the summary: a newer one replaces it. */
export const SUMMARY_ID = "summary";

const AGENT_KINDS = new Set<NoticeKind>(["needs-input", "agent-error", "agent-done", "agent-reply"]);

/** "2 need input · 1 failed · 3 finished", leaving out the zeros. */
function counts(list: readonly Notice[]): string {
  const of = (...kinds: NoticeKind[]) => list.filter((n) => kinds.includes(n.kind)).length;
  const input = of("needs-input", "assistant-action");
  const parts: [number, string][] = [
    [input, input === 1 ? "needs input" : "need input"],
    [of("agent-error", "assistant-error"), "failed"],
    [of("agent-done", "assistant-done"), "finished"],
    [of("agent-reply"), "replied"],
    [of("checks-failing"), "with failing checks"],
    [of("changes-requested"), "with changes requested"],
  ];
  return parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join(" · ");
}

/**
 * The system notifications for notices that arrived together. machineLabel
 * is null when only one machine is known, as in the inbox.
 */
export function banners(fresh: readonly Notice[], s: BannerSettings, machineLabel: ((id: string) => string) | null): Banner[] {
  // One per subject: the last one is its latest state.
  const bySubject = new Map<string, Notice>();
  for (const n of fresh) {
    const id = n.group ?? n.id;
    bySubject.delete(id);
    if (wantsBanner(n, s)) bySubject.set(id, n);
  }
  const list = [...bySubject.values()];
  if (list.length >= SUMMARY_FROM) {
    const machines = [...new Set(list.map((n) => n.machine))];
    const names = list.slice(0, 2).map((n) => n.title);
    return [
      {
        notices: list,
        notification: {
          id: SUMMARY_ID,
          title: list.every((n) => AGENT_KINDS.has(n.kind)) ? `${list.length} agents have news` : `${list.length} updates`,
          subtitle: [counts(list), machineLabel && machines.length === 1 ? machineLabel(machines[0]!) : ""].filter(Boolean).join(" · "),
          body: `${names.join(", ")} and ${list.length - names.length} more`,
          silent: silent(list, s),
        },
      },
    ];
  }
  return [...bySubject].map(([id, n]) => ({
    notices: [n],
    notification: {
      id,
      title: n.title,
      subtitle: [n.verb, n.where, machineLabel?.(n.machine)].filter(Boolean).join(" · "),
      body: n.detail,
      silent: silent([n], s),
    },
  }));
}
