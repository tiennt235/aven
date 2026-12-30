import { useId } from "react";
import type { AgentKind } from "@aven/protocol";
import { ShieldOff } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { permissionChoice, type PermissionChoice, type ProfileDraft } from "./draft.js";
import { Section } from "./Section.js";

type Mode = Exclude<PermissionChoice, "">;

/** The four modes, least to most trust, with what each lets the agent do. */
export const PERMISSION_MODES: { id: Mode; title: string; detail: string }[] = [
  { id: "ask", title: "Ask for approval", detail: "The CLI asks you before it runs a command or edits a file." },
  { id: "accept-edits", title: "Accept edits", detail: "Edits files in its worktree without asking; asks before commands." },
  { id: "auto", title: "Auto-approve with review", detail: "The CLI's own safety check approves or blocks each action instead of asking you." },
  { id: "full", title: "Full access", detail: "Never asks: runs commands and edits files on this machine on its own." },
];

/** What each kind supports when the daemon is too old to say (AgentKind.permissions). */
const FALLBACK: Record<string, Mode[]> = { "claude-code": ["ask", "accept-edits", "full"], codex: ["ask", "accept-edits", "full"], gemini: ["ask", "accept-edits", "full"] };

/** Why a mode is off for this kind. */
function unsupportedReason(kindId: string, mode: Mode): string {
  if (kindId === "claude-code" && mode === "auto") return "Needs a Claude Code with --permission-mode auto; update the CLI on this machine.";
  const name = kindId === "codex" ? "Codex" : kindId === "gemini" ? "Gemini CLI" : "This CLI";
  return `${name} has no such mode.`;
}

/** The mode an agent with no choice of its own gets on this machine: Settings › Agents' skip setting. */
export function machineDefault(kind: AgentKind | undefined, kindId: string, skipByDefault: boolean | null | undefined): Mode | null {
  if (skipByDefault === null || skipByDefault === undefined) return null;
  // Gemini has no skip flag: the machine setting never applies to it.
  const flag = kind ? kind.skipPermissionsFlag : kindId === "claude-code" || kindId === "codex" ? "x" : "";
  return skipByDefault && flag ? "full" : "ask";
}

/**
 * The Permission picker: four radio rows, each with one line on what it lets the agent do. The machine's
 * default carries a Default tag; picking it stores no choice, so the agent follows Settings › Agents.
 * Modes the CLI lacks are disabled with the reason.
 */
export function PermissionSection({
  draft,
  kind,
  skipByDefault,
  machineLabel,
  onChange,
}: {
  draft: ProfileDraft;
  kind: AgentKind | undefined;
  skipByDefault: boolean | null | undefined;
  machineLabel: string;
  onChange: (p: Partial<ProfileDraft>) => void;
}) {
  const name = useId();
  if (draft.kind === "shell") {
    return (
      <Section id="permission" title="Permission">
        <p className="profile-hint">A shell command has no permission prompts.</p>
      </Section>
    );
  }
  const supported: Mode[] = kind && kind.permissions.length > 0 ? kind.permissions.map(permissionChoice).filter((m): m is Mode => m !== "") : (FALLBACK[draft.kind] ?? []);
  const def = machineDefault(kind, draft.kind, skipByDefault);
  const legacy = draft.permission === "" && (draft.permissionMode.trim() !== "" || draft.skipPermissions !== "");
  const checked: Mode | null = draft.permission || (legacy ? null : def);
  const pick = (m: Mode) =>
    // Picking a mode replaces the file's older settings (permission_mode, skip_permissions).
    onChange({ permission: m === def ? "" : m, permissionMode: "", skipPermissions: "" });
  return (
    <Section id="permission" title="Permission" hint="How much the bot may do before it asks you.">
      <div className="permission-options" role="radiogroup" aria-label="Permission">
        {PERMISSION_MODES.map((m) => {
          const ok = supported.includes(m.id);
          // A mode the CLI lacks is hidden for Auto-approve (only some CLIs have it), disabled for the rest.
          if (!ok && m.id === "auto" && draft.kind !== "claude-code") return null;
          const id = `${name}-${m.id}`;
          return (
            <label key={m.id} className={`permission-option${checked === m.id ? " checked" : ""}${!ok ? " disabled" : ""}${m.id === "full" ? " full" : ""}`} htmlFor={id}>
              <input id={id} type="radio" name={name} checked={checked === m.id} disabled={!ok} onChange={() => pick(m.id)} aria-describedby={`${id}-d`} />
              <span className="permission-option-text">
                <span className="permission-option-title">
                  {m.title}
                  {m.id === "full" ? (
                    <span className="skip-row-mark" aria-hidden="true">
                      <Icon icon={ShieldOff} size={ICON.sm} />
                    </span>
                  ) : null}
                  {def === m.id ? (
                    <span className="tag" title={`Follows Settings › Agents on ${machineLabel}`}>
                      Default
                    </span>
                  ) : null}
                </span>
                <span className="permission-option-detail" id={`${id}-d`}>
                  {ok ? m.detail : unsupportedReason(draft.kind, m.id)}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {legacy ? (
        <p className="profile-hint" role="status">
          This template's file sets {draft.permissionMode.trim() ? <code>permission_mode: {draft.permissionMode.trim()}</code> : <code>skip_permissions: {draft.skipPermissions === "on" ? "true" : "false"}</code>}. Pick a mode
          to replace it.
        </p>
      ) : draft.permission === "" && def ? (
        <p className="profile-hint">Default follows Settings › Agents on {machineLabel}.</p>
      ) : null}
    </Section>
  );
}

