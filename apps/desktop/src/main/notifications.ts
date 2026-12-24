import type { OsNotification, OsNotificationEvent } from "../shared/bridge";

/** What the notifier needs of Electron's Notification. */
export interface NativeNotification {
  on(event: "click" | "show" | "close", cb: () => void): unknown;
  on(event: "failed", cb: (e: unknown, error: string) => void): unknown;
  show(): void;
  close(): void;
}

export interface NotifierDeps {
  supported(): boolean;
  create(o: { title: string; subtitle: string; body: string; silent: boolean }): NativeNotification;
  /** The main window is shown and focused: its user sees the inbox. */
  windowInFront(): boolean;
  /** Brings the main window to the front. */
  focusWindow(): void;
  emit(e: OsNotificationEvent): void;
  log(msg: string): void;
}

/** The most notifications kept; the oldest is taken back past that. */
export const MAX_SHOWN = 100;

const text = (v: unknown, max: number) => {
  const chars = [...(typeof v === "string" ? v : "")];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

/**
 * Shows the renderer's notifications, one per id. A replaced one is closed
 * and a new one made, rather than reusing Electron's own id: Electron takes
 * a notification back when its object is collected, and with a shared id the
 * old object would take the new one with it. The objects are kept here for
 * the same reason, and because a click is reported on them.
 */
export class Notifier {
  private readonly shown = new Map<string, NativeNotification>();

  /** The last answer was a yes: logged when it changes. */
  private accepted = false;

  constructor(private readonly d: NotifierDeps) {}

  show(n: OsNotification): void {
    if (typeof n?.id !== "string" || !n.id) return;
    this.withdraw([n.id]);
    if (!n.force && this.d.windowInFront()) return;
    if (!this.d.supported()) return this.d.emit({ type: "failed", id: n.id, message: "This system has no notifications." });
    const { id } = n;
    const native = this.d.create({ title: text(n.title, 120), subtitle: text(n.subtitle, 160), body: text(n.body, 240), silent: Boolean(n.silent) });
    // Events of one already replaced or taken back say nothing about its id now.
    const current = () => this.shown.get(id) === native;
    native.on("click", () => {
      if (!current()) return;
      this.withdraw([id]);
      this.d.focusWindow();
      this.d.emit({ type: "click", id });
    });
    native.on("show", () => {
      if (!this.accepted) this.d.log("the system accepts notifications");
      this.accepted = true;
      if (current()) this.d.emit({ type: "shown", id });
    });
    native.on("close", () => {
      if (current()) this.shown.delete(id);
    });
    native.on("failed", (_e, error) => {
      this.accepted = false;
      // Only the reason: titles and commands do not belong in the log.
      this.d.log(`the system refused a notification: ${error}`);
      if (!current()) return;
      this.shown.delete(id);
      this.d.emit({ type: "failed", id, message: String(error) });
    });
    this.shown.set(id, native);
    if (this.shown.size > MAX_SHOWN) this.withdraw([this.shown.keys().next().value!]);
    native.show();
  }

  withdraw(ids: unknown): void {
    if (!Array.isArray(ids)) return;
    for (const id of ids) {
      const native = this.shown.get(id);
      if (!native) continue;
      this.shown.delete(id);
      native.close();
    }
  }

  /** Takes every one back: the page that knows what they open is gone. */
  clear(): void {
    this.withdraw([...this.shown.keys()]);
  }
}

/** The Dock badge for an unread count: "" clears it. */
export function badgeText(count: unknown): string {
  if (typeof count !== "number" || !(count >= 1)) return "";
  return count > 99 ? "99+" : String(Math.floor(count));
}
