import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { AgentStatus, type Agent } from "@aven/protocol";
import { MoreHorizontal } from "lucide-react";
import { HOST, type MachineEntry } from "./fleet.js";
import { agentStatusText } from "./model.js";
import { ContextMenu, MenuItem, menuPoint } from "./primitives/Menu.js";
import { IconButton } from "./primitives/IconButton.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import { ProjectIcon } from "./projectIcon/ProjectIcon.js";
import { ErrorState } from "./primitives/States.js";
import { activityAge, useActivityClock } from "./worktreeActivity.js";
import { runningBots, botName, type BotEntry } from "./bots/bots.js";
import { NewBotMenu, type BotPick } from "./bots/NewBotMenu.js";
import "./bots/bots.css";

/**
 * The Agents destination: the running bots (templates started machine-wide) of every connected machine, as
 * cards that say who each is and what it last said, waiting ones first; + New starts one from a template.
 * The templates themselves are edited in Settings › Agent templates.
 */
export function AgentsPage({
  entries,
  machineLabel,
  onOpen,
  onStop,
  onPicked,
  onEditTemplates,
}: {
  entries: readonly MachineEntry[];
  machineLabel: (machineId: string) => string;
  onOpen: (machine: string, agentId: string) => void;
  /** Stop a bot; resolves when the daemon took it, rejects with why not. */
  onStop: (machine: string, agentId: string) => Promise<void>;
  onPicked: (p: BotPick) => void;
  onEditTemplates: () => void;
}) {
  const bots = runningBots(entries);
  const machines = [...new Set(bots.map((b) => b.machine))];
  // Grouped by machine with a label once bots run on more than one; a remote's bots carry its name anyway.
  const grouped = machines.length > 1;
  const [stopError, setStopError] = useState("");
  const stop = (b: BotEntry) => {
    setStopError("");
    onStop(b.machine, b.agent.id).catch((e: unknown) => setStopError(`Could not stop ${botName(b.agent)}: ${e instanceof Error ? e.message : String(e)}`));
  };
  return (
    <div className="page bots-page">
      <div className="bots-head">
        <p className="muted small">
          Agents run machine-wide from a template, one per template on each machine.
        </p>
        <NewBotMenu entries={entries} machineLabel={machineLabel} onPicked={onPicked} onEditTemplates={onEditTemplates} />
      </div>
      {entries
        .filter((e) => e.state.errors.agents)
        .map((e) => (
          <ErrorState key={e.id || "host"} message={`${machineLabel(e.id)}: ${e.state.errors.agents}`} />
        ))}
      {stopError ? (
        <p className="form-error" role="alert">
          {stopError}
        </p>
      ) : null}
      {bots.length === 0 ? (
        <div className="bots-empty">
          <h2>No agents running</h2>
          <p>Start one from a template with New. It keeps running when you close the app, and opens as a chat.</p>
          <button type="button" className="btn ghost small-btn" onClick={onEditTemplates}>
            Edit templates
          </button>
        </div>
      ) : (
        machines.map((m) => (
          <section key={m || "host"} className="bots-group" aria-label={`Agents on ${machineLabel(m)}`}>
            {grouped ? <h2 className="bots-group-label">{machineLabel(m)}</h2> : null}
            <ul className="bots-grid">
              {bots
                .filter((b) => b.machine === m)
                .map((b) => (
                  <li key={b.agent.id}>
                    <BotCard bot={b} machineName={m === HOST || grouped ? "" : machineLabel(m)} onOpen={() => onOpen(b.machine, b.agent.id)} onStop={() => stop(b)} />
                  </li>
                ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

/** One bot: monogram, name, machine (remote, ungrouped), state; its last reply; age and a menu. The whole card opens it. */
function BotCard({ bot, machineName, onOpen, onStop }: { bot: BotEntry; machineName: string; onOpen: () => void; onStop: () => void }) {
  const a = bot.agent;
  const now = useActivityClock();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const waiting = a.status === AgentStatus.NEEDS_INPUT;
  const name = botName(a);
  const last = lastLine(a);
  const age = activityAge(a.updatedAtUnixMs, now);
  const openMenu = (e: ReactMouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu(menuPoint(e));
  };
  return (
    <article className={`bot-card${waiting ? " waiting" : ""}`} onContextMenu={openMenu}>
      <button type="button" className="bot-card-open" onClick={onOpen} aria-label={`Open ${name}${machineName ? ` on ${machineName}` : ""}: ${agentStatusText(a)}`}>
        <span className="bot-card-head">
          <ProjectIcon name={name} size={20} />
          <span className="bot-card-name">{name}</span>
          {machineName ? <span className="bot-machine">{machineName}</span> : null}
          <span className="bot-card-state">
            <StatusMark status={a.status} small decorative />
            {agentStatusText(a)}
          </span>
        </span>
        <span className={`bot-card-last${last ? "" : " empty"}`}>{last || (a.statusDetail ? a.statusDetail : "No reply yet.")}</span>
      </button>
      <span className="bot-card-foot">
        <span className="bot-card-age">{age ? `Active ${age === "now" ? "now" : `${age} ago`}` : ""}</span>
        <IconButton icon={MoreHorizontal} label={`More for ${name}`} className="bot-card-more" onClick={openMenu} />
      </span>
      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} label={name} onClose={() => setMenu(null)}>
          <MenuItem onClick={() => (setMenu(null), onOpen())}>Open</MenuItem>
          <MenuItem className="danger" onClick={() => (setMenu(null), onStop())}>
            Stop
          </MenuItem>
        </ContextMenu>
      ) : null}
    </article>
  );
}

/** The bot's last reply on one line of text (markdown marks dropped); "" before its first. */
export function lastLine(a: Pick<Agent, "lastMessage">): string {
  return a.lastMessage
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
