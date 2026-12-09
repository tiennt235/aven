/**
 * Text from outside sources (CI logs, check names, a remote) made safe to
 * type into a terminal: bracketed-paste markers (ESC[200~ and ESC[201~)
 * are removed until none is left, terminal escape sequences go, CRLF
 * becomes LF, and every other C0 or C1 control character but tab and
 * newline is dropped. Without an ESC nothing can end a paste early or
 * press a key the user did not see.
 */
export interface PasteSafe {
  text: string;
  /** What was taken out, for the user ("2 paste markers, 1 control character (BEL)"); "" if nothing. */
  removed: string;
}

const MARKER = /\x1b\[20[01]~/g;
// CSI (ESC [ params intermediates final) and OSC/DCS-style strings ended by BEL or ESC \.
const SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

const NAMES: Record<number, string> = { 0x00: "NUL", 0x07: "BEL", 0x08: "BS", 0x0d: "CR", 0x1b: "ESC", 0x7f: "DEL" };
const controlName = (c: string) => {
  const n = c.charCodeAt(0);
  return NAMES[n] ?? `U+${n.toString(16).toUpperCase().padStart(4, "0")}`;
};

export function pasteSafe(raw: string): PasteSafe {
  let text = raw;
  let markers = 0;
  for (;;) {
    const next = text.replace(MARKER, () => (markers++, ""));
    if (next === text) break;
    text = next;
  }
  let sequences = 0;
  text = text.replace(SEQUENCE, () => (sequences++, ""));
  text = text.replace(/\r\n/g, "\n");
  const controls: string[] = [];
  text = text.replace(CONTROL, (c) => (controls.push(controlName(c)), ""));

  const parts: string[] = [];
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  if (markers) parts.push(count(markers, "paste marker"));
  if (sequences) parts.push(count(sequences, "escape sequence"));
  if (controls.length) parts.push(`${count(controls.length, "control character")} (${[...new Set(controls)].join(", ")})`);
  return { text, removed: parts.join(", ") };
}

/**
 * A remote-sourced label (a PR title, a check name) as the UI shows it:
 * pasteSafe's text with line breaks and tabs as single spaces, so control
 * characters never render as boxes and a label stays on one line.
 */
export function displaySafe(raw: string): string {
  return pasteSafe(raw).text.replace(/[\n\t]+/g, " ").trim();
}
