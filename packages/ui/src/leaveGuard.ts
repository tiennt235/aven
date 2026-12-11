/**
 * One page at a time may hold navigation while it has unsaved edits: the Agents page
 * editor does. A guard gets the navigation as proceed and returns true when it holds
 * it (it shows its Discard bar and calls proceed on Discard), false to let it through.
 */
export type LeaveGuard = (proceed: () => void) => boolean;

let guard: LeaveGuard | null = null;

/** Installs g; the returned function removes it (if it is still the one installed). */
export function setLeaveGuard(g: LeaveGuard): () => void {
  guard = g;
  return () => {
    if (guard === g) guard = null;
  };
}

/** Runs proceed now, or once the page holding navigation lets it go. */
export function guardLeave(proceed: () => void): void {
  if (guard?.(proceed)) return;
  proceed();
}
