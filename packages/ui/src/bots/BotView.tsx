import { useState } from "react";
import { ArrowLeft, MessageSquare, Square, SquareTerminal } from "lucide-react";
import { AgentStatus, type Agent } from "@aven/protocol";
import { RestartActions, agentEnded } from "../agents/Restart.js";
import { TerminalPane } from "../TerminalPane.js";
import { agentStatusText } from "../model.js";
import { IconButton } from "../primitives/IconButton.js";
import { EmptyState, LoadingState } from "../primitives/States.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { ProjectIcon } from "../projectIcon/ProjectIcon.js";
import { Icon, ICON } from "../icons.js";
import { describeError } from "../errors.js";
import { HOST } from "../fleet.js";
import type { Store, StoreState } from "../store.js";
import { ChatView } from "../chat/ChatView.js";
import { chatSupported } from "../chat/model.js";
import { botName } from "./bots.js";
import "./bots.css";

/** How a bot shows its session, per bot for this window's life: the chat by default. */
const shownAs = new Map<string, "chat" | "terminal">();

/**
 * One bot in the main area: a head with its name, machine, state, the Chat/Terminal switch and Stop (Restart
 * or Resume once it ended), over its chat or the raw terminal of the same session.
 */
export function BotView({
  machine,
  machineLabel,
  store,
  state,
  agentId,
  onBack,
  onRestart,
}: {
  machine: string;
  machineLabel: string;
  store: Store | null;
  state: StoreState | null;
  agentId: string;
  /** Back to Agents. */
  onBack: () => void;
  onRestart: (agentId: string, resume: boolean) => Promise<boolean>;
}) {
  const agent = state?.agents.get(agentId);
  const session = agent?.sessionId ? state?.sessions.get(agent.sessionId) : undefined;
  const chatOk = agent ? chatSupported(agent.kind) : false;
  const [view, setView] = useState(() => shownAs.get(agentId) ?? "chat");
  const show = (v: "chat" | "terminal") => {
    shownAs.set(agentId, v);
    setView(v);
  };
  const chat = chatOk && view === "chat";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (!state || !store) return <LoadingState label={`Connecting to ${machineLabel}…`} />;
  if (!agent) {
    return state.listed.has("agents") ? (
      <div className="page">
        <EmptyState title="This agent is gone">It is no longer on {machineLabel}.</EmptyState>
        <button type="button" className="btn" onClick={onBack}>
          All agents
        </button>
      </div>
    ) : (
      <LoadingState />
    );
  }
  const name = botName(agent) || "Agent";
  const ended = agentEnded(agent);
  const stop = async () => {
    setBusy(true);
    setError("");
    try {
      await store.stopAgent(agent.id);
    } catch (e) {
      setError(`Could not stop ${name}: ${describeError(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const restart = async (resume: boolean) => {
    setBusy(true);
    await onRestart(agent.id, resume);
    setBusy(false);
  };

  return (
    <div className="bot-view">
      <header className="bot-head">
        <IconButton icon={ArrowLeft} label="All agents" className="bot-back" onClick={onBack} />
        <ProjectIcon name={name} size={24} />
        <div className="bot-head-text">
          <h1>
            {name}
            {machine !== HOST ? <span className="bot-machine">{machineLabel}</span> : null}
          </h1>
          <p className={agent.status === AgentStatus.NEEDS_INPUT ? "attention-text" : undefined}>
            <StatusMark status={agent.status} small decorative />
            {agentStatusText(agent)}
            {agent.statusDetail && agent.status !== AgentStatus.WORKING && !(chat && agent.status === AgentStatus.NEEDS_INPUT) ? <span className="bot-head-detail"> · {agent.statusDetail}</span> : null}
          </p>
        </div>
        <div className="bot-head-actions">
          {chatOk ? (
            <span className="segmented bot-switch" role="radiogroup" aria-label="Show as">
              <label className={chat ? "on" : ""}>
                <input type="radio" name={`bot-view-${agent.id}`} checked={chat} onChange={() => show("chat")} />
                <Icon icon={MessageSquare} size={ICON.sm} />
                Chat
              </label>
              <label className={chat ? "" : "on"}>
                <input type="radio" name={`bot-view-${agent.id}`} checked={!chat} onChange={() => show("terminal")} />
                <Icon icon={SquareTerminal} size={ICON.sm} />
                Terminal
              </label>
            </span>
          ) : null}
          {ended ? (
            <RestartActions agent={agent} name={name} busy={busy} onRestart={(resume) => void restart(resume)} />
          ) : (
            <button type="button" className="btn small-btn bot-stop" disabled={busy} onClick={() => void stop()}>
              <Icon icon={Square} size={ICON.sm} />
              Stop
            </button>
          )}
        </div>
      </header>
      {error ? (
        <p className="form-error bot-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="bot-body">
        {session || (chat && ended) ? (
          <>
            {session ? <TerminalPane key={session.id} client={state.client} session={session} visible={!chat} onClose={onBack} /> : null}
            {chatOk ? <ChatView client={state.client} agent={agent} visible={chat} focusOnShow agentLabel={name} /> : null}
          </>
        ) : ended ? (
          <EmptyState title={`${name} has stopped`}>Restart it, or resume its conversation, from the buttons above.</EmptyState>
        ) : (
          <LoadingState label={`Starting ${name}…`} />
        )}
      </div>
    </div>
  );
}

export type { Agent };
