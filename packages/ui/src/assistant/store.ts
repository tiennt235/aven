import type { AssistantAction, AssistantEvent, AssistantMessage, AssistantSettings, AssistantThread, AssistantToolCall, AvenClient, Subscription } from "@aven/protocol";
import { describeError } from "../errors.js";
import { classifyError, type AssistantContextInit, type TurnError } from "./model.js";

export const ASSISTANT_MIN = 360;
export const ASSISTANT_MAX = 480;
export const clampAssistant = (w: number) => Math.round(Math.min(ASSISTANT_MAX, Math.max(ASSISTANT_MIN, w)));

/** Key of the thread a new conversation starts in, before the daemon names it. */
export const NEW = "";

/** A reply being streamed into this window. */
export interface LiveRun {
  key: string;
  text: string;
  user: AssistantMessage | null;
  /** The user's text, shown until the daemon echoes it. */
  userText: string;
  answer: string;
  tools: AssistantToolCall[];
}

/** One thread as the panel shows it. */
export interface ThreadView {
  thread: AssistantThread | null;
  messages: AssistantMessage[];
  /** Phase A3 cards; kept so the panel has them when it learns to draw them. */
  actions: AssistantAction[];
  loading: boolean;
  error: string | null;
  /** A run started elsewhere (another window) is still going: polled until it ends. */
  runningElsewhere: boolean;
}

export interface AssistantState {
  connected: boolean;
  open: boolean;
  width: number;
  /** The thread on screen; NEW for a new conversation. */
  current: string;
  views: ReadonlyMap<string, ThreadView>;
  runs: ReadonlyMap<string, LiveRun>;
  /** The last turn's failure per thread key, until the next send. */
  errors: ReadonlyMap<string, TurnError & { text: string }>;
  threads: AssistantThread[] | null;
  threadsError: string | null;
  settings: AssistantSettings | null;
  settingsError: string | null;
  /** A run said the CLI is not logged in (the pill says so until a run succeeds). */
  notLoggedIn: boolean;
  /** Text to put in the composer (palette's "Ask AVEN"), with a counter so the same text twice still lands. */
  draft: { text: string; seq: number };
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

/** Poll interval for a run that another window is streaming. */
export const POLL_MS = 2000;

const emptyView = (): ThreadView => ({ thread: null, messages: [], actions: [], loading: true, error: null, runningElsewhere: false });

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
  private client: AvenClient | null = null;
  private readonly streams = new Map<string, Subscription>();
  private readonly polls = new Map<string, ReturnType<typeof setTimeout>>();
  /** Runs the user stopped: their stream ending is not an error. */
  private readonly stopped = new Set<string>();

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

  /** The host daemon's client; null while disconnected. Live streams end with the link. */
  setClient(client: AvenClient | null): void {
    if (client === this.client) return;
    this.client = client;
    this.polls.forEach(clearTimeout);
    this.polls.clear();
    this.set({ connected: Boolean(client), views: new Map(), threads: null, settings: null });
    if (!client) return;
    void this.loadSettings();
    if (this.state.open) this.loadCurrent();
  }

  // --- panel ---

  open(text?: string): void {
    const patch: Partial<AssistantState> = { open: true };
    if (text !== undefined) patch.draft = { text, seq: this.state.draft.seq + 1 };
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
        const elsewhere = Boolean(d.thread?.running) && !this.state.runs.has(id);
        this.setView(id, { thread: d.thread ?? null, messages: d.messages, actions: d.actions, loading: false, error: null, runningElsewhere: elsewhere });
        this.schedulePoll(id, elsewhere);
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

  private schedulePoll(id: string, on: boolean): void {
    const t = this.polls.get(id);
    if (t) clearTimeout(t);
    this.polls.delete(id);
    if (!on) return;
    this.polls.set(
      id,
      setTimeout(() => {
        this.polls.delete(id);
        this.loadThread(id);
      }, POLL_MS),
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
    const sub = this.streams.get(id);
    if (sub) {
      this.stopped.add(id);
      sub.cancel();
    }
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

  // --- runs ---

  /** Sends text in the current thread (or a new one). False when a reply is already running there. */
  send(text: string, context: AssistantContextInit | null): boolean {
    const client = this.client;
    const key = this.state.current;
    const body = text.trim();
    if (!body || this.state.runs.has(key) || this.state.views.get(key)?.runningElsewhere) return false;
    const errors = new Map(this.state.errors);
    errors.delete(key);
    if (!client) {
      errors.set(key, { kind: "failed", message: "Not connected to the daemon", text: body });
      this.set({ errors });
      return false;
    }
    const run: LiveRun = { key, text: body, user: null, userText: body, answer: "", tools: [] };
    const runs = new Map(this.state.runs);
    runs.set(key, run);
    this.set({ runs, errors });

    let at = key;
    const sub = client.assistantSend({ threadId: key, text: body, context: context ?? undefined }, (e) => {
      at = this.onEvent(at, e);
    });
    this.streams.set(key, sub);
    sub.done.then(
      () => this.endRun(at, null),
      (e) => this.endRun(at, describeError(e)),
    );
    return true;
  }

  /** Stop: the cancel frame kills the CLI; what was said so far stays. */
  stop(): void {
    const key = this.state.current;
    const sub = this.streams.get(key);
    if (!sub) return;
    this.stopped.add(key);
    sub.cancel();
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
      case "done": {
        this.finish(key, k.value.text || k.value.tools.length ? k.value : null, null);
        return key;
      }
      case "error": {
        this.finish(key, null, k.value);
        return key;
      }
      // "action" (phase A3) and kinds this client does not know: nothing to show yet.
      default:
        return key;
    }
  }

  /** The stream ended: without done or error it was stopped, or the call itself failed. */
  private endRun(key: string, err: string | null): void {
    this.streams.delete(key);
    if (!this.state.runs.has(key)) {
      this.stopped.delete(key);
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
    if (run.user && !messages.some((m) => m.seq === run.user!.seq)) messages.push(run.user);
    if (answer) messages.push(answer);
    else if (err !== null && (run.answer.trim() || run.tools.length)) {
      // avend stored what was said; show the same without a reload.
      messages.push({ $typeName: "aven.v1.AssistantMessage", seq: (run.user?.seq ?? 0) + 1, role: "assistant", text: run.answer, tools: run.tools, createdAtUnixMs: BigInt(Date.now()) });
    }
    const views = new Map(this.state.views);
    views.set(key, { ...view, messages, loading: false });
    const errors = new Map(this.state.errors);
    let notLoggedIn = this.state.notLoggedIn;
    if (err !== null) {
      const e = cancelled ? { kind: "cancelled" as const, message: "" } : classifyError(err);
      errors.set(key, { ...e, text: run.text });
      if (e.kind === "not-logged-in") notLoggedIn = true;
    } else notLoggedIn = false;
    this.set({ runs, views, errors, notLoggedIn });
    if (key !== NEW) this.loadThreads();
    if (!cancelled && key !== NEW) {
      const title = view.thread?.title || run.text.slice(0, 60);
      const detail = err !== null ? classifyError(err).message : (answer?.text ?? run.answer).trim().split("\n")[0] ?? "";
      this.finished.forEach((cb) => cb({ threadId: key, title, ok: err === null, detail }));
    }
  }

  /** Puts a failed turn's text back for another try. */
  retry(context: AssistantContextInit | null): void {
    const e = this.state.errors.get(this.state.current);
    if (e) this.send(e.text, context);
  }
}
