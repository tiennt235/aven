import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { AgentPermission, AgentProfileSchema, type AgentProfile, type AssistantAction } from "@aven/protocol";
import { PERMISSION_MODES } from "../profiles/PermissionPicker.js";
import { permissionChoice } from "../profiles/draft.js";

/** Aven's save_agent_profile card (daemon/internal/assistant/profiles.go). */
export const isProfileAction = (a: AssistantAction) => a.tool === "save_agent_profile";

export interface ProfileProposal {
  /** The profile Save sends; null when the stored parameters do not read. */
  profile: AgentProfile | null;
  /** A saved profile of that name exists and Save replaces it; else Save creates only. */
  replace: boolean;
  /** The built-in template it started from. */
  template: string;
  /** What Save changes in the saved profile, one line per field. */
  changes: string[];
}

export function profileProposal(a: AssistantAction): ProfileProposal {
  let p: Record<string, unknown> = {};
  try {
    p = (JSON.parse(a.paramsJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    // Unreadable: no profile, Save is refused.
  }
  let profile: AgentProfile | null = null;
  try {
    if (p.profile && typeof p.profile === "object") profile = fromJson(AgentProfileSchema, p.profile as JsonValue, { ignoreUnknownFields: true });
  } catch {
    profile = null;
  }
  return {
    profile,
    replace: p.replace === true,
    template: typeof p.template === "string" ? p.template : "",
    changes: Array.isArray(p.changes) ? p.changes.filter((c): c is string => typeof c === "string") : [],
  };
}

/** The first lines of a profile's instructions, for the card. */
export function firstLines(text: string, n = 3): { text: string; more: boolean } {
  const lines = text.trim().split("\n");
  return { text: lines.slice(0, n).join("\n"), more: lines.length > n };
}

/**
 * The card's Permission line: the mode's title as the Agents page names it, else
 * the file's older CLI mode, else the machine setting it follows.
 */
export function permissionText(p: Pick<AgentProfile, "permission" | "permissionMode">): { text: string; set: boolean; dim: boolean } {
  if (p.permission !== AgentPermission.UNSPECIFIED) {
    const c = permissionChoice(p.permission);
    return { text: PERMISSION_MODES.find((m) => m.id === c)?.title ?? c, set: true, dim: false };
  }
  if (p.permissionMode) return { text: `CLI mode: ${p.permissionMode}`, set: false, dim: false };
  return { text: "Machine setting", set: false, dim: true };
}
