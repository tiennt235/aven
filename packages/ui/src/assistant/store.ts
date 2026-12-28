import { AssistantActionStatus, AvenError, ErrorCode, type AssistantAction, type AssistantEvent, type AssistantMessage, type AssistantSettings, type AssistantThread, type AssistantToolCall, type AvenClient, type Event as DaemonEvent, type Subscription } from "@aven/protocol";
import { describeError } from "../errors.js";
import { isThemeAction, runThemeAction, themeProposal } from "../theme/proposal.js";
import type { Attachment, RefInit, RefView } from "./mentions.js";
import { classifyError, type AssistantContextInit, type TurnError } from "./model.js";

/** What a message carries besides its text: references (mentions, attachments) and images. */
export interface SendExtras {
  references: RefInit[];
  images: { name: string; mediaType: string; data: Uint8Array }[];
}

/** A reference as a bubble shows it, before and after the daemon stored it. */
export type ShownRef = RefView;

export const ASSISTANT_MIN = 360;
export const ASSISTANT_MAX = 480;
export const clampAssistant = (w: number) => Math.round(Math.min(ASSISTANT_MAX, Math.max(ASSISTANT_MIN, w)));

/** Key of the thread a new conversation starts in, before the daemon names it. */
export const NEW = "";

/** A reply being streamed into this window: sent here, or re-attached with watch_assistant_thread. */
export interface LiveRun {
  key: string;
  text: string;
  user: AssistantMessage | null;
  /** The user's text, shown until the daemon echoes it. */
  userText: string;
  /** What the user attached, shown with it until the echo. */
  userRefs: ShownRef[];
  /** What was sent besides the text, for Retry. */
  extras?: SendExtras;
  answer: string;
  tools: AssistantToolCall[];
  /** Re-attached to a run started elsewhere (another window, before a reload). */
  watched: boolean;
}

/** One thread as the panel shows it. */
export interface ThreadView {
  thread: AssistantThread | null;
  messages: AssistantMessage[];
  /** Action cards, by the message seq they belong to. */
  actions: AssistantAction[];
  loading: boolean;
  error: string | null;
}

export interface AssistantState {
  connected: boolean;
  open: boolean;
  width: number;
  /** The thread on screen; NEW for a new conversation. */
  current: string;
  views: ReadonlyMap<string, ThreadView>;
  runs: ReadonlyMap<string, LiveRun>;
  /** The last turn's failure per thread key, until the next send; Retry sends the same text and attachments. */
  errors: ReadonlyMap<string, TurnError & { text: string; extras?: SendExtras }>;
  threads: AssistantThread[] | null;
  threadsError: string | null;
  settings: AssistantSettings | null;
  settingsError: string | null;
  /** A run said the CLI is not logged in (the pill says so until a run succeeds). */
  notLoggedIn: boolean;
  /** Text and attachments to put in the composer (palette's "Ask Aven", "Ask Aven about this"), with a counter so the same text twice still lands. */
  draft: { text?: string; seq: number; attachments?: Attachment[] };
  /** Why Run or Dismiss failed to reach the daemon, per action id (the card shows it). */
  actionErrors: ReadonlyMap<string, string>;
}

/** A new card waiting for Run or Dismiss, for the inbox while the panel is closed. */
export interface CardProposed {
  threadId: string;
  actionId: string;
  title: string;
  machine: string;
}

/** A finished run, for the inbox while the panel is closed. */
export interface RunFinished {
  threadId: string;
  title: string;
  ok: boolean;
  /** Error message or the reply's first line. */
  detail: string;
}

interface Prefs {
  width: number;
  threadId: string;
}

const PREFS_KEY = "aven.assistant";

function loadPrefs(): Prefs {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PREFS_KEY) ?? "null") as Partial<Prefs> | null;
    return {
      width: typeof raw?.width === "number" && Number.isFinite(raw.width) ? clampAssistant(raw.width) : 400,
      threadId: typeof raw?.threadId === "string" ? raw.threadId : NEW,
    };
  } catch {
    return { width: 400, threadId: NEW };
  }
}

/** Pause before watching events again after the stream failed. */
const EVENTS_RETRY_MS = 1000;

const emptyView = (): ThreadView => ({ thread: null, messages: [], actions: [], loading: true, error: null });

