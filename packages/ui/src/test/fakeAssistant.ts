import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  AssistantActionProgressSchema,
  AssistantActionSchema,
  AssistantActionStatus,
  AssistantEventSchema,
  AssistantMessageSchema,
  AssistantReferenceSchema,
  AssistantSettingsSchema,
  AssistantThreadSchema,
  AssistantToolCallSchema,
  ErrorCode,
  EventSchema,
  type AssistantAction,
  type AssistantEvent,
  type AssistantMessage,
  type AssistantSendRequest,
  type AssistantSettings,
  type AssistantThread,
  type AssistantToolCall,
} from "@aven/protocol";

type EventKind = MessageInitShape<typeof AssistantEventSchema>["kind"];
type BusKind = MessageInitShape<typeof EventSchema>["kind"];
type ActionInit = Pick<MessageInitShape<typeof AssistantActionSchema>, "tool" | "title" | "paramsJson" | "machineId" | "machineName">;

/** One step of a scripted reply. */
export type AssistantStep =
  | { text: string }
  | { tool: MessageInitShape<typeof AssistantToolCallSchema> }
  /** An action tool proposed a card. */
  | { action: ActionInit }
  /** Ends the run with this error (the stream then ends without done). */
  | { error: string }
  /** Stops the script: the run stays live until the test drives it (FakeAssistant.live). */
  | { hold: true };

/** A live run the test can drive. */
export interface LiveAssistantRun {
  threadId: string;
  runId: string;
  request: AssistantSendRequest;
  delta(text: string): void;
  tool(t: MessageInitShape<typeof AssistantToolCallSchema>): void;
  /** Proposes a card, as an action tool does. */
  action(a: ActionInit): AssistantAction;
  /** Sends an event kind raw. */
  raw(kind: EventKind): void;
  done(): void;
  fail(message: string): void;
  /** Stop: what was said is stored, watchers get stopped. */
  stop(): void;
}

/** Writes one frame of a stream; end closes it. Returns false once the stream is gone. */
export type Write = (e: AssistantEvent, end?: boolean) => boolean;

export class AssistantFail extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** How a resolved action ends: its result, or a failure. */
export type ActionOutcome = { resultJson: string } | { error: string };

interface RunState {
  log: AssistantEvent[];
  watchers: Set<Write>;
  ended: boolean;
}

/**
 * The host daemon's assistant (docs/specs/assistant.md §4), in memory:
 * threads, messages, settings, action cards, and runs that play a script.
 * Like avend, a run does not belong to the stream that started it: its
 * events go to a log any watcher follows, cancelling a stream only
 * detaches, and stop ends the run. The default script reads the projects
 * and answers; tests replace `script` or hold a run and drive it through
 * `live`.
 */
export class FakeAssistant {
  readonly threads = new Map<string, AssistantThread>();
  readonly messages = new Map<string, AssistantMessage[]>();
  readonly actions = new Map<string, AssistantAction>();
  settings: AssistantSettings = create(AssistantSettingsSchema, { cli: "claude-code", model: "", webSearch: true, webFetch: "ask", fetchAllowedHosts: [], commandMode: "ask" });
  /** Live runs by thread id. */
  readonly runs = new Map<string, LiveAssistantRun>();
  private readonly state = new Map<string, RunState>();
  /** Wait between script steps, so streaming is visible in the harness. */
  stepMs = 0;
  /** The daemon's note for an attached item (trimmed, could not attach); none by default. */
  refNote: ((r: AssistantSendRequest["references"][number]) => string) | null = null;
  script: (req: AssistantSendRequest) => AssistantStep[] = () => [
    { tool: { name: "list_projects", argumentsJson: "{}", summary: "Read 1 project" } },
    { text: "You have **one project**, " },
    { text: "`aven`, on this computer." },
  ];
  /** How Run ends; default done with a summary. Return null to hold it running (finishAction ends it). */
  outcome: (a: AssistantAction) => ActionOutcome | null = (a) => ({ resultJson: JSON.stringify({ summary: `Ran ${a.tool}` }) });
  /** watch_events of the daemon (set by FakeDaemon). */
  publish: (kind: BusKind) => void = () => {};
  /** Resolve calls still running: their reply waits for finishAction. */
  private readonly held = new Map<string, (a: AssistantAction) => void>();
  private n = 0;

