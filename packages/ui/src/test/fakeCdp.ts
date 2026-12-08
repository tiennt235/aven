import type { CdpSocket, CdpSocketFactory } from "../cdp.js";

export interface CdpCall {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/**
 * A Chromium DevTools endpoint in memory: one page target, screencast
 * frames on start and after each navigation, and a record of every
 * command (input events included).
 */
export class FakeCdpBrowser {
  readonly calls: CdpCall[] = [];
  /** URLs sockets were opened to. */
  readonly connects: string[] = [];
  url = "about:blank";
  title = "";
  private sockets = new Set<FakeSocket>();
  private seq = 0;

  /** Base64 JPEG for the current page; the harness draws a picture. */
  constructor(private readonly render: (b: FakeCdpBrowser) => string = () => "/9j/ZmFrZQ==") {}

  factory: CdpSocketFactory = (url) => {
    this.connects.push(url);
    const s = new FakeSocket(this);
    this.sockets.add(s);
    setTimeout(() => s.onopen?.({}), 0);
    return s;
  };

  of(method: string): CdpCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Pushes a screencast frame of the current page to every screencasting socket. */
  frame(): void {
    for (const s of this.sockets) {
      if (!s.casting) continue;
      s.event("Page.screencastFrame", { data: this.render(this), sessionId: ++this.seq, metadata: { deviceWidth: 1280, deviceHeight: 800 } }, "sess-1");
    }
  }

  answer(s: FakeSocket, c: CdpCall): unknown {
    switch (c.method) {
      case "Target.getTargets":
        return { targetInfos: [{ targetId: "page-1", type: "page", url: this.url, title: this.title }] };
      case "Target.attachToTarget":
        return { sessionId: "sess-1" };
      case "Page.startScreencast":
        s.casting = true;
        setTimeout(() => this.frame(), 0);
        return {};
      case "Page.stopScreencast":
        s.casting = false;
        return {};
      case "Page.navigate": {
        this.url = String(c.params.url);
        this.title = new URL(this.url).host;
        setTimeout(() => {
          for (const x of this.sockets) x.event("Target.targetInfoChanged", { targetInfo: { targetId: "page-1", type: "page", url: this.url, title: this.title } });
          this.frame();
        }, 0);
        return { frameId: "f1" };
      }
      case "Page.getNavigationHistory":
        return { currentIndex: 0, entries: [{ id: 1, url: this.url }] };
      default:
        return {};
    }
  }

  drop(s: FakeSocket): void {
    this.sockets.delete(s);
  }
}

class FakeSocket implements CdpSocket {
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  casting = false;
  private open = true;

  constructor(private readonly b: FakeCdpBrowser) {}

  send(data: string): void {
    if (!this.open) return;
    const m = JSON.parse(data) as { id: number } & CdpCall;
    const call: CdpCall = { method: m.method, params: m.params ?? {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) };
    this.b.calls.push(call);
    const result = this.b.answer(this, call);
    setTimeout(() => this.open && this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }), 0);
  }

  event(method: string, params: unknown, sessionId?: string): void {
    if (this.open) this.onmessage?.({ data: JSON.stringify(sessionId ? { method, params, sessionId } : { method, params }) });
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.b.drop(this);
    setTimeout(() => this.onclose?.({}), 0);
  }
}
