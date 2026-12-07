/** The part of a WebSocket the CDP client uses; a browser WebSocket fits. */
export interface CdpSocket {
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type CdpSocketFactory = (url: string) => CdpSocket;

export const browserSocket: CdpSocketFactory = (url) => new WebSocket(url) as unknown as CdpSocket;

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** A Chrome DevTools Protocol connection (flat sessions). */
export class CdpClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<Listener>>();
  private closeSubs = new Set<(reason: string) => void>();
  closed = false;

  private constructor(private readonly ws: CdpSocket) {
    ws.onmessage = (ev) => this.onMessage(String(ev.data));
    ws.onclose = () => this.shut("The browser closed the DevTools connection.");
    ws.onerror = () => this.shut("DevTools connection failed.");
  }

  static connect(url: string, factory: CdpSocketFactory = browserSocket, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      let ws: CdpSocket;
      try {
        ws = factory(url);
      } catch (e) {
        return reject(e instanceof Error ? e : new Error(String(e)));
      }
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`No answer from ${url}.`));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Could not connect to ${url}.`));
      };
      ws.onclose = ws.onerror;
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error("DevTools connection is closed."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  on(method: string, cb: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(cb);
    return () => set.delete(cb);
  }

  onClose(cb: (reason: string) => void): () => void {
    this.closeSubs.add(cb);
    return () => this.closeSubs.delete(cb);
  }

  close(): void {
    if (this.closed) return;
    this.ws.close();
    this.shut("closed");
  }

  private onMessage(text: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string }; sessionId?: string };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!p) return;
      if (msg.error) p.reject(new Error(msg.error.message ?? "DevTools error"));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.method) for (const cb of this.listeners.get(msg.method) ?? []) cb(msg.params ?? {}, msg.sessionId);
  }

  private shut(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    for (const cb of this.closeSubs) cb(reason);
  }
}

export interface Frame {
  /** Base64 JPEG. */
  data: string;
  /** Page size in CSS pixels the frame shows. */
  width: number;
  height: number;
}

export interface PageInfo {
  url: string;
  title: string;
}

/** Modifier bits as CDP wants them. */
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

const buttons = ["left", "middle", "right"] as const;

/**
 * Watches and drives the first page of a browser: a JPEG screencast about
 * 1280 px wide, mouse and keyboard input, navigation.
 */
export class Screencast {
  private sessionId = "";
  private targetId = "";
  private unsubs: (() => void)[] = [];
  private last: Frame | null = null;

  constructor(
    private readonly cdp: CdpClient,
    private readonly onFrame: (f: Frame) => void,
    private readonly onInfo: (i: PageInfo) => void,
    readonly size = { width: 1280, height: 800 },
  ) {}

  async start(): Promise<void> {
    const { targetInfos } = await this.cdp.send<{ targetInfos: { targetId: string; type: string; url: string; title: string }[] }>("Target.getTargets");
    let page = targetInfos.find((t) => t.type === "page");
    if (!page) {
      const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      page = { targetId, type: "page", url: "about:blank", title: "" };
    }
    this.targetId = page.targetId;
    this.onInfo({ url: page.url, title: page.title });
    const { sessionId } = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    this.sessionId = sessionId;

    this.unsubs.push(
      this.cdp.on("Page.screencastFrame", (p, sid) => {
        if (sid !== this.sessionId) return;
        const meta = (p.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
        this.last = { data: String(p.data), width: meta.deviceWidth || this.size.width, height: meta.deviceHeight || this.size.height };
        this.onFrame(this.last);
        void this.cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, this.sessionId).catch(() => {});
      }),
      this.cdp.on("Target.targetInfoChanged", (p) => {
        const t = p.targetInfo as { targetId: string; url: string; title: string } | undefined;
        if (t?.targetId === this.targetId) this.onInfo({ url: t.url, title: t.title });
      }),
    );
    await this.cdp.send("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    const s = this.sessionId;
    await this.cdp.send("Page.enable", {}, s);
    await this.cdp
      .send("Emulation.setDeviceMetricsOverride", { width: this.size.width, height: this.size.height, deviceScaleFactor: 1, mobile: false }, s)
      .catch(() => {});
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: this.size.width, maxHeight: this.size.height, everyNthFrame: 1 }, s);
  }

  /** Last frame's page size, to map pointer positions. */
  pageSize(): { width: number; height: number } {
    return this.last ?? this.size;
  }

  navigate(url: string): Promise<unknown> {
    return this.cdp.send("Page.navigate", { url }, this.sessionId);
  }

  history(delta: -1 | 1): Promise<unknown> {
    return this.cdp
      .send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory", {}, this.sessionId)
      .then((h) => {
        const e = h.entries[h.currentIndex + delta];
        return e ? this.cdp.send("Page.navigateToHistoryEntry", { entryId: e.id }, this.sessionId) : undefined;
      });
  }

  reload(): Promise<unknown> {
    return this.cdp.send("Page.reload", {}, this.sessionId);
  }

  /** x, y in page CSS pixels. */
  mouse(type: "mousePressed" | "mouseReleased" | "mouseMoved", x: number, y: number, button: number, clickCount: number, mods: number): void {
    void this.cdp
      .send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && button < 0 ? "none" : (buttons[button] ?? "left"), clickCount, modifiers: mods }, this.sessionId)
      .catch(() => {});
  }

  wheel(x: number, y: number, deltaX: number, deltaY: number, mods: number): void {
    void this.cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, modifiers: mods }, this.sessionId).catch(() => {});
  }

  key(type: "keyDown" | "keyUp", e: { key: string; code: string; keyCode: number; mods: number }): void {
    // Printable keys (without Ctrl/Meta) insert text on keyDown; others are raw.
    const printable = e.key.length === 1 && !(e.mods & 2) && !(e.mods & 4);
    const text = type === "keyDown" ? (printable ? e.key : e.key === "Enter" ? "\r" : undefined) : undefined;
    const params: Record<string, unknown> = {
      type: type === "keyDown" && text === undefined ? "rawKeyDown" : type,
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.keyCode,
      modifiers: e.mods,
    };
    if (text !== undefined) {
      params.text = text;
      params.unmodifiedText = text;
    }
    void this.cdp.send("Input.dispatchKeyEvent", params, this.sessionId).catch(() => {});
  }

  stop(): void {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    void this.cdp.send("Page.stopScreencast", {}, this.sessionId).catch(() => {});
  }
}
