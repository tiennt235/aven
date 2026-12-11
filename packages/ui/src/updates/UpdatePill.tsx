import { CircleAlert, CircleArrowUp } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { useTooltip } from "../primitives/Tooltip.js";
import type { UpdatesHost, UpdateView } from "./types.js";

/**
 * Sidebar bottom row, only while an update downloads or waits: "Update
 * ready · Restart" installs it; a .deb's "available" opens the release page;
 * "Update stalled" (no bytes for 60 s) retries the download.
 * Icon only in the collapsed rail, with the label as tooltip.
 */
export function UpdatePill({ host, view, collapsed }: { host: UpdatesHost; view: UpdateView | null; collapsed: boolean }) {
  const s = view?.status;
  const label =
    s?.state === "ready"
      ? `Update ready · Restart`
      : s?.state === "downloading"
        ? `Updating · ${s.percent}%`
        : s?.state === "stalled"
          ? "Update stalled"
          : s?.state === "available" && s.manual
          ? `Aven ${s.version} available`
          : null;
  const { anchorProps, tooltip } = useTooltip<HTMLButtonElement>(collapsed && label ? label : "", false);
  if (!s || !label) return null;
  const actionable = s.state === "ready" || s.state === "available" || s.state === "stalled";
  const title =
    s.state === "ready"
      ? `Restart to update to Aven ${s.version}`
      : s.state === "available"
        ? "Open the release page"
        : s.state === "stalled"
          ? `Retry the download of Aven ${s.version}`
          : undefined;
  return (
    <>
      <button
        type="button"
        {...anchorProps}
        className={`foot-btn update-pill ${s.state}`}
        aria-label={collapsed ? label : undefined}
        title={collapsed ? undefined : title}
        aria-disabled={actionable ? undefined : true}
        onClick={() => actionable && host.send({ op: s.state === "stalled" ? "check" : "install" })}
      >
        <Icon icon={s.state === "stalled" ? CircleAlert : CircleArrowUp} size={ICON.md} />
        <span className="nav-label">{label}</span>
      </button>
      {tooltip}
    </>
  );
}
