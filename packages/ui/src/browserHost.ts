/** A rectangle in the window's content area, in CSS pixels. */
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the shell reports about one embedded tab. */
export type WebTabEvent =
  | { type: "state"; tabId: string; url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }
  /** A page asked for a new window: open it as a new tab next to its opener. */
  | { type: "open"; openerId: string; url: string };

/**
 * Embedded web views, owned by the desktop shell (Electron
 * WebContentsView). The UI places each tab over a placeholder element by
 * sending its bounds; null hides it. Web clients have none.
 */
export interface BrowserHost {
  create(tabId: string, url: string): void;
  navigate(tabId: string, url: string): void;
  back(tabId: string): void;
  forward(tabId: string): void;
  reload(tabId: string): void;
  toggleDevTools(tabId: string): void;
  close(tabId: string): void;
  setBounds(tabId: string, bounds: ViewBounds | null): void;
  onEvent(cb: (e: WebTabEvent) => void): () => void;
}

export interface WebTab {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** The browser pane of one worktree: its web tabs and which tab is shown. */
export interface PaneState {
  open: boolean;
  tabs: WebTab[];
  /** A web tab id or a headless browser id. */
  active: string | null;
}

const closedPane: PaneState = { open: false, tabs: [], active: null };
let tabSeq = 0;

/**
 * Browser panes by worktree key ("machine/worktreeId"). Web tabs live as
 * long as the app runs, so a pane comes back as it was when its worktree
 * is opened again.
 */
export class BrowserPanes {
  private panes: Record<string, PaneState> = {};
  private subs = new Set<() => void>();
  constructor(readonly host: BrowserHost | null) {}

  /** Follows the shell's tab events until the returned function is called. */
  listen(): () => void {
    return this.host?.onEvent((e) => this.onHostEvent(e)) ?? (() => {});
  }

  getState = (): Record<string, PaneState> => this.panes;

  subscribe = (cb: () => void): (() => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };

  pane(key: string): PaneState {
    return this.panes[key] ?? closedPane;
  }

  setOpen(key: string, open: boolean): void {
    if (!open) for (const t of this.pane(key).tabs) this.host?.setBounds(t.id, null);
    this.update(key, (p) => ({ ...p, open }));
  }

  /** Opens url in a new tab of key's pane and shows it. */
  openTab(key: string, url: string): string {
    const id = `tab-${Date.now().toString(36)}-${++tabSeq}`;
    const tab: WebTab = { id, url, title: "", loading: Boolean(this.host && url), canGoBack: false, canGoForward: false };
    this.update(key, (p) => ({ open: true, tabs: [...p.tabs, tab], active: id }));
    // After the tab exists: the shell may report its state right away.
    this.host?.create(id, url);
    return id;
  }

  activate(key: string, id: string): void {
    this.update(key, (p) => ({ ...p, active: id }));
  }

  closeTab(key: string, id: string): void {
    this.host?.close(id);
    this.update(key, (p) => {
      const i = p.tabs.findIndex((t) => t.id === id);
      const tabs = p.tabs.filter((t) => t.id !== id);
      const active = p.active === id ? (tabs[Math.max(0, i - 1)]?.id ?? null) : p.active;
      return { ...p, tabs, active };
    });
  }

  navigate(key: string, id: string, url: string): void {
    this.host?.navigate(id, url);
    this.patchTab(id, { url });
  }

  /** Loads url in a tab that may show it already: a reload then, which keeps the scroll position. */
  show(key: string, id: string, url: string): void {
    const now = this.pane(key).tabs.find((t) => t.id === id)?.url ?? "";
    if (now.replace(/[?#].*$/, "") === url) this.host?.reload(id);
    else this.navigate(key, id, url);
  }

  private onHostEvent(e: WebTabEvent): void {
    if (e.type === "state") {
      const { type: _, tabId, ...rest } = e;
      return this.patchTab(tabId, rest);
    }
    const key = Object.keys(this.panes).find((k) => this.panes[k]!.tabs.some((t) => t.id === e.openerId));
    if (key) this.openTab(key, e.url);
  }

  private patchTab(id: string, patch: Partial<WebTab>): void {
    const key = Object.keys(this.panes).find((k) => this.panes[k]!.tabs.some((t) => t.id === id));
    if (!key) return;
    this.update(key, (p) => ({ ...p, tabs: p.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
  }

  private update(key: string, fn: (p: PaneState) => PaneState): void {
    this.panes = { ...this.panes, [key]: fn(this.pane(key)) };
    this.subs.forEach((cb) => cb());
  }
}
