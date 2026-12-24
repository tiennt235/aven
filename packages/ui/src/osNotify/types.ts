/** One system notification (macOS Notification Center). */
export interface OsNotification {
  /** What it is about (an agent, a PR): showing another one with this id replaces it. */
  id: string;
  title: string;
  subtitle: string;
  body: string;
  /** Without the system's notification sound. */
  silent: boolean;
  /** Shown while the app is in front too (the test and the first-run one). */
  force?: boolean;
}

export type OsNotificationEvent =
  /** The user clicked it; the window is in front by now. */
  | { type: "click"; id: string }
  /** The system took it. It may still hide it: permission is not reported. */
  | { type: "shown"; id: string }
  /** The system refused it: not allowed, or the app is not signed. */
  | { type: "failed"; id: string; message: string };

/** System notifications of the desktop shell. Without one (web, phones) there is only the inbox. */
export interface OsNotificationsHost {
  /** Shows one, unless the app's window is in front (force: always). */
  show(n: OsNotification): void;
  /** Takes these back from Notification Center. */
  withdraw(ids: string[]): void;
  /** The number on the Dock icon; 0 clears it. */
  setBadge(count: number): void;
  /** Opens the system's notification settings for this app. */
  openSettings(): void;
  onEvent(cb: (e: OsNotificationEvent) => void): () => void;
}
