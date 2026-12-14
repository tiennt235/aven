// The keys a phone's on-screen keyboard lacks (Esc, Tab, Ctrl, arrows), as the bytes a terminal
// keyboard sends. Used by the key bar above the keyboard (TerminalKeyBar.tsx).

export type BarKey = "esc" | "tab" | "up" | "down" | "left" | "right" | "ctrl-c" | "enter" | "/" | "~";

const ARROW: Record<"up" | "down" | "right" | "left", string> = { up: "A", down: "B", right: "C", left: "D" };

/**
 * The bytes for a key bar key. Arrows follow the program's cursor key mode (DECCKM: ESC O A when it
 * asked for application keys, as vim and less do, else ESC [ A); with Ctrl held they are ESC [ 1 ; 5 A,
 * xterm's Ctrl+arrow (word moves in shells and editors).
 */
export function keyBytes(key: BarKey, o: { appCursor: boolean; ctrl: boolean }): string {
  switch (key) {
    case "esc":
      return "\x1b";
    case "tab":
      return "\t";
    case "enter":
      return "\r";
    case "ctrl-c":
      return "\x03";
    case "/":
    case "~":
      return o.ctrl ? ctrlChar(key) ?? key : key;
    default: {
      const c = ARROW[key];
      if (o.ctrl) return `\x1b[1;5${c}`;
      return o.appCursor ? `\x1bO${c}` : `\x1b[${c}`;
    }
  }
}

/**
 * Ctrl plus one typed character, as a terminal sends it: letters to 0x01–0x1a, @ [ \ ] ^ _ and space
 * to their control codes, ? to DEL. Null when Ctrl does not change the character (digits, most
 * punctuation, more than one character), which is then sent as typed.
 */
export function ctrlChar(ch: string): string | null {
  if (ch.length !== 1) return null;
  const c = ch.charCodeAt(0);
  if ((c >= 0x61 && c <= 0x7a) || (c >= 0x40 && c <= 0x5f)) return String.fromCharCode(c & 0x1f);
  if (ch === " " || ch === "2") return "\x00";
  if (ch === "?" || ch === "8") return "\x7f";
  if (ch === "/") return "\x1f";
  if (ch === "~" || ch === "6") return "\x1e";
  return null;
}