  constructor(private readonly now: () => number = Date.now) {}

  private id(prefix: string) {
    return `${prefix}_${(++this.n).toString().padStart(4, "0")}`;
  }

  addThread(title: string, messages: { role: "user" | "assistant"; text: string; tools?: MessageInitShape<typeof AssistantToolCallSchema>[] }[] = [], at = this.now()): AssistantThread {
    const id = this.id("ath");
    const th = create(AssistantThreadSchema, { id, title: title.slice(0, 60), createdAtUnixMs: BigInt(at), updatedAtUnixMs: BigInt(at), cli: this.settings.cli });
    this.threads.set(id, th);
    this.messages.set(
      id,
      messages.map((m, i) => create(AssistantMessageSchema, { seq: i + 1, role: m.role, text: m.text, tools: (m.tools ?? []).map((t) => create(AssistantToolCallSchema, t)), createdAtUnixMs: BigInt(at) })),
    );
    return th;
  }

  /** Adds a card to a stored message (no run), e.g. a pending one from before a reload. */
  addAction(threadId: string, seq: number, a: ActionInit & { status?: AssistantActionStatus; resultJson?: string; error?: string }): AssistantAction {
    const action = create(AssistantActionSchema, { id: this.id("act"), threadId, seq, status: AssistantActionStatus.PENDING, createdAtUnixMs: BigInt(this.now()), ...a });
    this.actions.set(action.id, action);
    return action;
  }

  private threadOf(id: string): AssistantThread {
    const th = this.threads.get(id);
    if (!th) throw new AssistantFail(ErrorCode.NOT_FOUND, `assistant thread "${id}" not found`);
    return create(AssistantThreadSchema, { ...th, running: this.runs.has(id) });
  }

  list(): AssistantThread[] {
    return [...this.threads.keys()].map((id) => this.threadOf(id)).sort((a, b) => Number(b.updatedAtUnixMs - a.updatedAtUnixMs));
  }

  get(id: string) {
    const thread = this.threadOf(id);
    const actions = [...this.actions.values()].filter((a) => a.threadId === id).sort((a, b) => a.seq - b.seq);
    return { thread, messages: this.messages.get(id) ?? [], actions };
  }

  delete(id: string): void {
    this.runs.get(id)?.stop();
    this.threads.delete(id);
    this.messages.delete(id);
    for (const a of [...this.actions.values()]) if (a.threadId === id) this.actions.delete(a.id);
    this.publish({ case: "assistantThreadRemoved", value: id });
  }

  setSettings(cli: string, model: string, web: { webSearch?: boolean; webFetch?: string; fetchAllowedHosts?: { hosts: string[] }; commandMode?: string } = {}): AssistantSettings {
    if (cli && cli !== "claude-code" && cli !== "codex") throw new AssistantFail(ErrorCode.INVALID_ARGUMENT, `unknown assistant CLI "${cli}"`);
    if (web.webFetch !== undefined && web.webFetch !== "ask" && web.webFetch !== "off") throw new AssistantFail(ErrorCode.INVALID_ARGUMENT, `web_fetch must be "ask" or "off"`);
    const s = this.settings;
    this.settings = create(AssistantSettingsSchema, {
      cli: cli || "claude-code",
      model: model.trim(),
      machine: s.machine,
      remote: s.remote,
      webSearch: web.webSearch ?? s.webSearch,
      webFetch: web.webFetch ?? s.webFetch,
      fetchAllowedHosts: web.fetchAllowedHosts ? [...new Set(web.fetchAllowedHosts.hosts.map((h) => h.toLowerCase()))] : s.fetchAllowedHosts,
      commandMode: web.commandMode ?? s.commandMode,
    });
    this.publish({ case: "assistantSettingsChanged", value: this.settings });
    return this.settings;
  }

  /** Follows a thread's live run from its first event; false when none is live (the stream ends at once). */
  watch(threadId: string, write: Write): boolean {
    this.threadOf(threadId);
    const st = this.state.get(threadId);
    if (!st || st.ended) return false;
    for (const e of st.log) if (!write(e)) return true;
    st.watchers.add(write);
    return true;
  }

