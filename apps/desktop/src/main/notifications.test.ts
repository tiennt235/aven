import { describe, expect, it } from "vitest";
import type { OsNotification, OsNotificationEvent } from "../shared/bridge";
import { badgeText, MAX_SHOWN, Notifier } from "./notifications";

class FakeNative {
  shown = false;
  closed = false;
  private readonly cbs = new Map<string, (...a: unknown[]) => void>();
  constructor(readonly o: { title: string; subtitle: string; body: string; silent: boolean }) {}
  on(event: string, cb: (...a: never[]) => void) {
    this.cbs.set(event, cb as (...a: unknown[]) => void);
  }
  fire(event: string, ...a: unknown[]) {
    this.cbs.get(event)?.(...a);
  }
  show() {
    this.shown = true;
  }
  close() {
    this.closed = true;
    this.fire("close");
  }
}

function setup() {
  const made: FakeNative[] = [];
  const events: OsNotificationEvent[] = [];
  const logs: string[] = [];
  const s = { front: false, supported: true, focused: 0 };
  const notifier = new Notifier({
    supported: () => s.supported,
    create: (o) => {
      const n = new FakeNative(o);
      made.push(n);
      return n;
    },
    windowInFront: () => s.front,
    focusWindow: () => void s.focused++,
    emit: (e) => events.push(e),
    log: (m) => logs.push(m),
  });
  return { made, events, logs, s, notifier };
}
const note = (id: string, more: Partial<OsNotification> = {}): OsNotification => ({ id, title: "Fix login", subtitle: "Finished", body: "Done.", silent: true, ...more });

describe("Notifier", () => {
  it("shows one per id: a newer one closes the older", () => {
    const { made, notifier } = setup();
    notifier.show(note("a"));
    notifier.show(note("b"));
    notifier.show(note("a", { body: "Again." }));
    expect(made.map((n) => [n.o.body, n.shown, n.closed])).toEqual([
      ["Done.", true, true],
      ["Done.", true, false],
      ["Again.", true, false],
    ]);
  });

  it("shows nothing while the window is in front, unless forced, and still drops the stale one", () => {
    const { made, s, notifier } = setup();
    notifier.show(note("a"));
    s.front = true;
    notifier.show(note("a"));
    expect(made).toHaveLength(1);
    expect(made[0]!.closed).toBe(true);
    notifier.show(note("test", { force: true }));
    expect(made).toHaveLength(2);
  });

  it("a click focuses the window, says which, and takes it back", () => {
    const { made, events, s, notifier } = setup();
    notifier.show(note("a"));
    made[0]!.fire("click");
    expect(s.focused).toBe(1);
    expect(events).toEqual([{ type: "click", id: "a" }]);
    expect(made[0]!.closed).toBe(true);
  });

  it("ignores events of one that was replaced", () => {
    const { made, events, notifier } = setup();
    notifier.show(note("a"));
    notifier.show(note("a"));
    made[0]!.fire("click");
    made[0]!.fire("failed", {}, "late");
    expect(events).toEqual([]);
    made[1]!.fire("click");
    expect(events).toHaveLength(1);
  });

  it("reports a refusal, logging the reason and none of the text", () => {
    const { made, events, logs, notifier } = setup();
    notifier.show(note("a", { body: "secret command" }));
    made[0]!.fire("failed", {}, "UNErrorDomain error 1.");
    expect(events).toEqual([{ type: "failed", id: "a", message: "UNErrorDomain error 1." }]);
    expect(logs.join()).toContain("UNErrorDomain error 1.");
    expect(logs.join()).not.toContain("secret");
  });

  it("says so where the system has none", () => {
    const { made, events, s, notifier } = setup();
    s.supported = false;
    notifier.show(note("a"));
    expect(made).toEqual([]);
    expect(events[0]?.type).toBe("failed");
  });

  it("withdraws by id, all on clear, and the oldest past the limit", () => {
    const { made, notifier } = setup();
    notifier.show(note("a"));
    notifier.show(note("b"));
    notifier.withdraw(["a", "nope", 3]);
    notifier.withdraw("b");
    expect(made.map((n) => n.closed)).toEqual([true, false]);
    notifier.clear();
    expect(made[1]!.closed).toBe(true);
    for (let i = 0; i <= MAX_SHOWN; i++) notifier.show(note(`n${i}`));
    expect(made.slice(2).filter((n) => n.closed)).toHaveLength(1);
    expect(made[2]!.closed).toBe(true);
  });

  it("cuts long text and drops what is not text", () => {
    const { made, notifier } = setup();
    notifier.show(note("a", { title: "x".repeat(500), body: 7 as unknown as string }));
    expect(made[0]!.o.title).toHaveLength(120);
    expect(made[0]!.o.title.endsWith("…")).toBe(true);
    expect(made[0]!.o.body).toBe("");
    notifier.show({} as OsNotification);
    expect(made).toHaveLength(1);
  });
});

it("badgeText", () => {
  expect([0, -1, NaN, "3", 1, 99, 100].map(badgeText)).toEqual(["", "", "", "", "1", "99", "99+"]);
});
