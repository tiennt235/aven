import type { AgentKind, AgentSettings } from "@aven/protocol";

/** The marker's tooltip: what a skipping agent does. */
export const SKIPS_PROMPTS_TIP = "Skips permission prompts: runs commands and edits files without asking";

/** Whether an agent of this kind started now, with no profile or override, skips its prompts. */
export function startSkipsPrompts(kind: Pick<AgentKind, "skipPermissionsFlag"> | undefined, settings: AgentSettings | null): boolean {
  return Boolean(kind?.skipPermissionsFlag && settings?.skipPermissions);
}
