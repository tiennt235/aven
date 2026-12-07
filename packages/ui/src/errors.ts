import { AvenError, ErrorCode } from "@aven/protocol";

/** Short text for an error shown inline in the UI. */
export function describeError(e: unknown): string {
  if (e instanceof AvenError) {
    if (e.code === ErrorCode.UNIMPLEMENTED) return "Not available yet: the daemon does not implement this.";
    if (e.code === "closed") return "Not connected to the daemon.";
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

export function isUnimplemented(e: unknown): boolean {
  return e instanceof AvenError && e.code === ErrorCode.UNIMPLEMENTED;
}

export function isClosed(e: unknown): boolean {
  return e instanceof AvenError && e.code === "closed";
}
