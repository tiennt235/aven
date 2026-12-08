import { useCallback, useEffect, useRef, useState } from "react";
import { describeError } from "./errors.js";

/**
 * Runs an async UI action, tracking whether it is in flight and keeping its
 * error as a short message instead of letting it escape.
 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      if (live.current) setError(describeError(e));
      return undefined;
    } finally {
      if (live.current) setBusy(false);
    }
  }, []);

  return { busy, error, run, clear: () => setError(null) };
}
