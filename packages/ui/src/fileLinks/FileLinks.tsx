import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ExternalLink, FileText, FolderSearch, GitCompareArrows, Pencil } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { describeError } from "../errors.js";
import { isHtml } from "../htmlPreview.js";
import { linkClickHint, LinkMenuPanel } from "../LinkMenuPanel.js";
import { MenuItem, menuPoint } from "../primitives/Menu.js";
import { findPaths, pickLinks } from "./paths.js";
import { targetOf, titleOf, type FileTarget } from "./html.js";
import type { PathResolver } from "./resolver.js";
import "./links.css";

/** What the app does with a file link of one session (WorktreeView provides it around its panes). */
export interface FileLinkActions {
  /** The worktree's root: Files shows only what is under it. */
  root: string;
  /** Opens the file beside the session it was clicked in. keyboard: the editor takes focus. source: an HTML file's editor, not the page. */
  open: (t: FileTarget, keyboard: boolean, source?: boolean) => void;
  /** Shows a file or folder in the Files panel. */
  reveal: (path: string, dir: boolean) => void;
  /** Opens the file's uncommitted changes; null when it has none. */
  changes: (path: string) => (() => void) | null;
  /** The desktop, for a file of this computer that is not a program: opens it with its default app. */
  system: (path: string) => (() => void) | null;
  copy: (text: string) => Promise<void>;
  toast: (t: { text: string; bad?: boolean }) => void;
}

/** Where a link's menu goes: under (x, y), or above rowTop near the window's bottom. */
export interface MenuAt {
  x: number;
  y: number;
  rowTop: number;
  /** In a terminal a click opens the menu; Cmd/Ctrl+click is the direct one, and the menu says so. */
  hint?: boolean;
}

interface FileLinks {
  resolver: PathResolver;
  /** Changes when paths that did not exist may exist now (the agent stopped working): they are asked again. */
  revision: string;
  /** A click: opens the file (a folder shows in Files) if it is still there. */
  follow: (t: FileTarget, keyboard?: boolean) => void;
  menu: (t: FileTarget, at: MenuAt) => void;
}

const FileLinksContext = createContext<FileLinks | null>(null);

/** File links of the chat or terminal around it; null where files do not open (the instant window, a bot's page). */
export const useFileLinks = () => useContext(FileLinksContext);

export function FileLinksProvider({ resolver, revision = "", actions, children }: { resolver: PathResolver | null; revision?: string; actions: FileLinkActions; children: ReactNode }) {
  const [menu, setMenu] = useState<{ t: FileTarget; at: MenuAt } | null>(null);
  const act = useRef(actions);
  act.current = actions;

  const follow = useCallback(
    async (t: FileTarget, keyboard = false, source = false) => {
      let path = t.path;
      let dir = t.dir;
      try {
        const now = await resolver?.check(t.text);
        if (now === null) return act.current.toast({ text: `${baseOf(t.text)} is no longer there`, bad: true });
        if (now) ({ path, dir } = now);
      } catch {
        // Not connected: the file tab says so.
      }
      if (dir) act.current.reveal(path, true);
      else act.current.open({ ...t, path, dir }, keyboard, source);
    },
    [resolver],
  );
  const value = useMemo<FileLinks | null>(
    () => (resolver ? { resolver, revision, follow: (t, k) => void follow(t, k), menu: (t, at) => setMenu({ t, at }) } : null),
    [resolver, revision, follow],
  );
  return (
    <FileLinksContext.Provider value={value}>
      {children}
      {menu ? <FileLinkMenu target={menu.t} at={menu.at} actions={actions} onFollow={() => void follow(menu.t)} onEdit={() => void follow(menu.t, true, true)} onClose={() => setMenu(null)} /> : null}
    </FileLinksContext.Provider>
  );
}

const baseOf = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;

/**
 * A file link's menu, the web link's pattern (LinkMenuPanel): the path and
 * Copy, then Open file (what a click or Ctrl+click does, focused), Edit
 * source for an HTML file that would open in the browser, Open changes when the file has uncommitted ones, Reveal in Files and, on the
 * desktop for a file of this computer, Open with system app.
 */
