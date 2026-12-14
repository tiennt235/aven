import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import type { Agent, AgentProfile, AvenClient } from "@aven/protocol";
import { MenuItem, MenuLabel, MenuPanel, MenuSeparator } from "../primitives/Menu.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { ProjectIcon } from "../projectIcon/ProjectIcon.js";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { HOST, type MachineEntry } from "../fleet.js";
import { runningBotOf } from "./bots.js";

const LAST_MACHINE = "aven.botMachine";
const MENU_W = 360;

function lastMachine(): string | null {
  try {
    return localStorage.getItem(LAST_MACHINE);
  } catch {
    return null;
  }
}

function rememberMachine(id: string) {
  try {
    localStorage.setItem(LAST_MACHINE, id);
  } catch {
    // Private window: the default (this computer) next time.
  }
}

/** The machine New starts on: the last one used while it is connected, else this computer. */
export function defaultBotMachine(connected: readonly string[]): string {
  const last = lastMachine();
  return last !== null && connected.includes(last) ? last : HOST;
}

/** What New does with a template: start it, or open the bot already running from it. */
export type BotPick = { kind: "started"; machine: string; agent: Agent } | { kind: "open"; machine: string; agent: Agent };

/**
 * Agents' "+ New": a menu in a portal (above every panel; it scrolls when long) listing every template of the
 * picked machine. A template that already runs there is marked with its bot's state and opens that bot; the
 * daemon runs one bot per template. The machine is the last one used (this computer at first), radio items at
 * the top when more than one machine is connected.
 */
export function NewBotMenu({
  entries,
  machineLabel,
  onPicked,
  onEditTemplates,
}: {
  entries: readonly MachineEntry[];
  machineLabel: (id: string) => string;
  onPicked: (p: BotPick) => void;
  /** The Agents page's Settings tab. */
  onEditTemplates: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const connected = entries.filter((e) => e.state.client).map((e) => e.id);
  const open = () => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    // Right-aligned to the button, kept inside the window (the menu is at most 360px wide, 8px from each edge).
    const width = Math.min(MENU_W, window.innerWidth - 16);
    setAt({ left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)), top: r.bottom + 4 });
  };
  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn primary bots-new"
        aria-haspopup="menu"
        aria-expanded={Boolean(at)}
        disabled={connected.length === 0}
        title={connected.length === 0 ? "No machine is connected" : undefined}
        onClick={() => (at ? setAt(null) : open())}
      >
        <Icon icon={Plus} size={ICON.sm} />
        New
      </button>
      {at
        ? createPortal(
            <NewBotPanel
              entries={entries}
              connected={connected}
              machineLabel={machineLabel}
              style={{ position: "fixed", left: at.left, top: at.top }}
              onClose={() => setAt(null)}
              onPicked={(p) => {
                setAt(null);
                onPicked(p);
              }}
              onEditTemplates={() => {
                setAt(null);
                onEditTemplates();
              }}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function NewBotPanel({
  entries,
  connected,
  machineLabel,
  style,
  onClose,
  onPicked,
  onEditTemplates,
}: {
  entries: readonly MachineEntry[];
  connected: string[];
  machineLabel: (id: string) => string;
  style: React.CSSProperties;
  onClose: () => void;
  onPicked: (p: BotPick) => void;
  onEditTemplates: () => void;
}) {
  const [machine, setMachine] = useState(() => defaultBotMachine(connected));
  const entry = entries.find((e) => e.id === machine);
  const client: AvenClient | null = entry?.state.client ?? null;
  const [templates, setTemplates] = useState<AgentProfile[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!client) return;
    let live = true;
    setTemplates(null);
    setLoadError("");
    client.listAgentProfiles().then(
      (l) => live && setTemplates([...l.profiles].sort((a, b) => a.name.localeCompare(b.name))),
      (e: unknown) => live && setLoadError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [client]);

  const pick = async (t: AgentProfile) => {
    if (!client || !entry || starting) return;
    const running = runningBotOf(entry.state, t.name);
    if (running) return onPicked({ kind: "open", machine, agent: running });
    setStarting(t.name);
    setError("");
    rememberMachine(machine);
    try {
      const a = await client.startAgent({ instant: true, cwd: "", profile: t.name, kind: t.kind, prompt: "", cols: 120, rows: 32 });
      onPicked({ kind: "started", machine, agent: a });
    } catch (e) {
      setStarting(null);
      setError(`Could not start ${t.name}: ${describeError(e)}`);
    }
  };

  const label = machineLabel(machine);
  return (
    <MenuPanel label="New agent" className="bots-new-menu" style={style} onClose={onClose} ignoreOutside=".bots-new">
      {connected.length > 1 ? (
        <>
          <MenuLabel>Machine</MenuLabel>
          {connected.map((id) => (
            <MenuItem key={id || "host"} role="menuitemradio" aria-checked={id === machine} onClick={() => setMachine(id)}>
              <span className={`bots-radio${id === machine ? " on" : ""}`} aria-hidden />
              <span className="grow ellipsis">{id === HOST ? `${machineLabel(id)} (this computer)` : machineLabel(id)}</span>
            </MenuItem>
          ))}
          <MenuSeparator />
        </>
      ) : null}
      <MenuLabel>Templates on {label}</MenuLabel>
      {loadError ? (
        <p className="menu-note form-error" role="alert">
          Templates did not load: {loadError}
        </p>
      ) : templates === null ? (
        <p className="menu-note quiet">Loading templates…</p>
      ) : templates.length === 0 ? (
        <p className="menu-note quiet">No templates on {label} yet.</p>
      ) : (
        templates.map((t) => {
          const running = entry ? runningBotOf(entry.state, t.name) : undefined;
          const blocked = !running && t.newWorktree;
          return (
            <MenuItem
              key={t.name}
              className="bots-template"
              disabled={blocked || (starting !== null && starting !== t.name)}
              aria-busy={starting === t.name}
              title={blocked ? `${t.name} makes its own worktree, so it cannot run machine-wide; start it from a worktree` : running ? `Open ${t.name}, already running on ${label}` : `Start ${t.name} on ${label}`}
              onClick={() => void pick(t)}
            >
              <ProjectIcon name={t.name} size={20} />
              <span className="bots-template-text">
                <span className="bots-template-name">{t.name}</span>
                {t.description ? <span className="bots-template-desc">{t.description}</span> : null}
              </span>
              {starting === t.name ? (
                <span className="bots-template-state">Starting…</span>
              ) : running ? (
                <span className="bots-template-state running">
                  <StatusMark status={running.status} small decorative />
                  Running · Open
                </span>
              ) : blocked ? (
                <span className="bots-template-state">Worktree only</span>
              ) : null}
            </MenuItem>
          );
        })
      )}
      {error ? (
        <p className="menu-note form-error" role="alert">
          {error}
        </p>
      ) : null}
      <MenuSeparator />
      <MenuItem onClick={onEditTemplates}>
        <span className="grow">Edit templates…</span>
      </MenuItem>
    </MenuPanel>
  );
}
