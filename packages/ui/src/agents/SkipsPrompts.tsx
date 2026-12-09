import { ShieldOff } from "lucide-react";
import type { Agent, AgentKind, AgentSettings } from "@aven/protocol";
import { ICON, Icon } from "../icons.js";
import { Tooltip } from "../primitives/Tooltip.js";

/** The marker's tooltip: what a skipping agent does. */
export const SKIPS_PROMPTS_TIP = "Skips permission prompts: runs commands and edits files without asking";

/**
 * Marks an agent started with its CLI's skip-permissions flag (Agent.skip_permissions):
 * a shield-off icon named "skips prompts", with a tooltip. Renders nothing otherwise.
 */
export function SkipsPromptsMark({ agent }: { agent: Pick<Agent, "skipPermissions"> | undefined }) {
  if (!agent?.skipPermissions) return null;
  return (
    <Tooltip label={SKIPS_PROMPTS_TIP} describe={false}>
      <span className="skips-prompts" role="img" aria-label="skips prompts">
        <Icon icon={ShieldOff} size={ICON.sm} />
      </span>
    </Tooltip>
  );
}

/** Whether an agent of this kind started now, with no profile or override, skips its prompts. */
export function startSkipsPrompts(kind: Pick<AgentKind, "skipPermissionsFlag"> | undefined, settings: AgentSettings | null): boolean {
  return Boolean(kind?.skipPermissionsFlag && settings?.skipPermissions);
}
