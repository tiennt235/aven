import { useEffect, useState, type KeyboardEvent } from "react";
import { ArrowDownUp, Bell, CheckCheck, CircleCheck, CircleX, GitPullRequest, MessageCircleQuestion, MessageCircleReply, Sparkles, type LucideIcon } from "lucide-react";
import { IconButton } from "./primitives/IconButton.js";
import { AgentStatus } from "@aven/protocol";
import { Icon, ICON } from "./icons.js";
import { age } from "./model.js";
import type { Notice, NoticeKind, NoticeTarget } from "./notifications.js";
import { moveFocus } from "./primitives/focus.js";
import { Popover } from "./primitives/Popover.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import { EmptyState } from "./primitives/States.js";
import type { Notifications } from "./useNotifications.js";

const agentStatus: Partial<Record<NoticeKind, AgentStatus>> = {
  "worker-done": AgentStatus.DONE,
  "worker-failed": AgentStatus.ERROR,
  "needs-input": AgentStatus.NEEDS_INPUT,
  "agent-done": AgentStatus.DONE,
  "agent-error": AgentStatus.ERROR,
};
const kindIcon: Partial<Record<NoticeKind, LucideIcon>> = {
  "checks-failing": CircleX,
  "checks-passing": CircleCheck,
  "changes-requested": GitPullRequest,
  "transfer-done": ArrowDownUp,
  "transfer-failed": ArrowDownUp,
  "assistant-done": Sparkles,
  "assistant-error": Sparkles,
  "assistant-action": Sparkles,
  "worker-question": MessageCircleQuestion,
  "agent-reply": MessageCircleReply,
};
/** Tone of a notice's leading icon; agents use their status mark. */
const tone: Partial<Record<NoticeKind, string>> = {
  "checks-failing": "bad",
  "transfer-failed": "bad",
  "assistant-error": "bad",
  "checks-passing": "good",
  "changes-requested": "warn",
  "assistant-action": "warn",
  "worker-question": "warn",
};

/** Kinds whose state word reads as a failure. */
const failed = new Set<NoticeKind>(["agent-error", "worker-failed", "checks-failing", "transfer-failed", "assistant-error"]);

/**
 * Bottom-row inbox: agent, PR and copy events since this window opened,
 * newest first, with an unread count. Up/Down/Home/End move through the
 * list (Down from the bell enters it); Enter or click opens the target and
 * marks it read.
 */
export function Inbox({
  inbox,
  machineLabel,
  showMachine,
  onOpen,
  openRequest = 0,
}: {
  inbox: Notifications;
  machineLabel: (machineId: string) => string;
  /** More than one machine is known: name each notice's machine. */
  showMachine: boolean;
  onOpen: (target: NoticeTarget) => void;
  /** Bumped to open the list (a click on the system notification that sums up several). */
  openRequest?: number;
}) {
  const [open, setOpen] = useState(openRequest > 0);
  useEffect(() => {
    if (openRequest > 0) setOpen(true);
  }, [openRequest]);
  const { notices, unread } = inbox;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!open || e.altKey || e.ctrlKey || e.metaKey) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(".notice")];
    if (moveFocus(items, e.key, true)) e.preventDefault();
  };

  return (
    <div className="inbox" onKeyDown={onKeyDown}>
      <Popover
        open={open}
        onOpenChange={setOpen}
        label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        placement="up"
        className="inbox-root"
        buttonClassName="foot-btn inbox-btn"
        trigger={
          <>
            <Icon icon={Bell} size={ICON.md} />
            <span className="nav-label grow">Notifications</span>
            {unread > 0 ? (
              <span className="badge attention" aria-hidden>
                {unread > 99 ? "99+" : unread}
              </span>
            ) : null}
          </>
        }
      >
        <div className="inbox-head">
          <h2>Notifications</h2>
          <IconButton icon={CheckCheck} iconSize={ICON.sm} label="Mark all read" disabled={unread === 0} onClick={inbox.markAllRead} />
        </div>
        {notices.length === 0 ? (
          <EmptyState title="Nothing new">Agents waiting or finishing, workers reporting, PR checks and reviews, and copies show up here while this window is open.</EmptyState>
        ) : (
          <ul className="notice-list" aria-label="Notifications">
            {notices.map((n) => (
              <li key={n.id}>
                <NoticeRow
                  n={n}
                  unread={inbox.isUnread(n)}
                  machine={showMachine ? machineLabel(n.machine) : null}
                  route={n.route ? `${machineLabel(n.route[0])} → ${machineLabel(n.route[1])}` : null}
                  onOpen={() => {
                    inbox.markRead(n.id);
                    setOpen(false);
                    onOpen(n.target);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </Popover>
    </div>
  );
}

/**
 * One notice: what it is about (title, with a count when it fired more
 * than once), what happened and where ("Finished · aven / fix-login ·
 * devbox"), then what it did or wants in at most two lines.
 */
function NoticeRow({ n, unread, machine, route, onOpen }: { n: Notice; unread: boolean; machine: string | null; route: string | null; onOpen: () => void }) {
  const status = agentStatus[n.kind];
  const icon = kindIcon[n.kind];
  const place = [n.where, route ?? machine].filter(Boolean).join(" · ");
  const count = n.count ?? 1;
  return (
    <button type="button" className={`notice ${unread ? "unread" : ""}`} onClick={onOpen}>
      <span className={`notice-mark ${tone[n.kind] ?? ""}`}>
        {status !== undefined ? <StatusMark status={status} decorative /> : icon ? <Icon icon={icon} size={ICON.sm} /> : null}
      </span>
      <span className="notice-body">
        <span className="notice-head">
          <span className="notice-title ellipsis" title={n.title}>
            {n.title}
          </span>
          {count > 1 ? (
            <span className="notice-count" title={`${count} notifications`}>
              ×{count}
              <span className="visually-hidden"> notifications</span>
            </span>
          ) : null}
          {unread ? <span className="visually-hidden"> (unread)</span> : null}
        </span>
        <span className="notice-where ellipsis">
          <span className={`notice-verb ${failed.has(n.kind) ? "bad" : ""}`}>{n.verb}</span>
          {place ? <span className="mono"> · {place}</span> : null}
        </span>
        {n.detail ? <span className="notice-detail">{n.detail}</span> : null}
      </span>
      <span className="notice-age muted" title={new Date(n.atUnixMs).toLocaleString()}>
        {age(BigInt(n.atUnixMs))}
      </span>
    </button>
  );
}
