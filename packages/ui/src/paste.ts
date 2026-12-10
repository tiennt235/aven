/**
 * Text from outside sources (CI logs, check names, a remote) made safe to
 * type into a terminal: bracketed-paste markers (ESC[200~ and ESC[201~)
 * are removed until none is left, terminal escape sequences go, CRLF
 * becomes LF, and every other C0 or C1 control character but tab and
 * newline is dropped. Without an ESC nothing can end a paste early or
 * press a key the user did not see.
 *
 * Hidden Unicode goes too ("Trojan Source": text that reads differently
 * from what it is): bidi controls, and zero-width and invisible characters.
 * Two joiners stay where text needs them: U+200D between two emoji (👩‍💻,
 * 👨🏽‍👩‍👧, ❤️‍🔥), and U+200C between two letters of Arabic-script or Indic
 * text, where Persian, Urdu, Hindi and Bengali spelling uses it.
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

const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;
const INVISIBLE = /[\u200b\u2060-\u2064\ufeff\u180e]/g;
const SOFT_HYPHEN = /\u00ad/g;
// ZWJ stays after an emoji (or a skin tone or VS16 ending one) and before another.
const ZWJ = /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}️])‍|‍(?!\p{Extended_Pictographic})/gu;
// ZWNJ stays between letters (or their marks, which Script_Extensions takes in)
// of Arabic-script and Indic text.
const ZWNJ_TEXT = String.raw`\p{scx=Arab}\p{scx=Deva}\p{scx=Beng}\p{scx=Guru}\p{scx=Gujr}\p{scx=Orya}\p{scx=Taml}\p{scx=Telu}\p{scx=Knda}\p{scx=Mlym}\p{scx=Sinh}`;
const ZWNJ = new RegExp(String.raw`(?<![${ZWNJ_TEXT}])‌|‌(?![${ZWNJ_TEXT}])`, "gu");

const NAMES: Record<number, string> = { 0x00: "NUL", 0x07: "BEL", 0x08: "BS", 0x0d: "CR", 0x1b: "ESC", 0x7f: "DEL" };
const controlName = (c: string) => {
  const n = c.charCodeAt(0);
  return NAMES[n] ?? `U+${n.toString(16).toUpperCase().padStart(4, "0")}`;
};

/**
 * hidden: false keeps hidden Unicode, for text that must stay byte for byte,
 * such as a dropped file's path.
 */
export function pasteSafe(raw: string, { hidden = true }: { hidden?: boolean } = {}): PasteSafe {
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
  const kinds: string[] = [];
  if (hidden) {
    const drop = (re: RegExp, kind: string) => {
      text = text.replace(re, () => (kinds.push(kind), ""));
    };
    drop(BIDI, "bidi control");
    drop(INVISIBLE, "zero-width");
    drop(SOFT_HYPHEN, "soft hyphen");
    // Joiners last: a character dropped above no longer sits between them and their neighbours.
    drop(ZWJ, "zero-width");
    drop(ZWNJ, "zero-width");
  }

  const parts: string[] = [];
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  if (markers) parts.push(count(markers, "paste marker"));
  if (sequences) parts.push(count(sequences, "escape sequence"));
  if (controls.length) parts.push(`${count(controls.length, "control character")} (${[...new Set(controls)].join(", ")})`);
  if (kinds.length) parts.push(`${count(kinds.length, "hidden Unicode character")} (${[...new Set(kinds)].join(", ")})`);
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
