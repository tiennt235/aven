import { GitBranch, GitCommitVertical } from "lucide-react";
import { Icon, ICON } from "./icons.js";
import { StatusMark } from "./primitives/StatusBadge.js";
import type { WorktreeLead } from "./worktreeActivity.js";

/** A worktree's lead mark (DESIGN.md Navigation): its most urgent agent state, else the branch or main-checkout glyph. */
export function WorktreeLeadMark({ lead, isMain }: { lead: WorktreeLead | null; isMain: boolean }) {
  if (!lead) {
    return (
      <span className="branch-glyph" aria-hidden>
        <Icon icon={isMain ? GitCommitVertical : GitBranch} size={ICON.sm} />
      </span>
    );
  }
  return (
    <span className="branch-glyph wt-lead" title={lead.label}>
      {lead.state === "working" ? (
        <span className="wt-spinner" role="img" aria-label={lead.label} />
      ) : (
        <StatusMark status={lead.status} small label={lead.label} title={lead.label} />
      )}
    </span>
  );
}
