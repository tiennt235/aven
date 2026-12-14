import { useCallback, useState } from "react";

/**
 * The project graph's view choices, per project per device (localStorage
 * `aven.graphView`: {"<machine>/<project id>": prefs}, the last 50): the List
 * view instead of the drawing, and the worktree cards closed to their header.
 */
export interface GraphPrefs {
  /** Unset until chosen: phones then open on the list, wider windows on the drawing. */
  list?: boolean;
  /** Worktree ids whose cards show their header only. */
  closed: string[];
}

const KEY = "aven.graphView";
const KEEP = 50;
export const defaultPrefs: GraphPrefs = { closed: [] };

function readAll(): Record<string, Partial<GraphPrefs>> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Partial<GraphPrefs>>) : {};
  } catch {
    return {};
  }
}

export function loadGraphPrefs(key: string): GraphPrefs {
  const v = readAll()[key] ?? {};
  return {
    ...(typeof v.list === "boolean" ? { list: v.list } : {}),
    closed: Array.isArray(v.closed) ? v.closed.filter((x): x is string => typeof x === "string").slice(-500) : [],
  };
}

export function saveGraphPrefs(key: string, prefs: GraphPrefs): void {
  const all = readAll();
  delete all[key];
  all[key] = prefs;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) delete all[k];
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage full or off: the choice lasts for this window.
  }
}

/** The prefs of one project on this device; set writes through. */
export function useGraphPrefs(key: string): [GraphPrefs, (patch: Partial<GraphPrefs>) => void] {
  const [state, setState] = useState<{ key: string; prefs: GraphPrefs }>(() => ({ key, prefs: loadGraphPrefs(key) }));
  const prefs = state.key === key ? state.prefs : loadGraphPrefs(key);
  const set = useCallback(
    (patch: Partial<GraphPrefs>) => {
      setState((s) => {
        const base = s.key === key ? s.prefs : loadGraphPrefs(key);
        const next = { ...base, ...patch };
        saveGraphPrefs(key, next);
        return { key, prefs: next };
      });
    },
    [key],
  );
  return [prefs, set];
}
