import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronRight, SquareTerminal } from "lucide-react";
import type { AssistantCommand, AssistantToolCall } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import type { AssistantStore } from "./store.js";

// run_command (docs/specs/assistant.md): the commands that ran without a card, and the
// "Run commands without asking" switch in the panel header, its marker and Settings › Assistant.

/** What a command printed: scrolls past 160px and takes focus; a failed command's starts at its end, where the error is. */
export function CommandOutput({ output, truncated, failed }: { output: string; truncated: boolean; failed: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (failed && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [failed]);
  const text = output.replace(/\n+$/, "");
  if (!text) return <p className="asst-cmd-empty">No output</p>;
  return (
    <>
      <pre ref={box} className="asst-param-long asst-cmd-print mono" tabIndex={0} role="group" aria-label="Output">
        {text}
      </pre>
      {truncated ? <p className="asst-cmd-empty">The middle of the output was left out.</p> : null}
    </>
  );
}

function outcome(c: AssistantCommand): { text: string; bad: boolean } {
  if (c.error) return { text: "did not finish", bad: true };
  if (c.result?.timedOut) return { text: "timed out", bad: true };
  const code = c.result?.exitCode ?? 0;
  if (code < 0) return { text: "ended by a signal", bad: true };
  return { text: `exit ${code}`, bad: code !== 0 };
}

/** The turn's commands that ran at once, each a line with its output. */
export function CommandRuns({ tools }: { tools: readonly AssistantToolCall[] }) {
  const runs = tools.flatMap((t) => (t.command ? [t.command] : []));
  if (runs.length === 0) return null;
  return (
    <ul className="asst-cmds" aria-label="Commands">
      {runs.map((c, i) => (
        <CommandRun key={i} command={c} />
      ))}
    </ul>
  );
}

function CommandRun({ command: c }: { command: AssistantCommand }) {
  const [open, setOpen] = useState(true);
  const end = outcome(c);
  return (
    <li className="asst-cmd">
      <button type="button" className="asst-tools-line" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="asst-caret" aria-hidden>
          <Icon icon={ChevronRight} size={ICON.sm} />
        </span>
        <span className={`mono asst-cmd-text ${open ? "full" : "ellipsis"}`}>{c.command}</span>
        <span className={`asst-cmd-exit ${end.bad ? "bad" : ""}`}>{end.text}</span>
      </button>
      {open ? (
        <div className="asst-cmd-body">
          <p className="asst-cmd-where">
            {c.reason === "auto" ? "Ran without asking" : "Read-only"} on {c.machineName || "this computer"}
            {c.cwd ? (
              <>
                {" in "}
                <span className="mono">{c.cwd}</span>
              </>
            ) : null}
          </p>
          {c.error ? <p className="asst-cmd-error">{c.error}</p> : <CommandOutput output={c.result?.output ?? ""} truncated={c.result?.truncated ?? false} failed={end.bad} />}
        </div>
      ) : null}
    </li>
  );
}

/** The daemon's switch: null for a daemon without run_command. */
export const autoRun = (mode: string | undefined): boolean | null => (mode ? mode === "auto" : null);

/** Header toggle and, while on, the marker strip under the header. */
export function useAutoRun(store: AssistantStore) {
  const s = useSyncExternalStore(store.subscribe, store.getState);
  const on = autoRun(s.settings?.commandMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (next: boolean) => {
    setBusy(true);
    setError("");
    store
      .saveCommandMode(next ? "auto" : "ask")
      .catch((e) => setError(`Could not turn Auto-run ${next ? "on" : "off"}: ${describeError(e)}`))
      .finally(() => setBusy(false));
  };
  const usable = on !== null && s.connected;
  return {
    on: on === true,
    toggle: usable ? (
      <IconButton
        icon={SquareTerminal}
        label="Run commands without asking"
        description={on ? "on" : "off"}
        aria-pressed={on === true}
        className="asst-auto-toggle"
        // Not disabled while saving: that would drop the focus.
        aria-disabled={busy || undefined}
        onClick={() => !busy && set(!on)}
      />
    ) : null,
    marker: (
      <>
        {on ? (
          <div className="asst-auto" role="status">
            <Icon icon={SquareTerminal} size={ICON.sm} />
            <span>
              <strong>Auto-run on</strong> · commands run without asking
            </span>
            <button type="button" className="btn small-btn" disabled={!s.connected} aria-disabled={busy || undefined} onClick={() => !busy && set(false)}>
              Turn off
            </button>
          </div>
        ) : null}
        {error ? (
          <p className="asst-auto-error" role="alert">
            {error}
          </p>
        ) : null}
      </>
    ),
  };
}

/** Settings › Assistant › Commands. Hidden for a daemon without run_command. */
export function CommandSettings({ store, where }: { store: AssistantStore; where: string }) {
  const on = autoRun(useSyncExternalStore(store.subscribe, store.getState).settings?.commandMode);
  const [error, setError] = useState("");
  const help = useId();
  if (on === null) return null;
  return (
    <div className="asst-web-settings">
      <h3>Commands</h3>
      <label className="setting setting-check">
        <input
          type="checkbox"
          checked={on}
          aria-describedby={help}
          onChange={(e) => {
            setError("");
            store.saveCommandMode(e.target.checked ? "auto" : "ask").catch((x) => setError(describeError(x)));
          }}
        />
        <span>Run commands without asking</span>
      </label>
      <p className="quiet" id={help}>
        Off: simple read-only commands such as ls and git status run at once, and every other command waits for Run on a card. On: every
        command runs at once with your user's permissions, on {where} and the machines it reaches. Commands asked for in Telegram always wait
        for Run on a card, read-only ones too.
      </p>
      {error ? <p className="form-error">{error}</p> : null}
    </div>
  );
}
