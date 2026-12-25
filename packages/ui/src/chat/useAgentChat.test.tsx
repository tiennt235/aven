import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { AvenError, ErrorCode, type AgentChat, type AvenClient } from "@aven/protocol";
import type { MachineEntry } from "../fleet.js";
import { useMachineAlerts } from "../statusbar/hooks.js";
import { useAgentChat } from "./useAgentChat.js";

/** A stream opened on the stub client: the test plays the daemon. */
interface Stream<T> {
  frame(f: T): void;
  fail(code: ErrorCode, message: string): Promise<void>;
  cancelled: boolean;
}

function stub<T>(call: "watchAgentChat" | "watchMachineStats") {
  const streams: Stream<T>[] = [];
  const client = {
    [call]: (_: unknown, cb: (f: T) => void) => {
      let reject!: (e: unknown) => void;
      const done = new Promise<void>((_res, rej) => (reject = rej));
      const s: Stream<T> = {
        frame: (f) => act(() => cb(f)),
        fail: (code, message) => act(async () => reject(new AvenError(code, message))),
        cancelled: false,
      };
      streams.push(s);
      return { done, cancel: () => void (s.cancelled = true) };
    },
  } as unknown as AvenClient;
  return { client, streams };
}

const frame = (...texts: string[]) =>
  ({ messages: texts.map((text, index) => ({ index, text })), total: texts.length, replace: false, panels: [] }) as unknown as AgentChat;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("useAgentChat across a machine reconnect", () => {
  const start = () => {
    const { client, streams } = stub<AgentChat>("watchAgentChat");
    const hook = renderHook(({ c }: { c: AvenClient | null }) => useAgentChat(c, "agt_1", true), { initialProps: { c: client as AvenClient | null } });
    streams[0]!.frame(frame("one"));
    return { client, streams, ...hook };
  };

  it("keeps trying while the host answers that the machine is not connected (the client stays the same)", async () => {
    const { streams, result } = start();
    await streams[0]!.fail(ErrorCode.INTERNAL, "machine disconnected");
    expect(result.current.error).toBe("machine disconnected");
    await wait(1000);
    await streams[1]!.fail(ErrorCode.NOT_FOUND, "machine delulu is not connected");
    await wait(2000);
    await streams[2]!.fail(ErrorCode.NOT_FOUND, "machine delulu is not connected");
    await wait(5000);
    expect(streams).toHaveLength(4);
    streams[3]!.frame(frame("one", "two"));
    expect(result.current.error).toBeNull();
    expect(result.current.data.messages.map((m) => m.text)).toEqual(["one", "two"]);
  });

  it("drops the old error as soon as the machine is back, before the first frame", async () => {
    const { client, streams, result, rerender } = start();
    await streams[0]!.fail(ErrorCode.INTERNAL, "machine disconnected");
    rerender({ c: null });
    expect(result.current.error).toBe("machine disconnected");
    await wait(10_000);
    expect(streams).toHaveLength(1);
    rerender({ c: client });
    expect(streams).toHaveLength(2);
    expect(result.current.error).toBeNull();
    expect(result.current.data.messages.map((m) => m.text)).toEqual(["one"]); // what was shown stays until the frame
    streams[1]!.frame(frame("one", "two"));
    expect(result.current.data.messages).toHaveLength(2);
  });

  it("does not retry a refusal", async () => {
    const { streams, result } = start();
    await streams[0]!.fail(ErrorCode.FAILED_PRECONDITION, "shell agents have no chat view");
    await wait(60_000);
    expect(streams).toHaveLength(1);
    expect(result.current.error).toBe("shell agents have no chat view");
  });
});

describe("useMachineAlerts across a machine reconnect", () => {
  it("watches again after a drop, on the same client", async () => {
    const { client, streams } = stub<never>("watchMachineStats");
    const entries = [{ id: "m1", state: { client } }] as unknown as MachineEntry[];
    const { unmount } = renderHook(() => useMachineAlerts(entries, ""));
    await streams[0]!.fail(ErrorCode.INTERNAL, "machine disconnected");
    await wait(5000);
    await streams[1]!.fail(ErrorCode.NOT_FOUND, "machine delulu is not connected");
    await wait(5000);
    expect(streams).toHaveLength(3);
    await streams[2]!.fail(ErrorCode.UNIMPLEMENTED, "no stats");
    await wait(60_000);
    expect(streams).toHaveLength(3);
    unmount();
    expect(streams[2]!.cancelled).toBe(true);
  });
});
