import { describeError } from "./errors.js";

/**
 * Why a copy failed, in words a person can act on. Chromium refuses clipboard writes from a window without
 * focus ("Document is not focused", a NotAllowedError) and from a page without the permission; both read as
 * "click the window and try again" instead of the raw DOMException.
 */
export function copyFailure(e: unknown): string {
  const name = e instanceof Error || (typeof DOMException !== "undefined" && e instanceof DOMException) ? (e as Error).name : "";
  const message = e instanceof Error ? e.message : String(e ?? "");
  if (name === "NotAllowedError" || /not focused|permission|denied/i.test(message)) return "click the window and try again";
  return describeError(e).replace(/\.+$/, "");
}
