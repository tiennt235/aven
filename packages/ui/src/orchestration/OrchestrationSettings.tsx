import { useEffect, useState } from "react";
import { AgentSkillTarget, type AgentSkills, type AvenClient, type OrchestrationSettings } from "@aven/protocol";
import { describeError, isUnimplemented } from "../errors.js";
import { KindIcon } from "../kinds/kindIcons.js";
import "./orchestration.css";

type Machine = { id: string; label: string; client: AvenClient | null };

const GB = 1024 ** 3;

/** The switch's label (docs/agent-cli.md). */
export const ALLOW_AGENTS_LABEL = "Let agents start worktrees and agents";

/**
 * Settings › Agents, for agents that drive Aven through the `aven` command: per machine, whether they may
 * change anything, the free memory a new worker needs and an optional cap; and the Aven skill for Claude Code
 * and Codex, written only when the user clicks.
 */
export function AgentOrchestrationSettings({ machines }: { machines: Machine[] }) {
  const live = machines.filter((m) => m.client);
  if (live.length === 0) return null;
  const multi = live.length > 1;
  return (
    <div className="orch-settings">
      <h3>Agents that start agents</h3>
      <p className="quiet">
        Agents in Aven terminals can run <code>aven</code> to create worktrees, start worker agents and message them. Every action is
        logged, and you can stop any worker from the worktree row that started it.
      </p>
      {live.map((m) => (
        <MachineLimits key={m.id || "host"} machine={m} multi={multi} />
      ))}
      <p className="quiet orch-hint">
        A new worker is refused while its machine has less free memory than this; 0 turns the check off. Leave the cap empty for none. Workers
        nest at most 2 deep.
      </p>
      <h3>Aven skill</h3>
      <p className="quiet">
        Teaches the agent CLIs the <code>aven</code> command. Aven installs it only when you click, writes only the files named below, and
        updates them with the app.
      </p>
      {live.map((m) => (
        <SkillButtons key={m.id || "host"} machine={m} multi={multi} />
      ))}
    </div>
  );
}

function MachineLimits({ machine, multi }: { machine: Machine; multi: boolean }) {
  const client = machine.client!;
  const [st, setSt] = useState<OrchestrationSettings | null>(null);
  const [old, setOld] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    client.getOrchestrationSettings().then(
      (s) => live && setSt(s),
      (e) => live && (isUnimplemented(e) ? setOld(true) : setError(describeError(e))),
    );
    return () => {
      live = false;
    };
  }, [client]);
  if (old) return <p className="quiet">{machine.label}: this machine's avend is older and has no agent commands; update it to use them.</p>;
  const save = async (patch: Parameters<AvenClient["setOrchestrationSettings"]>[0]) => {
    setError(null);
    try {
      setSt(await client.setOrchestrationSettings(patch));
    } catch (e) {
      setError(describeError(e));
    }
  };
  const id = `orch-${machine.id || "host"}`;
  const gb = st ? Number(st.minFreeMemoryBytes) / GB : null;
  return (
    <div className="orch-machine" role="group" aria-label={multi ? machine.label : undefined}>
      {multi ? <h4>{machine.label}</h4> : null}
      <label className="setting setting-check">
        <input type="checkbox" checked={st?.allowAgentActions ?? false} disabled={!st} onChange={(e) => void save({ allowAgentActions: e.target.checked })} />
        <span>
          {ALLOW_AGENTS_LABEL}
          {st?.remote && !st.allowAgentActions ? <span className="muted"> · off on remote machines until you turn it on</span> : null}
        </span>
      </label>
      <div className="setting">
        <label htmlFor={`${id}-mem`}>Free memory needed</label>
        <span className="orch-unit">
          <input
            id={`${id}-mem`}
            className="input narrow"
            type="number"
            min={0}
            max={256}
            step={0.5}
            disabled={!st}
            value={gb ?? ""}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (e.target.value !== "" && v >= 0 && v <= 256) void save({ minFreeMemoryBytes: BigInt(Math.round(v * GB)) });
            }}
          />
          GB
        </span>
      </div>
      <div className="setting">
        <label htmlFor={`${id}-cap`}>Most workers per agent</label>
        <span className="orch-unit">
          <input
            id={`${id}-cap`}
            className="input narrow"
            type="number"
            min={0}
            max={64}
            step={1}
            placeholder="No cap"
            disabled={!st}
            value={st && st.maxWorkers > 0 ? st.maxWorkers : ""}
            onChange={(e) => {
              const v = e.target.value === "" ? 0 : Math.trunc(Number(e.target.value));
              if (v >= 0 && v <= 64) void save({ maxWorkers: v });
            }}
          />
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

const TARGETS: { target: AgentSkillTarget; kind: string; name: string }[] = [
  { target: AgentSkillTarget.CLAUDE_CODE, kind: "claude-code", name: "Claude Code" },
  { target: AgentSkillTarget.CODEX, kind: "codex", name: "Codex" },
];

function SkillButtons({ machine, multi }: { machine: Machine; multi: boolean }) {
  const client = machine.client!;
  const [skills, setSkills] = useState<AgentSkills | null>(null);
  const [busy, setBusy] = useState<AgentSkillTarget | null>(null);
  const [old, setOld] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    client.getAgentSkills().then(
      (s) => live && setSkills(s),
      (e) => live && (isUnimplemented(e) ? setOld(true) : setError(describeError(e))),
    );
    return () => {
      live = false;
    };
  }, [client]);
  if (old) return null;
  const run = async (target: AgentSkillTarget, remove: boolean) => {
    setError(null);
    setBusy(target);
    try {
      setSkills(await client.installAgentSkill(target, remove));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="orch-machine" role="group" aria-label={multi ? `Aven skill on ${machine.label}` : undefined}>
      {multi ? <h4>{machine.label}</h4> : null}
      <ul className="orch-skills">
        {TARGETS.map(({ target, kind, name }) => {
          const s = skills?.targets.find((t) => t.target === target);
          const installed = s?.installed ?? false;
          return (
            <li key={target}>
              <button type="button" className="btn" disabled={!s || busy !== null || Boolean(s.conflict && !installed)} onClick={() => void run(target, installed)}>
                <KindIcon kind={kind} size={14} />
                {installed ? `Remove the Aven skill from ${name}` : `${s?.outdated ? "Update" : "Install"} the Aven skill for ${name}`}
              </button>
              <span className="orch-skill-state">
                {installed ? <span className="muted">Installed in </span> : s?.outdated ? <span className="muted">Another version is installed; writes </span> : null}
                <span className="mono" title={s?.paths.join("\n")}>
                  {s ? pathsLabel(s.paths) : ""}
                </span>
                {s?.conflict ? <span className="form-error"> {s.conflict}</span> : null}
              </span>
            </li>
          );
        })}
      </ul>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The files as one short label: "~" for the home folder, and several files as one pattern with a "*" where they differ. */
export function pathsLabel(paths: string[]): string {
  const home = (p: string) => p.replace(/^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/)/, "~");
  const ps = paths.map(home);
  if (ps.length < 2) return ps[0] ?? "";
  let pre = ps[0]!;
  for (const p of ps) while (!p.startsWith(pre)) pre = pre.slice(0, -1);
  let suf = ps[0]!.slice(pre.length);
  for (const p of ps) while (!p.endsWith(suf)) suf = suf.slice(1);
  return `${pre}*${suf}`;
}
