import { useCallback, useEffect, useRef, useState } from "react";
import type { Fleet } from "./fleet.js";
import { addNotices, deriveNotices, isUnread, loadReadState, saveReadState, type Notice, type ReadState } from "./notifications.js";
import { getSettings } from "./settings.js";
import type { StoreState } from "./store.js";

/** Opened notices remembered past readAt; older marks fall off. */
const MAX_READ_IDS = 200;

/**
 * The notification inbox: notices derived from every store change on every
 * machine since this window opened (kept in memory only), and which of them
 * are read (kept in localStorage). It listens to the fleet itself, not to
 * renders, so a state React batches past is still seen.
 */
export function useNotifications(fleet: Fleet) {
  const [notices, setNotices] = useState<readonly Notice[]>([]);
  const [read, setRead] = useState<ReadState>(loadReadState);
  // Collapsing replaces only unread rows: the updater reads the latest marks.
  const readRef = useRef(read);
  readRef.current = read;
  const merge = useCallback((fresh: readonly Notice[]) => setNotices((l) => addNotices(l, fresh, (n) => isUnread(n, readRef.current))), []);

  useEffect(() => {
    let prev = new Map<string, StoreState>(fleet.entries().map((e) => [e.id, e.state]));
    return fleet.subscribe(() => {
      const next = new Map<string, StoreState>();
      const fresh: Notice[] = [];
      const opts = { notifyChildFinished: getSettings().notifyChildFinished };
      for (const e of fleet.entries()) {
        fresh.push(...deriveNotices(e.id, prev.get(e.id), e.state, Date.now(), opts));
        next.set(e.id, e.state);
      }
      prev = next;
      if (fresh.length > 0) merge(fresh);
    });
  }, [fleet, merge]);

  useEffect(() => saveReadState(read), [read]);

  const markRead = useCallback((id: string) => setRead((r) => (r.ids.includes(id) ? r : { ...r, ids: [...r.ids, id].slice(-MAX_READ_IDS) })), []);
  const markAllRead = useCallback(() => setRead({ readAt: Date.now(), ids: [] }), []);
  const unread = notices.filter((n) => isUnread(n, read)).length;
  /** Notices that do not come from a store change (the assistant's finished runs). */
  const add = merge;

  return { notices, unread, isUnread: (n: Notice) => isUnread(n, read), markRead, markAllRead, add };
}

export type Notifications = ReturnType<typeof useNotifications>;