  /** Detaches a stream from its run (cancel, or the connection dropped). */
  detach(write: Write): void {
    for (const st of this.state.values()) st.watchers.delete(write);
  }

  stopRun(threadId: string): void {
    this.threadOf(threadId);
    this.runs.get(threadId)?.stop();
  }

  /** Starts a run and attaches write to it. */
  send(req: AssistantSendRequest, write: Write): void {
    const text = req.text.trim();
    // As avend: attachments are kept without their text (300 characters) or bytes; images by name.
    const references = [
      ...req.references.map((r) => create(AssistantReferenceSchema, { ...r, text: r.text.slice(0, 300), note: this.refNote?.(r) ?? "" })),
      ...req.images.map((i) => create(AssistantReferenceSchema, { kind: "image", label: i.name })),
    ];
    if (!text && references.length === 0) throw new AssistantFail(ErrorCode.INVALID_ARGUMENT, "text is required");
    let th = req.threadId ? this.threads.get(req.threadId) : undefined;
    if (req.threadId && !th) throw new AssistantFail(ErrorCode.NOT_FOUND, `assistant thread "${req.threadId}" not found`);
    if (th && this.runs.has(th.id)) throw new AssistantFail(ErrorCode.ALREADY_EXISTS, "a reply is already running in this thread; stop it first");
    th ??= this.addThread(text || `About ${references.map((r) => r.label).join(", ")}`);
    const threadId = th.id;
    const msgs = this.messages.get(threadId)!;
    const user = create(AssistantMessageSchema, { seq: msgs.length + 1, role: "user", text, references, createdAtUnixMs: BigInt(this.now()) });
    msgs.push(user);
    const updated = create(AssistantThreadSchema, { ...th, updatedAtUnixMs: BigInt(this.now()), cli: this.settings.cli });
    this.threads.set(threadId, updated);
    const runId = this.id("arun");
    const st: RunState = { log: [], watchers: new Set([write]), ended: false };
    this.state.set(threadId, st);
    const send = (kind: EventKind, last = false) => {
      const e = create(AssistantEventSchema, { threadId, runId, kind });
      st.log.push(e);
      for (const w of [...st.watchers]) if (!w(e, last)) st.watchers.delete(w);
      if (last) st.watchers.clear();
    };
    let answer = "";
    const tools: AssistantToolCall[] = [];
    let ended = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const seq = user.seq + 1;
    const store = () => {
      if (!this.threads.has(threadId) || (!answer.trim() && tools.length === 0)) return undefined;
      const m = create(AssistantMessageSchema, { seq, role: "assistant", text: answer, tools, createdAtUnixMs: BigInt(this.now()) });
      msgs.push(m);
      return m;
    };
    const end = (kind: EventKind) => {
      ended = true;
      timers.forEach(clearTimeout);
      this.runs.delete(threadId);
      send(kind, true);
      st.ended = true;
      if (this.threads.has(threadId)) this.publish({ case: "assistantThreadUpserted", value: this.threadOf(threadId) });
    };
    const run: LiveAssistantRun = {
      threadId,
      runId,
      request: req,
      delta: (t) => {
        if (ended) return;
        answer += t;
        send({ case: "textDelta", value: t });
      },
      tool: (t) => {
        if (ended) return;
        const call = create(AssistantToolCallSchema, t);
        tools.push(call);
        send({ case: "tool", value: call });
      },
      action: (init) => {
        const a = this.addAction(threadId, seq, init);
        if (ended) return a;
        const call = create(AssistantToolCallSchema, { name: init.tool, argumentsJson: init.paramsJson, summary: `Proposed: ${init.title}` });
        tools.push(call);
        send({ case: "tool", value: call });
        send({ case: "action", value: a });
        this.publish({ case: "assistantActionUpserted", value: a });
        return a;
      },
      raw: (k) => !ended && send(k),
      done: () => {
        if (ended) return;
        end({ case: "done", value: store() ?? create(AssistantMessageSchema, { role: "assistant" }) });
      },
      fail: (message) => {
        if (ended) return;
        store();
        end({ case: "error", value: message });
      },
      stop: () => {
        if (ended) return;
        end({ case: "stopped", value: store() ?? create(AssistantMessageSchema, { role: "assistant" }) });
      },
    };
    this.runs.set(threadId, run);
    send({ case: "started", value: { thread: create(AssistantThreadSchema, { ...updated, running: true }), userMessage: user } });
    this.publish({ case: "assistantThreadUpserted", value: this.threadOf(threadId) });

    const steps = this.script(req);
    let i = 0;
    const next = () => {
      if (ended) return;
      const s = steps[i++];
      if (!s) return run.done();
      if ("hold" in s) return;
      if ("text" in s) run.delta(s.text);
      else if ("tool" in s) run.tool(s.tool);
      else if ("action" in s) run.action(s.action);
      else if ("error" in s) return run.fail(s.error);
      timers.push(setTimeout(next, this.stepMs));
    };
    timers.push(setTimeout(next, this.stepMs));
  }

