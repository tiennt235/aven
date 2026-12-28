import { useEffect, useRef, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";

/** Each machine's toggle: "Put open points on the board on <machine>". */
export const boardPointsLabel = (machine: string) => `Put open points on the board on ${machine}`;

/** Its delay, in minutes. */
export const boardAfterLabel = (machine: string) => `Minutes without a message from you on ${machine}`;

const MAX_MINUTES = 24 * 60;
/** How long typing must pause before the minutes are saved: "3" on the way to "30" is no choice. */
const SAVE_AFTER_MS = 700;
const validMinutes = (v: string) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= MAX_MINUTES;

/**
 * Settings › Agents: whether what a Claude Code reply leaves the user goes on the project's board once they have
 * not written in that chat for a while, and how long (docs/board.md, "From the chats"). Per connected machine.
 */
export function AgentBoardSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  if (live.length === 0) return null;
  return (
    <div className="agent-permissions">
      <h3>Board</h3>
      <p className="quiet">
        When a Claude Code reply asks you something or lists what waits on you, and you do not write in that chat for this long, Aven puts it on
        the project&rsquo;s board. Filing uses none of your subscription.
      </p>
      {live.map((m) => (
        <BoardRow key={m.id || "host"} id={m.id || "host"} label={m.label} client={m.client!} />
      ))}
    </div>
  );
}

function BoardRow({ id, label, client }: { id: string; label: string; client: AvenClient }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [minutes, setMinutes] = useState("");
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  useEffect(() => {
    let live = true;
    client.getAgentSettings().then(
      (s) => {
        if (!live) return;
        // Unset: a daemon from before this setting.
        if (s.boardPoints === undefined) return setOld(true);
        setOn(s.boardPoints);
        setMinutes(String(s.boardAfterMinutes ?? ""));
        setSaved(String(s.boardAfterMinutes ?? ""));
      },
      (e) => live && (isUnimplemented(e) ? setOld(true) : setError(describeError(e))),
    );
    return () => {
      live = false;
    };
  }, [client]);
  const change = async (next: boolean) => {
    setError(null);
    setOn(next);
    try {
      setOn((await client.setAgentSettings({ boardPoints: next })).boardPoints ?? next);
    } catch (e) {
      setOn(!next);
      setError(describeError(e));
    }
  };
  // Saved once typing pauses, on Enter, on leaving the field, and when the page goes with the field still focused
  // (a shortcut): no blur comes then.
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; save: () => void } | null>(null);
  const flush = () => {
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.timer);
    pending.current = null;
    p.save();
  };
  useEffect(() => flush, []);
  const type = (v: string) => {
    setMinutes(v);
    setError(null);
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    if (!validMinutes(v)) return;
    const save = () =>
      void client.setAgentSettings({ boardAfterMinutes: Number(v) }).then(
        () => setSaved(v),
        (e) => setError(describeError(e)),
      );
    pending.current = { timer: setTimeout(flush, SAVE_AFTER_MS), save };
  };
  const leave = () => {
    if (validMinutes(minutes)) return flush();
    setMinutes(saved);
    setError(`Choose 1 to ${MAX_MINUTES} minutes.`);
  };
  if (old) return <p className="quiet board-points-old">{label}: this machine&rsquo;s avend is older and does not do this; update it to choose.</p>;
  return (
    <div>
      <label className="setting setting-check skip-row">
        <input type="checkbox" checked={on ?? false} disabled={on === null} onChange={(e) => void change(e.target.checked)} />
        <span>{boardPointsLabel(label)}</span>
      </label>
      <div className="setting board-after">
        <label htmlFor={`board-after-${id}`}>After</label>
        <span className="board-after-unit">
          <input
            id={`board-after-${id}`}
            aria-label={boardAfterLabel(label)}
            className="input narrow"
            type="number"
            min={1}
            max={MAX_MINUTES}
            step={1}
            disabled={!on}
            value={minutes}
            onChange={(e) => type(e.target.value)}
            onBlur={leave}
            onKeyDown={(e) => e.key === "Enter" && leave()}
          />
          minutes
        </span>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
