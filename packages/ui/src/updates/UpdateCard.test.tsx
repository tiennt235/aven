import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { SessionSchema, SessionState } from "@aven/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UpdateCard } from "./UpdateCard.js";
import { CARD_GAP, CARD_INSET, LATER_KEY, cardPlacement, cardStep, liveSessions, noteLine } from "./cardState.js";
import type { UpdateCommand, UpdatesHost, UpdateState, UpdateView } from "./types.js";

function setup(status: UpdateState, live = { terminals: 0, agents: 0 }) {
  const sent: UpdateCommand[] = [];
  let settings = 0;
  const host: UpdatesHost = { send: (c) => sent.push(c), onView: () => () => {}, request: () => {} };
  const view = (s: UpdateState): UpdateView => ({ status: s, currentVersion: "0.3.0", channel: "prerelease", auto: true, lastChecked: null });
  const ui = (s: UpdateState) => <UpdateCard host={host} view={view(s)} live={live} onOpenSettings={() => settings++} />;
  const r = render(ui(status));
  return {
    sent,
    settings: () => settings,
    set: (s: UpdateState) => act(() => r.rerender(ui(s))),
    unmount: () => r.unmount(),
  };
}
const card = () => screen.queryByRole("region", { name: "Aven update" });

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe("UpdateCard", () => {
  it("a .deb's new version: notes line, Download opens the release page, then steps aside for this run", () => {
    const h = setup({ state: "available", version: "0.4.0", notes: "• Faster terminal start\n• More", manual: true });
    const c = card()!;
    expect(within(c).getByRole("status").textContent).toContain("Aven 0.4.0 is available");
    expect(within(c).getByText("Faster terminal start")).toBeTruthy();
    fireEvent.click(within(c).getByRole("button", { name: "Download" }));
    expect(h.sent).toEqual([{ op: "install" }]);
    expect(card()).toBeNull();
    expect(localStorage.getItem(LATER_KEY)).toBeNull();
  });

  it("long notes give a What's new link to Settings › Updates", () => {
    const h = setup({ state: "available", version: "0.4.0", notes: "x".repeat(200), manual: true });
    fireEvent.click(within(card()!).getByRole("button", { name: "What’s new" }));
    expect(h.settings()).toBe(1);
  });

  it("an in-place download runs unseen, and the card appears at ready", () => {
    const h = setup({ state: "available", version: "0.4.0", notes: "", manual: false });
    expect(card()).toBeNull();
    h.set({ state: "downloading", version: "0.4.0", percent: 30, transferred: 46500000, total: 155000000 });
    expect(card()).toBeNull();
    h.set({ state: "ready", version: "0.4.0" });
    const c = card()!;
    expect(within(c).getByRole("status").textContent).toBe("Aven 0.4.0 is ready");
    fireEvent.click(within(c).getByRole("button", { name: "Restart to update" }));
    expect(h.sent).toEqual([{ op: "install" }]);
  });

  it("ready says running terminals and agents outlive the restart", () => {
    setup({ state: "ready", version: "0.4.0" }, { terminals: 2, agents: 1 });
    expect(within(card()!).getByRole("status").textContent).toContain(
      "2 terminals and 1 agent keep running; Aven reconnects to them after the restart.",
    );
  });

  it("an error on the way: Retry checks again and the download then shows progress; Later still hides it", () => {
    const h = setup({ state: "downloading", version: "0.4.0", percent: 50, transferred: 77500000, total: 155000000 });
    h.set({ state: "error", message: "net::ERR_CONNECTION_RESET" });
    const c = card()!;
    expect(within(c).getByText("Update to Aven 0.4.0 failed")).toBeTruthy();
    expect(within(c).getByText("net::ERR_CONNECTION_RESET")).toBeTruthy();
    fireEvent.click(within(c).getByRole("button", { name: "Settings › Updates" }));
    expect(h.settings()).toBe(1);
    fireEvent.click(within(c).getByRole("button", { name: "Retry" }));
    expect(h.sent).toEqual([{ op: "check" }]);
    h.set({ state: "checking" });
    h.set({ state: "available", version: "0.4.0", notes: "", manual: false });
    h.set({ state: "downloading", version: "0.4.0", percent: 42, transferred: 65100000, total: 155000000 });
    const bar = within(card()!).getByRole("progressbar", { name: "Downloading Aven 0.4.0" });
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(within(card()!).getByText("42%")).toBeTruthy();
    fireEvent.click(within(card()!).getByRole("button", { name: "Later" }));
    expect(card()).toBeNull();
  });

  it("a failed check with no update under way stays out of the card", () => {
    const h = setup({ state: "checking" });
    h.set({ state: "error", message: "offline" });
    expect(card()).toBeNull();
  });

  it("Later (and Escape on the card) hides that version on this device; a newer one shows again", () => {
    const h = setup({ state: "ready", version: "0.4.0" });
    fireEvent.click(within(card()!).getByRole("button", { name: "Later" }));
    expect(card()).toBeNull();
    expect(localStorage.getItem(LATER_KEY)).toBe("0.4.0");
    h.unmount();

    // Remembered across runs.
    const again = setup({ state: "ready", version: "0.4.0" });
    expect(card()).toBeNull();
    again.set({ state: "ready", version: "0.4.1" });
    const c = card()!;
    fireEvent.keyDown(within(c).getByRole("button", { name: "Restart to update" }), { key: "Escape" });
    expect(card()).toBeNull();
    expect(localStorage.getItem(LATER_KEY)).toBe("0.4.1");
    expect(again.sent).toEqual([]);
  });

  it("announces politely and never takes focus", () => {
    const before = document.activeElement;
    setup({ state: "ready", version: "0.4.0" });
    expect(within(card()!).getByRole("status").getAttribute("aria-live")).toBe("polite");
    expect(document.activeElement).toBe(before);
  });
});