  private setAction(a: AssistantAction): AssistantAction {
    this.actions.set(a.id, a);
    this.publish({ case: "assistantActionUpserted", value: a });
    return a;
  }

  /**
   * resolve_assistant_action: dismiss, or run (pending → running → the
   * outcome). reply gets the action afterwards; a held run replies when
   * finishAction ends it. Not pending: replies with the state as it is.
   */
  resolve(id: string, run: boolean, reply: (a: AssistantAction) => void, alwaysAllow = false): void {
    const a = this.actions.get(id);
    if (!a) throw new AssistantFail(ErrorCode.NOT_FOUND, `assistant action "${id}" not found`);
    if (a.status !== AssistantActionStatus.PENDING) return reply(a);
    if (!run) return reply(this.setAction(create(AssistantActionSchema, { ...a, status: AssistantActionStatus.DISMISSED })));
    if (a.tool === "web_fetch") {
      // A page the CLI asked to open: allowed at once; always adds its host.
      const host = String((JSON.parse(a.paramsJson || "{}") as { host?: string }).host ?? "");
      let summary = "Allowed";
      if (alwaysAllow && host) {
        if (!this.settings.fetchAllowedHosts.includes(host)) this.settings = create(AssistantSettingsSchema, { ...this.settings, fetchAllowedHosts: [...this.settings.fetchAllowedHosts, host] });
        summary = `Allowed. ${host} opens without asking from now on`;
      }
      return reply(this.setAction(create(AssistantActionSchema, { ...a, status: AssistantActionStatus.DONE, resultJson: JSON.stringify({ summary, always: alwaysAllow || undefined }) })));
    }
    const running = this.setAction(create(AssistantActionSchema, { ...a, status: AssistantActionStatus.RUNNING }));
    const out = this.outcome(running);
    if (!out) {
      this.held.set(id, reply);
      return;
    }
    reply(this.finishAction(id, out));
  }

  /** Progress of a running action, as avend publishes it. */
  progressAction(id: string, label: string, percent: number): void {
    const a = this.actions.get(id);
    if (!a) throw new Error(`no action ${id}`);
    this.publish({ case: "assistantActionUpserted", value: create(AssistantActionSchema, { ...a, progress: create(AssistantActionProgressSchema, { label, percent }) }) });
  }

  /** Ends a running action (a held resolve gets its reply). */
  finishAction(id: string, out: ActionOutcome): AssistantAction {
    const a = this.actions.get(id);
    if (!a) throw new Error(`no action ${id}`);
    const next = this.setAction(
      create(AssistantActionSchema, {
        ...a,
        ...("error" in out ? { status: AssistantActionStatus.FAILED, error: out.error } : { status: AssistantActionStatus.DONE, resultJson: out.resultJson }),
      }),
    );
    const reply = this.held.get(id);
    this.held.delete(id);
    reply?.(next);
    return next;
  }

  /** The live run of a thread, or the only live run. */
  live(threadId?: string): LiveAssistantRun {
    const r = threadId ? this.runs.get(threadId) : [...this.runs.values()].at(-1);
    if (!r) throw new Error("no live assistant run");
    return r;
  }
}