const newRun = (key: string, text: string, watched: boolean, userRefs: ShownRef[] = []): LiveRun => ({ key, text, user: null, userText: text, userRefs, answer: "", tools: [], watched });

/** The bubble's references of what is being sent: the references, then the images by name. */
const shownRefs = (x: SendExtras | undefined): ShownRef[] => [...(x?.references ?? []), ...(x?.images ?? []).map((i) => ({ kind: "image", label: i.name }))];

/**
 * The assistant panel's state, kept above the panel so a reply keeps
 * streaming while the panel is closed or the page changes. Threads live in
 * the host daemon; this client remembers the panel width and the last
 * thread (localStorage `aven.assistant`).
 */
export class AssistantStore {
  private state: AssistantState;
  private readonly subs = new Set<() => void>();
  private readonly finished = new Set<(r: RunFinished) => void>();
  private readonly proposed = new Set<(c: CardProposed) => void>();
  private client: AvenClient | null = null;
  private events: Subscription | null = null;
  private readonly streams = new Map<string, Subscription>();
  /** Runs the user stopped: their stream ending is not an error. */
  private readonly stopped = new Set<string>();
  /** Stop pressed before a new thread had its id: stop once it does. */
  private readonly stopOnStart = new Set<string>();
  /** Cards already announced to the inbox. */
  private readonly announced = new Set<string>();

  constructor() {
    const p = loadPrefs();
    this.state = {
      connected: false,
      open: false,
      width: p.width,
      current: p.threadId,
      views: new Map(),
      runs: new Map(),
      errors: new Map(),
      threads: null,
      threadsError: null,
      settings: null,
      settingsError: null,
      notLoggedIn: false,
      draft: { text: "", seq: 0 },
      actionErrors: new Map(),
    };
  }

  readonly subscribe = (cb: () => void) => {
    this.subs.add(cb);
    return () => this.subs.delete(cb);
  };
  readonly getState = () => this.state;
  onFinished(cb: (r: RunFinished) => void): () => void {
    this.finished.add(cb);
    return () => this.finished.delete(cb);
  }
  /** A new card (from any window) waits for Run or Dismiss. */
  onProposed(cb: (c: CardProposed) => void): () => void {
    this.proposed.add(cb);
    return () => this.proposed.delete(cb);
  }

  private set(patch: Partial<AssistantState>): void {
    this.state = { ...this.state, ...patch };
    if ("width" in patch || "current" in patch) this.savePrefs();
    this.subs.forEach((cb) => cb());
  }

