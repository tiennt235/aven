import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  AssistantEventSchema,
  AssistantMessageSchema,
  AssistantSettingsSchema,
  AssistantThreadSchema,
  AssistantToolCallSchema,
  ErrorCode,
  type AssistantMessage,
  type AssistantSendRequest,
  type AssistantSettings,
  type AssistantThread,
  type AssistantToolCall,
} from "@aven/protocol";

type EventKind = MessageInitShape<typeof AssistantEventSchema>["kind"];

/** One step of a scripted reply. */
export type AssistantStep =
  | { text: string }
  | { tool: MessageInitShape<typeof AssistantToolCallSchema> }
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
  /** Sends an event kind the UI may not know (A3 actions), raw. */
  raw(kind: EventKind): void;
  done(): void;
  fail(message: string): void;
}

export class AssistantFail extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The host daemon's assistant (docs/specs/assistant.md §4), in memory:
 * threads, messages, settings, and runs that play a script. The default
 * script reads the projects and answers; tests replace `script` or hold a
 * run and drive it through `live`.
 */
export class FakeAssistant {
  readonly threads = new Map<string, AssistantThread>();
  readonly messages = new Map<string, AssistantMessage[]>();
  settings: AssistantSettings = create(AssistantSettingsSchema, { cli: "claude-code", model: "" });
  /** Live runs by thread id. */
  readonly runs = new Map<string, LiveAssistantRun>();
  /** Wait between script steps, so streaming is visible in the harness. */
  stepMs = 0;
  script: (req: AssistantSendRequest) => AssistantStep[] = () => [
    { tool: { name: "list_projects", argumentsJson: "{}", summary: "Read 1 project" } },
    { text: "You have **one project**, " },
    { text: "`aven`, on this computer." },
  ];
  private n = 0;

  constructor(private readonly now: () => number = Date.now) {}

  addThread(title: string, messages: { role: "user" | "assistant"; text: string; tools?: MessageInitShape<typeof AssistantToolCallSchema>[] }[] = [], at = this.now()): AssistantThread {
    const id = `ath_${(++this.n).toString().padStart(4, "0")}`;
    const th = create(AssistantThreadSchema, { id, title: title.slice(0, 60), createdAtUnixMs: BigInt(at), updatedAtUnixMs: BigInt(at), cli: this.settings.cli });
    this.threads.set(id, th);
    this.messages.set(
      id,
      messages.map((m, i) => create(AssistantMessageSchema, { seq: i + 1, role: m.role, text: m.text, tools: (m.tools ?? []).map((t) => create(AssistantToolCallSchema, t)), createdAtUnixMs: BigInt(at) })),
    );
    return th;
  }

  list(): AssistantThread[] {
    return [...this.threads.values()]
      .map((t) => create(AssistantThreadSchema, { ...t, running: this.runs.has(t.id) }))
      .sort((a, b) => Number(b.updatedAtUnixMs - a.updatedAtUnixMs));
  }

  get(id: string) {
    const th = this.threads.get(id);
    if (!th) throw new AssistantFail(ErrorCode.NOT_FOUND, `assistant thread "${id}" not found`);
    return { thread: create(AssistantThreadSchema, { ...th, running: this.runs.has(id) }), messages: this.messages.get(id) ?? [], actions: [] };
  }

  delete(id: string): void {
    this.runs.get(id)?.fail("thread deleted");
    this.threads.delete(id);
    this.messages.delete(id);
  }

  setSettings(cli: string, model: string): AssistantSettings {
    if (cli && cli !== "claude-code" && cli !== "codex") throw new AssistantFail(ErrorCode.INVALID_ARGUMENT, `unknown assistant CLI "${cli}"`);
    this.settings = create(AssistantSettingsSchema, { cli: cli || "claude-code", model: model.trim() });
    return this.settings;
  }

  /**
   * Starts a run. send(event, end) writes one frame of the stream; it
   * returns a stop function for cancel.
   */
  send(req: AssistantSendRequest, write: (e: MessageInitShape<typeof AssistantEventSchema>, end?: boolean) => void): () => void {
    const text = req.text.trim();
    if (!text) throw new AssistantFail(ErrorCode.INVALID_ARGUMENT, "text is required");
    let th = req.threadId ? this.threads.get(req.threadId) : undefined;
    if (req.threadId && !th) throw new AssistantFail(ErrorCode.NOT_FOUND, `assistant thread "${req.threadId}" not found`);
    if (th && this.runs.has(th.id)) throw new AssistantFail(ErrorCode.ALREADY_EXISTS, "a reply is already running in this thread; stop it first");
    th ??= this.addThread(text);
    const threadId = th.id;
    const msgs = this.messages.get(threadId)!;
    const user = create(AssistantMessageSchema, { seq: msgs.length + 1, role: "user", text, createdAtUnixMs: BigInt(this.now()) });
    msgs.push(user);
    const updated = create(AssistantThreadSchema, { ...th, updatedAtUnixMs: BigInt(this.now()), cli: this.settings.cli });
    this.threads.set(threadId, updated);
    const runId = `arun_${(++this.n).toString().padStart(4, "0")}`;
    const send = (kind: EventKind, end?: boolean) => write({ threadId, runId, kind }, end);
    let answer = "";
    const tools: AssistantToolCall[] = [];
    let ended = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const store = () => {
      if (!this.threads.has(threadId) || (!answer.trim() && tools.length === 0)) return undefined;
      const m = create(AssistantMessageSchema, { seq: msgs.length + 1, role: "assistant", text: answer, tools, createdAtUnixMs: BigInt(this.now()) });
      msgs.push(m);
      return m;
    };
    const end = () => {
      ended = true;
      timers.forEach(clearTimeout);
      this.runs.delete(threadId);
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
      raw: (k) => !ended && send(k),
      done: () => {
        if (ended) return;
        const m = store() ?? create(AssistantMessageSchema, { role: "assistant" });
        end();
        send({ case: "done", value: m }, true);
      },
      fail: (message) => {
        if (ended) return;
        store();
        end();
        send({ case: "error", value: message }, true);
      },
    };
    this.runs.set(threadId, run);
    send({ case: "started", value: { thread: create(AssistantThreadSchema, { ...updated, running: true }), userMessage: user } });

    const steps = this.script(req);
    let i = 0;
    const next = () => {
      if (ended) return;
      const s = steps[i++];
      if (!s) return run.done();
      if ("hold" in s) return;
      if ("text" in s) run.delta(s.text);
      else if ("tool" in s) run.tool(s.tool);
      else if ("error" in s) return run.fail(s.error);
      timers.push(setTimeout(next, this.stepMs));
    };
    timers.push(setTimeout(next, this.stepMs));
    // Cancel: the CLI is killed; what was said is kept, like avend.
    return () => {
      if (ended) return;
      store();
      end();
    };
  }

  /** The live run of a thread, or the only live run. */
  live(threadId?: string): LiveAssistantRun {
    const r = threadId ? this.runs.get(threadId) : [...this.runs.values()].at(-1);
    if (!r) throw new Error("no live assistant run");
    return r;
  }
}

