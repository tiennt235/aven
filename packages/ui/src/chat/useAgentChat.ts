import { useCallback, useEffect, useRef, useState } from "react";
import { AvenError, ErrorCode, type AvenClient, type ChatPanel } from "@aven/protocol";
import { describeError } from "../errors.js";
import { applyFrame, emptyChat, mergePanels, prependOlder, type ChatData } from "./model.js";

/** Retry delays after a stream fails (not for a refusal: an unsupported kind, a daemon without chat). */
const RETRY_MS = [1000, 2000, 5000];

/**
 * An agent's conversation, live: watch_agent_chat on the agent's machine (the client is machine-scoped), merged by
 * index. Older messages load on request. The stream restarts after a dropped connection; no polling.
 *
 * NOT_FOUND is retried: it is also the host's answer for a machine that is reconnecting ("machine x is not
 * connected"), and the client may stay the same object across that reconnect, so nothing else would restart it.
 */
export function useAgentChat(client: AvenClient | null, agentId: string, active: boolean) {
  const [data, setData] = useState<ChatData>(emptyChat);
  const [error, setError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [ready, setReady] = useState(false);
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    if (!client || !active) return;
    let live = true;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sub: ReturnType<AvenClient["watchAgentChat"]> | null = null;
    // The machine is back (or the chat is shown again): what ended the last stream says nothing about this one,
    // and its first frame can take seconds (the daemon reads the whole transcript).
    setError(null);
    const start = () => {
      let first = true;
      sub = client.watchAgentChat(agentId, (f) => {
        if (!live) return;
        tries = 0;
        setError(null);
        setReady(true);
        // A new stream starts over: its first frame is the whole picture.
        setData((d) => applyFrame(first ? emptyChat : d, f));
        first = false;
      });
      sub.done.then(
        () => undefined,
        (e: unknown) => {
          if (!live) return;
          setError(describeError(e));
          setReady(true);
          const refused = e instanceof AvenError && (e.code === ErrorCode.FAILED_PRECONDITION || e.code === ErrorCode.UNIMPLEMENTED);
          if (refused) return;
          timer = setTimeout(start, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
        },
      );
    };
    start();
    return () => {
      live = false;
      clearTimeout(timer);
      sub?.cancel();
    };
  }, [client, agentId, active]);

  const first = data.messages[0]?.index ?? 0;
  const loadOlder = useCallback(async () => {
    if (!client || loadingOlder) return;
    const before = dataRef.current.messages[0]?.index ?? 0;
    if (before <= 0) return;
    setLoadingOlder(true);
    try {
      const page = await client.readAgentChat(agentId, before, 100);
      setData((d) => prependOlder(d, page.messages));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setLoadingOlder(false);
    }
  }, [client, agentId, loadingOlder]);

  /** A panel copied from the terminal, shown at once (the stream brings it too). */
  const addPanel = useCallback((p: ChatPanel) => setData((d) => ({ ...d, panels: mergePanels(d.panels, [p]) })), []);

  return { data, error, ready, hasOlder: first > 0, loadOlder, loadingOlder, addPanel };
}
