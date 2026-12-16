import type { AvenClient, Subscription } from "@aven/protocol";
import { describeError, isClosed } from "./errors.js";

/** Where a TerminalLink delivers what the daemon sends for one session. */
export interface TerminalSink {
  output(data: Uint8Array): void;
  exited(code: number): void;
  /** A quiet message for the user, or null to clear it. */
  status(message: string | null): void;
}

/**
 * Connects one terminal view to one daemon session, independent of the
 * terminal widget. It remembers the last output sequence number so that
 * re-attaching after a reconnect resumes where it stopped instead of
 * replaying (and duplicating) the scrollback.
 */
export class TerminalLink {
  private client: AvenClient | null = null;
  private sub: Subscription | null = null;
  private lastSeq = 0n;
  private size: { cols: number; rows: number } | null = null;
  private sentSize = "";
  /** Whether the pane is on screen: only a shown pane sends its size after a reconnect. */
  private shown = true;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    readonly sessionId: string,
    private readonly sink: TerminalSink,
    private readonly resizeDelayMs = 80,
  ) {}

  /** Attaches through client (detaching from the previous one); null pauses. */
  setClient(client: AvenClient | null): void {
    if (client === this.client || this.disposed) return;
    this.sub?.cancel();
    this.sub = null;
    this.client = client;
    if (client) this.attach(client);
  }

  write(data: Uint8Array): void {
    this.client?.writeSession(this.sessionId, data).catch((e: unknown) => this.report(e));
  }

  /** The pane was shown or hidden. */
  setShown(shown: boolean): void {
    this.shown = shown;
  }

  /**
   * Sends this size even if it was sent before: another device sharing the
   * PTY may have changed it since. For the pane the user is using.
   */
  claim(cols: number, rows: number): void {
    this.sentSize = "";
    this.resize(cols, rows);
  }

  /** Debounced: only the last size of a burst reaches the daemon. */
  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      this.sendSize();
    }, this.resizeDelayMs);
  }

  dispose(): void {
    this.disposed = true;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.sub?.cancel();
    this.sub = null;
    this.client = null;
  }

  private attach(client: AvenClient): void {
    this.sink.status(null);
    const sub = client.attachSession(this.sessionId, this.lastSeq, (o) => {
      if (this.sub !== sub) return;
      // seq names the last chunk in data; anything at or below lastSeq was already shown.
      if (o.data.length > 0 && (o.seq === 0n || o.seq > this.lastSeq)) {
        this.sink.output(o.data);
      }
      if (o.seq > this.lastSeq) this.lastSeq = o.seq;
      if (o.exited) this.sink.exited(o.exitCode);
    });
    this.sub = sub;
    sub.done.catch((e: unknown) => {
      if (this.sub === sub && !isClosed(e)) this.report(e);
    });
    // The daemon keeps the PTY size from before; send ours again after a reconnect.
    this.sentSize = "";
    if (this.size && this.shown) this.sendSize();
  }

  private sendSize(): void {
    const c = this.client;
    if (!c || !this.size) return;
    const key = `${this.size.cols}x${this.size.rows}`;
    if (key === this.sentSize) return;
    this.sentSize = key;
    c.resizeSession(this.sessionId, this.size.cols, this.size.rows).catch((e: unknown) => this.report(e));
  }

  private report(e: unknown): void {
    if (!this.disposed && !isClosed(e)) this.sink.status(describeError(e));
  }
}
