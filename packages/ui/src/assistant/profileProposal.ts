import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { AgentProfileSchema, type AgentProfile, type AssistantAction } from "@aven/protocol";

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
