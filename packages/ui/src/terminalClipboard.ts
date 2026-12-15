/**
 * OSC 52: a program in the terminal puts text on the clipboard
 * (`ESC ] 52 ; <targets> ; <base64> BEL`). Claude Code's full-screen UI copies
 * its mouse selection this way, and so do vim, tmux and neovim over SSH, where
 * they cannot reach this computer's clipboard any other way.
 *
 * Writes only: a request to read the clipboard (`?`) is refused, so a program
 * can never see what the user copied elsewhere.
 */

/** Larger payloads are dropped (base64 characters, about 3 MiB of text). */
export const OSC52_MAX = 4 * 1024 * 1024;

/** The text an OSC 52 payload asks to copy, or null to ignore it (a read request, a clear, malformed or too large). */
export function osc52Text(data: string): string | null {
  const semi = data.indexOf(";");
  if (semi < 0) return null;
  const b64 = data.slice(semi + 1).trim();
  if (b64 === "" || b64 === "?" || b64.length > OSC52_MAX || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Puts text on the clipboard: the async API, else (no secure context, e.g. a phone over plain http) a selected textarea. */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Falls through to the textarea.
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  const prev = document.activeElement as HTMLElement | null;
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  prev?.focus?.();
  return ok;
}
