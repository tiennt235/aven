import { useCallback, useEffect, useRef, useState } from "react";
import type { Fleet } from "./fleet.js";
import { addNotices, answeredAgents, deriveNotices, dropAnswered, isUnread, loadReadState, saveReadState, type Notice, type NoticeKind, type ReadState } from "./notifications.js";
import { getSettings } from "./settings.js";
import type { StoreState } from "./store.js";
import { isWatching, onWatchingChange } from "./watching.js";

/** Opened notices remembered past readAt; older marks fall off. */
const MAX_READ_IDS = 200;

/** Kinds about an agent's own terminal: seen once the owner looks at it. */
const agentKinds = new Set<NoticeKind>(["needs-input", "agent-done", "agent-error"]);

/** The unread agent rows whose terminal the owner is watching now. */
export function seenInTerminal(notices: readonly Notice[], unread: (n: Notice) => boolean, watching: (sessionId: string) => boolean): string[] {
  return notices.filter((n) => agentKinds.has(n.kind) && n.target.kind === "session" && unread(n) && watching(n.target.sessionId)).map((n) => n.id);
}

/**
 * The notification inbox: notices derived from every store change on every
 * machine since this window opened (kept in memory only), and which of them
 * are read (kept in localStorage). It listens to the fleet itself, not to
 * renders, so a state React batches past is still seen. An agent's change
 * in a terminal the owner is watching makes no notice, and looking at an
 * agent's terminal marks its rows read.
 */
export function useNotifications(fleet: Fleet) {
  const [notices, setNotices] = useState<readonly Notice[]>([]);
  const [read, setRead] = useState<ReadState>(loadReadState);
  // Collapsing replaces only unread rows: the updater reads the latest marks.
  const readRef = useRef(read);
  readRef.current = read;
  const freshSubs = useRef(new Set<(fresh: readonly Notice[]) => void>());
  const merge = useCallback((fresh: readonly Notice[], answered: readonly string[] = []) => {
    setNotices((l) => addNotices(dropAnswered(l, answered), fresh, (n) => isUnread(n, readRef.current)));
    const seen = new Set(noticesRef.current.map((n) => n.id));
    const news = fresh.filter((n) => !seen.has(n.id));
    if (news.length > 0) freshSubs.current.forEach((cb) => cb(news));
  }, []);
  const noticesRef = useRef(notices);
  noticesRef.current = notices;
  /** Called with notices as they arrive, once each and together when they came together (system notifications). */
  const onFresh = useCallback((cb: (fresh: readonly Notice[]) => void) => {
    freshSubs.current.add(cb);
    return () => void freshSubs.current.delete(cb);
  }, []);

  useEffect(() => {
    let prev = new Map<string, StoreState>(fleet.entries().map((e) => [e.id, e.state]));
    return fleet.subscribe(() => {
      const next = new Map<string, StoreState>();
      const fresh: Notice[] = [];
      const answered: string[] = [];
      const opts = { notifyChildFinished: getSettings().notifyChildFinished, watching: isWatching };
      for (const e of fleet.entries()) {
        fresh.push(...deriveNotices(e.id, prev.get(e.id), e.state, Date.now(), opts));
        answered.push(...answeredAgents(e.id, prev.get(e.id), e.state));
        next.set(e.id, e.state);
      }
      prev = next;
      if (fresh.length > 0 || answered.length > 0) merge(fresh, answered);
    });
  }, [fleet, merge]);

  useEffect(() => saveReadState(read), [read]);

  const markManyRead = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setRead((r) => {
      const add = ids.filter((id) => !r.ids.includes(id));
      return add.length === 0 ? r : { ...r, ids: [...r.ids, ...add].slice(-MAX_READ_IDS) };
    });
  }, []);
  const markRead = useCallback((id: string) => markManyRead([id]), [markManyRead]);

  // Looking at an agent's terminal (window focused) reads its rows: shown now, or when it changes.
  useEffect(() => {
    markManyRead(seenInTerminal(notices, (n) => isUnread(n, readRef.current), isWatching));
  }, [notices, markManyRead]);
  useEffect(
    () => onWatchingChange(() => markManyRead(seenInTerminal(noticesRef.current, (n) => isUnread(n, readRef.current), isWatching))),
    [markManyRead],
  );
  const markAllRead = useCallback(() => setRead({ readAt: Date.now(), ids: [] }), []);
  const unread = notices.filter((n) => isUnread(n, read)).length;
  /** Notices that do not come from a store change (the assistant's finished runs). */
  const add = merge;

  return { notices, unread, isUnread: (n: Notice) => isUnread(n, read), markRead, markAllRead, add, onFresh };
}

export type Notifications = ReturnType<typeof useNotifications>;
