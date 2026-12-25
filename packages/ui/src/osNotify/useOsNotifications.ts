import { useCallback, useEffect, useRef, useState } from "react";
import type { Notice, NoticeTarget } from "../notifications.js";
import { getSettings, useSettings } from "../settings.js";
import type { Notifications } from "../useNotifications.js";
import { banners, SUMMARY_ID } from "./banners.js";
import type { OsNotificationsHost } from "./types.js";

/** Set once Aven sent its first notification, the one that makes macOS ask for permission. */
export const ASKED_KEY = "aven.osNotify.asked";
const WELCOME_ID = "welcome";
const TEST_ID = "test";

function firstRun(): boolean {
  try {
    if (globalThis.localStorage?.getItem(ASKED_KEY)) return false;
    globalThis.localStorage?.setItem(ASKED_KEY, "1");
    return true;
  } catch {
    return false; // No storage: asking at every launch would be worse than waiting for the first event.
  }
}

/** What Settings › Notifications needs of the shell's notifications. */
export interface OsNotificationsControl {
  /** The system refused the last one. */
  refused: boolean;
  sendTest: () => void;
  openSettings: () => void;
}

/**
 * Mirrors the inbox to the system: new notices become notifications (the
 * shell drops them while its window is in front), one whose notice was
 * read, answered or replaced is taken back, and the unread count goes on the
 * Dock icon. Null without a shell that has them.
 */
export function useOsNotifications({
  host,
  inbox,
  machineLabel,
  onOpen,
  onOpenInbox,
}: {
  host: OsNotificationsHost | undefined;
  inbox: Notifications;
  /** Null when only one machine is known. */
  machineLabel: ((id: string) => string) | null;
  onOpen: (target: NoticeTarget) => void;
  /** A click on the summary of several. */
  onOpenInbox: () => void;
}): OsNotificationsControl | null {
  const settings = useSettings();
  const [refused, setRefused] = useState(false);
  /**
   * Notifications sent and not taken back, by id, with the notices each stands
   * for. listed: the inbox has rendered one of them; until then its absence
   * only means the render is still to come.
   */
  const sent = useRef(new Map<string, { notices: readonly Notice[]; listed: boolean }>());
  const latest = useRef({ inbox, machineLabel, onOpen, onOpenInbox });
  latest.current = { inbox, machineLabel, onOpen, onOpenInbox };

  const { onFresh, notices } = inbox;
  useEffect(() => {
    if (!host) return;
    return onFresh((fresh) => {
      for (const b of banners(fresh, getSettings(), latest.current.machineLabel)) {
        sent.current.set(b.notification.id, { notices: b.notices, listed: false });
        host.show(b.notification);
      }
    });
  }, [host, onFresh]);

  useEffect(() => {
    if (!host) return;
    return host.onEvent((e) => {
      if (e.type === "failed") return setRefused(true);
      if (e.type === "shown") return setRefused(false);
      const { inbox: box, onOpen: open, onOpenInbox: openInbox } = latest.current;
      const n = sent.current.get(e.id)?.notices[0];
      sent.current.delete(e.id);
      if (e.id === SUMMARY_ID) return openInbox();
      if (!n) return;
      box.markRead(n.id);
      open(n.target);
    });
  }, [host]);

  // Take back what is no longer news: every notice it stands for is read, answered or replaced.
  const isUnread = inbox.isUnread;
  useEffect(() => {
    if (!host || sent.current.size === 0) return;
    const live = new Set(notices.filter(isUnread).map((n) => n.id));
    const gone: string[] = [];
    for (const [id, s] of sent.current) {
      if (s.notices.some((n) => live.has(n.id))) s.listed = true;
      else if (s.listed) gone.push(id);
    }
    for (const id of gone) sent.current.delete(id);
    if (gone.length > 0) host.withdraw(gone);
  });

  const badge = settings.dockBadge ? inbox.unread : 0;
  useEffect(() => host?.setBadge(badge), [host, badge]);

  // First launch with notifications: send one while the user is at the window, so macOS asks now.
  useEffect(() => {
    if (!host || !settings.osNotify) return;
    const ask = () => {
      if (!document.hasFocus()) return;
      window.removeEventListener("focus", ask);
      if (!firstRun()) return;
      host.show({ id: WELCOME_ID, title: "Notifications are on", subtitle: "", body: "Aven tells you here when an agent needs you.", silent: true, force: true });
    };
    window.addEventListener("focus", ask);
    ask();
    return () => window.removeEventListener("focus", ask);
  }, [host, settings.osNotify]);

  const sendTest = useCallback(() => {
    host?.show({
      id: TEST_ID,
      title: "Test notification",
      subtitle: "",
      body: "Notifications from Aven look like this.",
      silent: getSettings().osNotifySound === "never",
      force: true,
    });
  }, [host]);
  const openSettings = useCallback(() => host?.openSettings(), [host]);
  return host ? { refused, sendTest, openSettings } : null;
}
