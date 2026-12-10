import { ago } from "../statusbar/format.js";

/** "3 min ago", with the local date and time as the tooltip. */
export function RelativeTime({ ms }: { ms: number }) {
  const d = new Date(ms);
  return (
    <time dateTime={d.toISOString()} title={d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}>
      {ago(ms, Date.now())}
    </time>
  );
}