describe("cardStep", () => {
  const ctx = { version: "0.4.0", inFlight: false, engaged: false };
  it("maps updater states to card steps", () => {
    expect(cardStep({ state: "idle" }, ctx)).toBeNull();
    expect(cardStep({ state: "none" }, ctx)).toBeNull();
    expect(cardStep({ state: "unsupported", message: "dev" }, ctx)).toBeNull();
    expect(cardStep({ state: "downloading", version: "", percent: 5, transferred: 7750000, total: 155000000 }, { ...ctx, engaged: true })).toEqual({ step: "downloading", version: "0.4.0", percent: 5 });
    expect(cardStep({ state: "error", message: "x" }, { ...ctx, inFlight: true })).toEqual({ step: "error", version: "0.4.0", message: "x" });
    // A download that failed or stalled part-way names its own version, and offers Retry.
    expect(cardStep({ state: "error", message: "reset", version: "0.5.22" }, ctx)).toEqual({ step: "error", version: "0.5.22", message: "reset" });
    expect(cardStep({ state: "stalled", version: "0.5.22", transferred: 1, total: 2, message: "No data received for 60 s." }, { ...ctx, inFlight: true })).toEqual({
      step: "error",
      version: "0.5.22",
      message: "No data received for 60 s.",
      stalled: true,
    });
  });
  it("takes a short first line of the notes", () => {
    expect(noteLine("## Highlights\n- one")).toBe("Highlights");
    expect(noteLine("")).toBeNull();
    expect(noteLine("y".repeat(91))).toBeNull();
  });
});

describe("liveSessions", () => {
  it("counts running terminals and agents across machines", () => {
    const s = (id: string, state: SessionState, agentId = "") => [id, create(SessionSchema, { id, state, agentId })] as const;
    const a = { sessions: new Map([s("1", SessionState.RUNNING), s("2", SessionState.RUNNING, "ag"), s("3", SessionState.EXITED)]) };
    const b = { sessions: new Map([s("4", SessionState.RUNNING)]) };
    expect(liveSessions([a, b])).toEqual({ terminals: 2, agents: 1 });
  });
});

describe("cardPlacement", () => {
  const win = { width: 1440, height: 900 };
  const card = { width: 320, height: 110 };
  const floor = 876; // a 24px status bar
  const base = { right: CARD_INSET, bottom: 900 - floor + CARD_INSET, width: 320 };
  const fabAt = (corner: "tl" | "tr" | "bl" | "br") => {
    const left = corner.endsWith("r") ? 1440 - 16 - 46 : 16;
    const top = corner.startsWith("b") ? floor - 16 - 46 : 16;
    return { left, top, right: left + 46, bottom: top + 46 };
  };

  it("sits in the bottom-right corner above the status bar", () => {
    expect(cardPlacement(win, floor, card, null)).toEqual(base);
    expect(cardPlacement(win, 900, card, null).bottom).toBe(CARD_INSET);
  });

  it("stays put when the instant button is in another corner", () => {
    for (const c of ["tl", "tr", "bl"] as const) expect(cardPlacement(win, floor, card, fabAt(c))).toEqual(base);
  });

  it("rises above the instant button when they share the bottom-right corner", () => {
    const fab = fabAt("br");
    expect(cardPlacement(win, floor, card, fab)).toEqual({ ...base, bottom: 900 - fab.top + CARD_GAP });
  });

  it("narrows on a phone, and the button in its corner still lifts it", () => {
    const phone = { width: 390, height: 844 };
    const fab = { left: 390 - 14 - 46, top: 844 - 24 - 14 - 46, right: 390 - 14, bottom: 844 - 24 - 14 };
    const p = cardPlacement(phone, 820, card, fab);
    expect(p.width).toBe(390 - 2 * CARD_INSET);
    expect(p.bottom).toBe(844 - fab.top + CARD_GAP);
  });
});