  private savePrefs(): void {
    try {
      globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify({ width: this.state.width, threadId: this.state.current }));
    } catch {
      // Storage full or blocked: the preference lasts until reload.
    }
  }

  private setView(id: string, patch: Partial<ThreadView>): void {
    const views = new Map(this.state.views);
    views.set(id, { ...(views.get(id) ?? emptyView()), ...patch });
    this.set({ views });
  }

  /**
   * The host daemon's client; null while disconnected. Runs live in the
   * daemon, not in the link: a new client re-attaches to them.
   */
  setClient(client: AvenClient | null): void {
    if (client === this.client) return;
    this.client = client;
    this.events?.cancel();
    this.events = null;
    // Streams of the old link are gone; their runs go on in the daemon.
    this.streams.clear();
    this.stopped.clear();
    this.set({ connected: Boolean(client), views: new Map(), runs: new Map(), threads: null, settings: null });
    if (!client) return;
    this.watchEvents(client);
    void this.loadSettings();
    if (this.state.open) this.loadCurrent();
  }

  /** Thread and card changes from every window (watch_events). */
  private watchEvents(client: AvenClient): void {
    const sub = client.watchEvents((e) => this.client === client && this.onDaemonEvent(e));
    this.events = sub;
    sub.done.catch((e: unknown) => {
      if (this.client !== client || this.events !== sub) return;
      // A daemon without events: cards still update from this window's own calls.
      if (e instanceof AvenError && e.code === ErrorCode.UNIMPLEMENTED) return;
      // Fell behind: re-list what is on screen and watch again, after a pause.
      setTimeout(() => {
        if (this.client !== client || this.events !== sub) return;
        this.loadCurrent();
        this.watchEvents(client);
      }, EVENTS_RETRY_MS);
    });
  }

  private onDaemonEvent(e: DaemonEvent): void {
    const k = e.kind;
    switch (k.case) {
      case "assistantActionUpserted":
        return this.upsertAction(k.value, true);
      case "assistantSettingsChanged":
        return this.set({ settings: k.value });
      case "assistantThreadUpserted": {
        const th = k.value;
        const threads = this.state.threads;
        if (threads) {
          const rest = threads.filter((t) => t.id !== th.id);
          this.set({ threads: [th, ...rest].sort((a, b) => Number(b.updatedAtUnixMs - a.updatedAtUnixMs)) });
        }
        if (!this.state.views.has(th.id)) return;
        this.setView(th.id, { thread: th });
        // A run started in another window: follow it here too.
        if (th.running) this.attach(th.id);
        return;
      }
      case "assistantThreadRemoved": {
        const id = k.value;
        const views = new Map(this.state.views);
        views.delete(id);
        this.set({ views, threads: this.state.threads?.filter((t) => t.id !== id) ?? null, current: this.state.current === id ? NEW : this.state.current });
        return;
      }
    }
  }

  /** Puts a card's new state in its thread; a new pending card from the bus tells the inbox. */
  private upsertAction(a: AssistantAction, fromBus = false, force = false): void {
    const view = this.state.views.get(a.threadId);
    if (view) {
      const i = view.actions.findIndex((x) => x.id === a.id);
      const actions = [...view.actions];
      if (i < 0) actions.push(a);
      else if (force || actions[i]!.status === AssistantActionStatus.PENDING || a.status !== AssistantActionStatus.PENDING) actions[i] = a;
      this.setView(a.threadId, { actions });
    }
    if (fromBus && a.status === AssistantActionStatus.PENDING && !this.announced.has(a.id)) {
      this.announced.add(a.id);
      if (!this.state.open) this.proposed.forEach((cb) => cb({ threadId: a.threadId, actionId: a.id, title: a.title, machine: a.machineName }));
    }
  }

  // --- panel ---

  /** Opens the panel; text replaces the composer's text, attachments are added to its chips. */
  open(text?: string, attachments?: Attachment[]): void {
    const patch: Partial<AssistantState> = { open: true };
    if (text !== undefined || attachments) patch.draft = { seq: this.state.draft.seq + 1, ...(text !== undefined ? { text } : {}), ...(attachments ? { attachments } : {}) };
    this.set(patch);
    this.loadCurrent();
    if (!this.state.settings) void this.loadSettings();
  }
  close(): void {
    this.set({ open: false });
  }
  toggle(): void {
    if (this.state.open) this.close();
    else this.open();
  }
  setWidth(w: number): void {
    this.set({ width: clampAssistant(w) });
  }

  // --- threads ---

  newThread(): void {
    this.set({ current: NEW });
  }

  selectThread(id: string): void {
    this.set({ current: id });
    this.loadThread(id);
  }

  private loadCurrent(): void {
    if (this.state.current !== NEW) this.loadThread(this.state.current);
  }

  /** Loads (or reloads) a thread; a run this window is streaming keeps its live part. */
  loadThread(id: string): void {
    const client = this.client;
    if (!client || id === NEW) return;
    const had = this.state.views.get(id);
    if (!had) this.setView(id, { loading: true });
    client.getAssistantThread(id).then(
      (d) => {
        if (this.client !== client) return;
        for (const a of d.actions) this.announced.add(a.id);
        this.setView(id, { thread: d.thread ?? null, messages: d.messages, actions: d.actions, loading: false, error: null });
        // A reply still running (sent before a reload, or in another window): re-attach.
        if (d.thread?.running) this.attach(id);
      },
      (e) => {
        if (this.client !== client) return;
        // The last thread was deleted (elsewhere): start fresh.
        if (/not found/i.test(describeError(e)) && this.state.current === id) {
          const views = new Map(this.state.views);
          views.delete(id);
          return this.set({ views, current: NEW });
        }
        this.setView(id, { loading: false, error: describeError(e) });
      },
    );
  }

  /** Follows the thread's live run from its first event (watch_assistant_thread). */
  private attach(id: string): void {
    const client = this.client;
    if (!client || this.streams.has(id) || this.state.runs.has(id)) return;
    const runs = new Map(this.state.runs);
    runs.set(id, newRun(id, "", true));
    this.set({ runs });
    const sub = client.watchAssistantThread(id, (e) => this.client === client && this.onEvent(id, e));
    this.streams.set(id, sub);
    sub.done.then(
      () => this.client === client && this.endRun(id, null),
      (e) => this.client === client && this.endRun(id, describeError(e)),
    );
  }

  loadThreads(): void {
    const client = this.client;
    if (!client) return;
    client.listAssistantThreads().then(
      (threads) => this.client === client && this.set({ threads, threadsError: null }),
      (e) => this.client === client && this.set({ threadsError: describeError(e) }),
    );
  }

  async deleteThread(id: string): Promise<void> {
    const client = this.client;
    if (!client) throw new Error("Not connected to the daemon");
    if (this.streams.has(id)) this.stopped.add(id);
    // The daemon stops the run first; its stream ends with "stopped".
    await client.deleteAssistantThread(id);
    const views = new Map(this.state.views);
    views.delete(id);
    const errors = new Map(this.state.errors);
    errors.delete(id);
    this.set({
      views,
      errors,
      threads: this.state.threads?.filter((t) => t.id !== id) ?? null,
      current: this.state.current === id ? NEW : this.state.current,
    });
  }

  /** Deletes every thread (Settings › Assistant). */
  async clearAll(): Promise<number> {
    const client = this.client;
    if (!client) throw new Error("Not connected to the daemon");
    const threads = await client.listAssistantThreads();
    for (const t of threads) await this.deleteThread(t.id);
    this.set({ threads: [], current: NEW });
    return threads.length;
  }

  // --- settings ---

  async loadSettings(): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const settings = await client.getAssistantSettings();
      if (this.client === client) this.set({ settings, settingsError: null });
    } catch (e) {
      if (this.client === client) this.set({ settingsError: describeError(e) });
    }
  }

  async saveSettings(cli: string, model: string): Promise<void> {
    const client = this.client;
    if (!client) throw new Error("Not connected to the daemon");
    const settings = await client.setAssistantSettings({ cli, model });
    this.set({ settings, notLoggedIn: cli === this.state.settings?.cli ? this.state.notLoggedIn : false });
  }

  /** Saves the web settings (search on/off, page fetches ask/off, the allowed sites); the rest stays. */
  async saveWebSettings(web: { webSearch?: boolean; webFetch?: "ask" | "off"; allowedHosts?: string[] }): Promise<void> {
    const client = this.client;
    const cur = this.state.settings;
    if (!client || !cur) throw new Error("Not connected to the daemon");
    const settings = await client.setAssistantSettings({
      cli: cur.cli,
      model: cur.model,
      webSearch: web.webSearch,
      webFetch: web.webFetch,
      fetchAllowedHosts: web.allowedHosts ? { hosts: web.allowedHosts } : undefined,
    });
    this.set({ settings });
  }

  /** "Run commands without asking": "auto" is on, "ask" off; the daemon keeps it for its machine. */
  async saveCommandMode(commandMode: "ask" | "auto"): Promise<void> {
    const client = this.client;
    const cur = this.state.settings;
    if (!client || !cur) throw new Error("Not connected to the daemon");
    const settings = await client.setAssistantSettings({ cli: cur.cli, model: cur.model, commandMode });
    if (this.client === client) this.set({ settings });
  }

  // --- runs ---

  /** Sends text in the current thread (or a new one). False when a reply is already running there. */
  send(text: string, context: AssistantContextInit | null, extras?: SendExtras): boolean {
    const client = this.client;
    const key = this.state.current;
    const body = text.trim();
    const attached = (extras?.references.length ?? 0) + (extras?.images.length ?? 0) > 0;
    if ((!body && !attached) || this.state.runs.has(key) || this.state.views.get(key)?.thread?.running) return false;
    const errors = new Map(this.state.errors);
    errors.delete(key);
    if (!client) {
      errors.set(key, { kind: "failed", message: "Not connected to the daemon", text: body, ...(extras ? { extras } : {}) });
      this.set({ errors });
      return false;
    }
    const run = { ...newRun(key, body, false, shownRefs(extras)), ...(extras ? { extras } : {}) };
    const runs = new Map(this.state.runs);
    runs.set(key, run);
    this.set({ runs, errors });

    let at = key;
    const sub = client.assistantSend({ threadId: key, text: body, context: context ?? undefined, references: extras?.references ?? [], images: extras?.images ?? [] }, (e) => {
      if (this.client === client) at = this.onEvent(at, e);
    });
    this.streams.set(key, sub);
    sub.done.then(
      () => this.client === client && this.endRun(at, null),
      (e) => this.client === client && this.endRun(at, describeError(e)),
    );
    return true;
  }

  /**
   * Stop: stop_assistant_run kills the CLI; what was said so far stays.
   * Closing the stream would not: the run belongs to the daemon.
   */
  stop(): void {
    const key = this.state.current;
    if (!this.state.runs.has(key)) return;
    this.stopped.add(key);
    if (key === NEW) {
      this.stopOnStart.add(key);
      return;
    }
    this.stopRun(key);
  }

  private stopRun(threadId: string): void {
    const client = this.client;
    client?.stopAssistantRun(threadId).catch((e: unknown) => {
      this.stopped.delete(threadId);
      const errors = new Map(this.state.errors);
      errors.set(threadId, { kind: "failed", message: `Could not stop the reply: ${describeError(e)}`, text: this.state.runs.get(threadId)?.text ?? "", ...(this.state.runs.get(threadId)?.extras ? { extras: this.state.runs.get(threadId)!.extras } : {}) });
      this.set({ errors });
    });
  }

  // --- action cards ---

  /**
   * Run (the stored parameters, as this client) or Dismiss. With apply, Run
   * does that first and tells the daemon only when it succeeded. The card shows
   * running at once; the daemon's answer (or another window's event) sets
   * the rest. A second click while it runs does nothing.
   */
  async resolveAction(a: AssistantAction, run: boolean, apply?: () => Promise<void>, alwaysAllow = false): Promise<void> {
    const client = this.client;
    if (!client || a.status !== AssistantActionStatus.PENDING) return;
    const actionErrors = new Map(this.state.actionErrors);
    actionErrors.delete(a.id);
    this.set({ actionErrors });
    const fail = (text: string) => {
      const errs = new Map(this.state.actionErrors);
      errs.set(a.id, text);
      this.set({ actionErrors: errs });
    };
    // Themes are applied here, on this device (theme/proposal.ts): refuse what cannot load before telling the daemon.
    const theme = isThemeAction(a);
    if (run && theme) {
      const p = themeProposal(a);
      if (p.errors.length) return fail(`Not run: ${p.errors.join(" ")}`);
    }
    if (run) this.upsertAction({ ...a, status: AssistantActionStatus.RUNNING });
    // Actions the client carries out (an agent profile's Save): first here, and
    // only once that worked does the daemon mark the card done.
    if (run && apply) {
      try {
        await apply();
      } catch (e) {
        if (this.client !== client) return;
        // Back to pending: the daemon never heard of it.
        this.upsertAction(a, false, true);
        return fail(`Not saved: ${describeError(e)}`);
      }
    }
    try {
      const done = await client.resolveAssistantAction(a.id, run, alwaysAllow);
      this.upsertAction(done);
      if (theme && run && done.status === AssistantActionStatus.DONE) {
        const err = await runThemeAction(done);
        if (err) fail(`Could not apply it here: ${err}`);
      }
    } catch (e) {
      if (this.client !== client) return;
      const errs = new Map(this.state.actionErrors);
      errs.set(a.id, `Could not reach the daemon: ${describeError(e)}`);
      this.set({ actionErrors: errs });
      // Not run: back to pending, unless the daemon says otherwise.
      this.loadThread(a.threadId);
    }
  }

  private patchRun(key: string, patch: Partial<LiveRun>): void {
    const r = this.state.runs.get(key);
    if (!r) return;
    const runs = new Map(this.state.runs);
    runs.set(key, { ...r, ...patch });
    this.set({ runs });
  }

  /** Applies one event; returns the run's key (a new thread's id once started). */
  private onEvent(key: string, e: AssistantEvent): string {
    const k = e.kind;
    switch (k.case) {
      case "started": {
        const th = k.value.thread;
        if (!th) return key;
        const id = th.id;
        const run = this.state.runs.get(key);
        if (key !== id && run) {
          // A new thread got its id: move the run there.
          const runs = new Map(this.state.runs);
          runs.delete(key);
          runs.set(id, { ...run, key: id, user: k.value.userMessage ?? null });
          const sub = this.streams.get(key);
          this.streams.delete(key);
          if (sub) this.streams.set(id, sub);
          if (this.stopped.delete(key)) this.stopped.add(id);
          if (this.stopOnStart.delete(key)) this.stopRun(id);
          const views = new Map(this.state.views);
          const prev = views.get(id);
          views.set(id, { ...(prev ?? emptyView()), thread: th, loading: false });
          this.set({ runs, views, current: this.state.current === key ? id : this.state.current });
          this.loadThreads();
          return id;
        }
        this.patchRun(key, { user: k.value.userMessage ?? null });
        this.setView(key, { thread: th });
        return key;
      }
      case "textDelta": {
        const r = this.state.runs.get(key);
        if (r) this.patchRun(key, { answer: r.answer + k.value });
        return key;
      }
      case "tool": {
        const r = this.state.runs.get(key);
        if (r) this.patchRun(key, { tools: [...r.tools, k.value] });
        return key;
      }
      case "action": {
        this.upsertAction(k.value);
        return key;
      }
      case "done": {
        this.finish(key, k.value.text || k.value.tools.length ? k.value : null, null);
        return key;
      }
      case "stopped": {
        this.stopped.delete(key);
        this.finish(key, k.value.text || k.value.tools.length ? k.value : null, "", true);
        return key;
      }
      case "error": {
        this.finish(key, null, k.value);
        return key;
      }
      // Kinds this client does not know.
      default:
        return key;
    }
  }

  /**
   * The stream ended without done, error or stopped. A watch that found
   * nothing running (the run ended just before) only reloads the thread;
   * otherwise the call itself failed.
   */
  private endRun(key: string, err: string | null): void {
    this.streams.delete(key);
    const run = this.state.runs.get(key);
    if (!run) {
      this.stopped.delete(key);
      return;
    }
    if (run.watched && err === null) {
      const runs = new Map(this.state.runs);
      runs.delete(key);
      this.set({ runs });
      this.loadThread(key);
      return;
    }
    const stopped = this.stopped.delete(key);
    this.finish(key, null, stopped ? "" : (err ?? "The reply ended without an answer"), stopped);
  }

  /** Moves a run into its thread's messages, with the error that ended it, if any. */
  private finish(key: string, answer: AssistantMessage | null, err: string | null, cancelled = false): void {
    const run = this.state.runs.get(key);
    if (!run) return;
    this.streams.delete(key);
    const runs = new Map(this.state.runs);
    runs.delete(key);
    const view = this.state.views.get(key) ?? { ...emptyView(), loading: false };
    const messages = [...view.messages];
    const seen = (seq: number) => messages.some((m) => m.seq === seq);
    if (run.user && !seen(run.user.seq)) messages.push(run.user);
    if (answer) {
      if (!seen(answer.seq)) messages.push(answer);
    }
    else if (err !== null && (run.answer.trim() || run.tools.length)) {
      // avend stored what was said; show the same without a reload.
      messages.push({ $typeName: "aven.v1.AssistantMessage", seq: (run.user?.seq ?? 0) + 1, role: "assistant", text: run.answer, tools: run.tools, references: [], createdAtUnixMs: BigInt(Date.now()) });
    }
    const views = new Map(this.state.views);
    views.set(key, { ...view, messages, loading: false, thread: view.thread ? { ...view.thread, running: false } : view.thread });
    const errors = new Map(this.state.errors);
    let notLoggedIn = this.state.notLoggedIn;
    if (err !== null) {
      const e = cancelled ? { kind: "cancelled" as const, message: "" } : classifyError(err);
      errors.set(key, { ...e, text: run.text, ...(run.extras ? { extras: run.extras } : {}) });
      if (e.kind === "not-logged-in") notLoggedIn = true;
    } else notLoggedIn = false;
    this.set({ runs, views, errors, notLoggedIn });
    if (key !== NEW) this.loadThreads();
    if (!cancelled && key !== NEW && !run.watched) {
      const title = view.thread?.title || run.text.slice(0, 60);
      const detail = err !== null ? classifyError(err).message : (answer?.text ?? run.answer).trim().split("\n")[0] ?? "";
      this.finished.forEach((cb) => cb({ threadId: key, title, ok: err === null, detail }));
    }
  }

  /** Puts a failed turn's text back for another try. */
  retry(context: AssistantContextInit | null): void {
    const e = this.state.errors.get(this.state.current);
    if (e) this.send(e.text, context, e.extras);
  }
}