export function FileLinkMenu({ target: t, at, actions, onFollow, onEdit, onClose }: { target: FileTarget; at: MenuAt; actions: FileLinkActions; onFollow: () => void; onEdit: () => void; onClose: () => void }) {
  const inRoot = t.path.startsWith(`${actions.root}/`);
  const changes = t.dir ? null : actions.changes(t.path);
  const system = t.dir ? null : actions.system(t.path);
  const place = t.line ? `:${t.line}${t.endLine ? `-${t.endLine}` : ""}` : "";
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const hint = at.hint ? <span className="link-menu-hint">{linkClickHint}</span> : null;
  return (
    <LinkMenuPanel
      label={t.dir ? "Folder" : "File"}
      text={(inRoot ? t.path.slice(actions.root.length + 1) : t.path) + place}
      title={titleOf(t)}
      copyLabel="Copy path"
      copyFailed="Could not copy the path"
      x={at.x}
      y={at.y}
      rowTop={at.rowTop}
      onCopy={() => actions.copy(t.path)}
      onClose={onClose}
    >
      {t.dir ? (
        <MenuItem data-primary="" onClick={run(onFollow)}>
          <Icon icon={FolderSearch} size={ICON.sm} />
          <span className="grow">Reveal in Files</span>
          {hint}
        </MenuItem>
      ) : (
        <>
          <MenuItem data-primary="" onClick={run(onFollow)}>
            <Icon icon={FileText} size={ICON.sm} />
            <span className="grow">Open file</span>
            {hint}
          </MenuItem>
          {isHtml(t.path) && !t.line && !t.find ? (
            <MenuItem onClick={run(onEdit)}>
              <Icon icon={Pencil} size={ICON.sm} />
              <span className="grow">Edit source</span>
            </MenuItem>
          ) : null}
          {changes ? (
            <MenuItem onClick={run(changes)}>
              <Icon icon={GitCompareArrows} size={ICON.sm} />
              <span className="grow">Open changes</span>
            </MenuItem>
          ) : null}
          {inRoot ? (
            <MenuItem onClick={run(() => actions.reveal(t.path, false))}>
              <Icon icon={FolderSearch} size={ICON.sm} />
              <span className="grow">Reveal in Files</span>
            </MenuItem>
          ) : null}
          {system ? (
            <MenuItem onClick={run(system)}>
              <Icon icon={ExternalLink} size={ICON.sm} />
              <span className="grow">Open with system app</span>
            </MenuItem>
          ) : null}
        </>
      )}
    </LinkMenuPanel>
  );
}

/** Asks for the paths, and re-renders when what is known about any of them changes. */
export function useResolved(paths: readonly string[]): (path: string) => ReturnType<PathResolver["peek"]> {
  const links = useFileLinks();
  const resolver = links?.resolver;
  const key = paths.join("\n");
  useEffect(() => {
    if (key) resolver?.want(key.split("\n"));
  }, [resolver, key, links?.revision]);
  // A string of the answers, so a batch that changed none of these paths renders nothing.
  useSyncExternalStore(resolver?.subscribe ?? noSubscribe, () => (resolver ? paths.map((p) => resolver.peek(p)?.path ?? "").join("\n") : ""));
  return (p) => resolver?.peek(p);
}
const noSubscribe = () => () => undefined;

/** Handlers for a link element (or a container of them: target(e) finds which). */
export function useLinkHandlers(target: (e: { target: EventTarget }) => FileTarget | null | undefined) {
  const links = useFileLinks();
  return {
    onClick: (e: MouseEvent) => {
      const t = target(e);
      if (!t || !links) return;
      e.preventDefault();
      // The end of a drag that selected text is not a click on the link.
      if (globalThis.getSelection?.()?.isCollapsed === false) return;
      links.follow(t);
    },
    onKeyDown: (e: KeyboardEvent) => {
      const t = e.key === "Enter" ? target(e) : null;
      if (!t || !links) return;
      e.preventDefault();
      links.follow(t, true);
    },
    onContextMenu: (e: MouseEvent) => {
      const t = target(e);
      if (!t || !links) return;
      e.preventDefault();
      // Focus comes back to the link when the menu closes.
      const el = (e.target as Element).closest<HTMLElement>(".file-link");
      el?.focus({ preventScroll: true });
      const p = menuPoint(e);
      // Under the line of the link that was pressed.
      const line = [...(el?.getClientRects() ?? [])].find((r) => p.y >= r.top && p.y <= r.bottom);
      links.menu(t, line ? { x: line.left, y: line.bottom, rowTop: line.top } : { ...p, rowTop: p.y });
    },
  };
}

/** One file link. */
export function FileLink({ target, children }: { target: FileTarget; children: ReactNode }) {
  const handlers = useLinkHandlers(() => target);
  return (
    <span className="file-link" role="link" tabIndex={0} title={titleOf(target)} {...handlers}>
      {children}
    </span>
  );
}

/** Plain text with the paths in it linked (what the user wrote). */
export function LinkedText({ text }: { text: string }) {
  const cands = useMemo(() => findPaths(text), [text]);
  const lookup = useResolved(useMemo(() => [...new Set(cands.map((c) => c.path))], [cands]));
  const out: ReactNode[] = [];
  let at = 0;
  for (const c of pickLinks(cands, lookup)) {
    out.push(
      text.slice(at, c.start),
      <FileLink key={c.start} target={targetOf(c, c.hit)}>
        {text.slice(c.start, c.end)}
      </FileLink>,
    );
    at = c.end;
  }
  return (
    <>
      {out}
      {text.slice(at)}
    </>
  );
}

/** Text that names one known file (a tool row's target): a link once the file is known to exist. */
export function NamedFile({ path, find, children }: { path: string; find?: string | undefined; children: ReactNode }) {
  const lookup = useResolved(useMemo(() => [path], [path]));
  const hit = lookup(path);
  return hit ? <FileLink target={targetOf({ path }, hit, find)}>{children}</FileLink> : <>{children}</>;
}

/** Runs a menu action that may fail, saying why in a toast. */
export function orToast(toast: FileLinkActions["toast"], fn: () => Promise<string | void>): void {
  fn().then(
    (err) => err && toast({ text: err, bad: true }),
    (e: unknown) => toast({ text: describeError(e), bad: true }),
  );
}
