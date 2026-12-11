import { useId, useState, type ReactNode } from "react";
import type { AgentKind } from "@aven/protocol";
import { ChevronRight, ClipboardPaste, X } from "lucide-react";
import { KindIcon } from "../kinds/kindIcons.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { CLAUDE_PERMISSION_MODES, KINDS, emptyMcp, mcpFromJson, type McpDraft, type ProfileDraft } from "./draft.js";
import { Section } from "./Section.js";

type Set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) => void;

export function Field({
  label,
  hint,
  error,
  errorId,
  children,
}: {
  label: string;
  hint?: ReactNode;
  /** Shown under the input; the input points at it with aria-describedby={errorId}. */
  error?: string | undefined;
  errorId?: string;
  children: ReactNode;
}) {
  return (
    <label className="profile-field">
      <span className="profile-label">{label}</span>
      {children}
      {hint ? <span className="profile-hint">{hint}</span> : null}
      {error ? (
        <span id={errorId} className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}

export function IdentitySection({ draft, set, saved, taken }: { draft: ProfileDraft; set: Set; saved: boolean; taken: string }) {
  return (
    <Section id="identity" title="Identity" hint="The name is the file name and the label of every terminal this agent runs in.">
      <div className="profile-pair">
        <Field
          label="Name"
          hint={saved ? "Fixed once saved." : "Lower-case letters, digits and dashes."}
          error={taken ? `An agent named ${taken} already exists` : undefined}
          errorId="profile-name-taken"
        >
          <input
            className="input mono"
            value={draft.name}
            aria-invalid={taken ? true : undefined}
            aria-describedby={taken ? "profile-name-taken" : undefined}
            readOnly={saved}
            placeholder="pr-reviewer"
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field label="Description" hint="Shown under the name in the list.">
          <input className="input" value={draft.description} placeholder="Reviews pull requests without editing" onChange={(e) => set("description", e.target.value)} />
        </Field>
      </div>
    </Section>
  );
}

/** The agent CLIs as radio rows with their install state on this machine, then the model. */
export function ProviderSection({ draft, set, kinds, machineLabel }: { draft: ProfileDraft; set: Set; kinds: AgentKind[] | null | undefined; machineLabel: string }) {
  const name = useId();
  const rows = KINDS.map((k) => ({ ...k, kind: kinds?.find((x) => x.id === k.id) }));
  const chosen = rows.find((r) => r.id === draft.kind);
  const missing = chosen?.kind && chosen.kind.command && !chosen.kind.installed;
  return (
    <Section id="provider" title="Provider" hint={`The CLI that runs this agent on ${machineLabel}. Aven runs the CLI you are logged in to; it holds no API keys.`}>
      <div className="provider-options" role="radiogroup" aria-label="Provider">
        {rows.map((r) => (
          <label key={r.id} className={`provider-option${draft.kind === r.id ? " checked" : ""}`}>
            <input type="radio" name={name} value={r.id} checked={draft.kind === r.id} onChange={() => set("kind", r.id)} />
            <KindIcon kind={r.id} size={ICON.md} />
            <span className="provider-option-name">{r.label}</span>
            {r.kind?.command ? <code className="provider-option-cmd">{r.kind.command}</code> : null}
            <span className="provider-option-state">
              {!r.kind ? null : !r.kind.command ? (
                <span className="muted">runs extra arguments</span>
              ) : r.kind.installed ? (
                <>
                  <span className="tag ok">installed</span>
                  <span className="mono ellipsis">{r.kind.version || "version unknown"}</span>
                </>
              ) : (
                <span className="tag">not installed</span>
              )}
            </span>
          </label>
        ))}
      </div>
      {missing ? (
        <p className="warn-text small" role="status">
          {chosen.label} is not installed on {machineLabel} (“{chosen.kind!.command}” not found on PATH). Install it there to start this agent; Aven does not install CLIs.
        </p>
      ) : null}
      {draft.kind === "shell" ? (
        <p className="profile-hint">A shell command runs Advanced › Extra arguments as its command line; soul, skills, memory and permission do not apply.</p>
      ) : (
        <Field label="Model" hint="Passed to the CLI's model flag; empty keeps the CLI's default.">
          <input className="input mono" value={draft.model} placeholder={draft.kind === "claude-code" ? "opus" : "default"} onChange={(e) => set("model", e.target.value)} />
        </Field>
      )}
    </Section>
  );
}

export function SoulSection({ draft, set }: { draft: ProfileDraft; set: Set }) {
  return (
    <Section id="soul" title="Soul" hint="Who the agent is: persona, tone, values. Markdown. It opens the system prompt, before the instructions.">
      <textarea
        className="input agent-prose"
        aria-label="Soul"
        rows={5}
        value={draft.soul}
        placeholder={"You are a careful senior engineer.\nYou prefer small, reviewable changes and say plainly when you are unsure."}
        onChange={(e) => set("soul", e.target.value)}
      />
    </Section>
  );
}

export function PromptSection({ draft, set }: { draft: ProfileDraft; set: Set }) {
  return (
    <Section id="prompt" title="Prompt" hint="What the agent does.">
      <Field label="Instructions" hint="Added to the CLI's system prompt after the soul. Codex and Gemini get it at the start of the first message.">
        <textarea className="input agent-prose" rows={6} value={draft.systemPrompt} onChange={(e) => set("systemPrompt", e.target.value)} />
      </Field>
      <Field label="Starting prompt" hint="Sent when the agent starts, before the prompt you give at Start.">
        <textarea className="input" rows={2} value={draft.initialPrompt} onChange={(e) => set("initialPrompt", e.target.value)} />
      </Field>
    </Section>
  );
}

/** MCP servers as rows with an on/off switch; each opens to edit; Add or paste JSON. */
export function McpSection({ draft, set }: { draft: ProfileDraft; set: Set }) {
  const servers = draft.mcp;
  const onChange = (s: McpDraft[]) => set("mcp", s);
  const [open, setOpen] = useState<number | null>(null);
  const [paste, setPaste] = useState<string | null>(null);
  const [pasteError, setPasteError] = useState("");
  const update = (i: number, patch: Partial<McpDraft>) => onChange(servers.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const addPasted = () => {
    const { servers: got, error } = mcpFromJson(paste ?? "");
    if (error) return setPasteError(error);
    // A pasted server replaces one of the same name.
    const names = new Set(got.map((g) => g.name));
    onChange([...servers.filter((s) => !names.has(s.name)), ...got]);
    setPaste(null);
    setPasteError("");
  };
  return (
    <Section
      id="mcp"
      title="MCP servers"
      hint={draft.kind === "gemini" ? "Gemini CLI reads MCP servers only from its own settings.json; these are kept but not passed." : "Added to the CLI's own MCP servers, which stay on. Turn one off to keep it here without passing it."}
    >
      {servers.length === 0 ? <p className="profile-hint">None.</p> : null}
      <ul className="mcp-list">
        {servers.map((s, i) => {
          const label = s.name || `Server ${i + 1}`;
          const summary = s.transport === "remote" ? s.url : [s.command, ...s.args.split("\n").filter(Boolean)].join(" ");
          return (
            <li key={i} className={`mcp-row${s.disabled ? " off" : ""}`}>
              <div className="mcp-row-head">
                <label className="switch" title={s.disabled ? "Off: not passed to the CLI" : "On"}>
                  <input type="checkbox" role="switch" checked={!s.disabled} aria-label={`${label} on`} onChange={(e) => update(i, { disabled: !e.target.checked })} />
                  <span aria-hidden="true" />
                </label>
                <button type="button" className="mcp-row-toggle" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
                  <span className="caret" aria-hidden="true"><Icon icon={ChevronRight} size={ICON.sm} /></span>
                  <span className="mono">{label}</span>
                  <span className="mcp-row-summary mono">{summary || (s.transport === "remote" ? "no URL" : "no command")}</span>
                </button>
                <IconButton icon={X} iconSize={ICON.sm} label={`Remove ${label}`} onClick={() => (onChange(servers.filter((_, j) => j !== i)), setOpen(null))} />
              </div>
              {open === i ? <McpFields server={s} onChange={(p) => update(i, p)} /> : null}
            </li>
          );
        })}
      </ul>
      {paste !== null ? (
        <div className="mcp-paste">
          <Field label="Paste JSON" hint={<>A Claude Code or Cursor config (<code>{"{\"mcpServers\": {…}}"}</code>) or the servers map itself.</>} error={pasteError || undefined} errorId="mcp-paste-error">
            <textarea className="input mono" rows={6} value={paste} autoFocus aria-describedby={pasteError ? "mcp-paste-error" : undefined} onChange={(e) => setPaste(e.target.value)} />
          </Field>
          <div className="row">
            <button type="button" className="btn small-btn" onClick={addPasted}>
              Add servers
            </button>
            <button type="button" className="btn ghost small-btn" onClick={() => (setPaste(null), setPasteError(""))}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="row">
          <button
            type="button"
            className="btn small-btn"
            onClick={() => {
              onChange([...servers, emptyMcp()]);
              setOpen(servers.length);
            }}
          >
            Add MCP server
          </button>
          <button type="button" className="btn ghost small-btn" onClick={() => setPaste("")}>
            <Icon icon={ClipboardPaste} size={ICON.sm} />
            Paste JSON
          </button>
        </div>
      )}
    </Section>
  );
}

function McpFields({ server: s, onChange }: { server: McpDraft; onChange: (p: Partial<McpDraft>) => void }) {
  return (
    <div className="mcp-fields" role="group" aria-label={`MCP server ${s.name || "new"}`}>
      <div className="profile-pair">
        <input className="input mono" aria-label="Server name" placeholder="name" value={s.name} onChange={(e) => onChange({ name: e.target.value })} />
        <select className="input" aria-label="Transport" value={s.transport} onChange={(e) => onChange({ transport: e.target.value as McpDraft["transport"] })}>
          <option value="stdio">Command (stdio)</option>
          <option value="remote">URL (HTTP)</option>
        </select>
      </div>
      {s.transport === "stdio" ? (
        <>
          <input className="input mono" aria-label="Command" placeholder="command" value={s.command} onChange={(e) => onChange({ command: e.target.value })} />
          <div className="profile-pair">
            <textarea className="input mono" aria-label="Arguments" placeholder="arguments, one per line" rows={2} value={s.args} onChange={(e) => onChange({ args: e.target.value })} />
            <textarea className="input mono" aria-label="Server environment" placeholder="KEY=VALUE" rows={2} value={s.env} onChange={(e) => onChange({ env: e.target.value })} />
          </div>
        </>
      ) : (
        <>
          <input className="input mono" aria-label="URL" placeholder="https://…/mcp" value={s.url} onChange={(e) => onChange({ url: e.target.value })} />
          <textarea className="input mono" aria-label="Headers" placeholder="Name=value, one per line" rows={2} value={s.headers} onChange={(e) => onChange({ headers: e.target.value })} />
        </>
      )}
    </div>
  );
}

/** Tools, environment, extra arguments, the CLI's own permission mode and new worktree; collapsed. */
export function AdvancedSection({ draft, set, children }: { draft: ProfileDraft; set: Set; children?: ReactNode }) {
  const used = draft.allowedTools || draft.disallowedTools || draft.env || draft.extraArgs || draft.permissionMode || draft.newWorktree;
  return (
    <Section id="advanced" title="Advanced">
      <details className="agent-advanced" open={Boolean(used) || undefined}>
        <summary>
          <span className="caret" aria-hidden="true"><Icon icon={ChevronRight} size={ICON.sm} /></span>
          Tools, environment, extra arguments, new worktree
        </summary>
        <div className="agent-advanced-body">
          <div className="profile-pair">
            <Field label="Allowed tools" hint="One per line, e.g. Bash(git *). Claude Code only.">
              <textarea className="input mono" rows={3} value={draft.allowedTools} onChange={(e) => set("allowedTools", e.target.value)} />
            </Field>
            <Field label="Disallowed tools" hint="One per line. Claude Code only.">
              <textarea className="input mono" rows={3} value={draft.disallowedTools} onChange={(e) => set("disallowedTools", e.target.value)} />
            </Field>
          </div>
          <div className="profile-pair">
            <Field label="Environment" hint="KEY=VALUE, one per line">
              <textarea className="input mono" rows={3} value={draft.env} onChange={(e) => set("env", e.target.value)} />
            </Field>
            <Field label="Extra arguments" hint="One per line, passed to the CLI as is">
              <textarea className="input mono" rows={3} value={draft.extraArgs} onChange={(e) => set("extraArgs", e.target.value)} />
            </Field>
          </div>
          <Field label="CLI permission mode" hint="Claude Code's --permission-mode (e.g. plan). Used only while Permission is on its default.">
            <input className="input mono" list="aven-permission-modes" value={draft.permissionMode} placeholder="none" onChange={(e) => set("permissionMode", e.target.value)} />
            <datalist id="aven-permission-modes">
              {CLAUDE_PERMISSION_MODES.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>
          <label className="check">
            <input type="checkbox" checked={draft.newWorktree} onChange={(e) => set("newWorktree", e.target.checked)} />
            Start in a new worktree, branched from the one picked at Start
          </label>
          {children}
        </div>
      </details>
    </Section>
  );
}
