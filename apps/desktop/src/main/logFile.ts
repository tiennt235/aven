import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { format } from "node:util";

/** main.log grows to this, then becomes main.old.log (the one before is dropped): at most 2 files. */
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_FILE = "main.log";
export const LOG_OLD_FILE = "main.old.log";

/**
 * Secrets that must never reach the file: bearer and basic credentials,
 * token/password/secret/key values (key=value, key: value, "key": "value"),
 * GitHub tokens, and URL query strings with a signature (GitHub's
 * release-asset redirects carry one).
 */
const SECRETS: [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[redacted]"],
  [/(["']?\b[\w-]*(?:token|password|passwd|secret|api[_-]?key|authorization|cookie)\b["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1[redacted]"],
  [/([?&](?:X-Amz-[\w-]+|sig|signature|sp|sv|se|skoid|sktid|skt|ske|sks|skv|jwt|rscd|rsct|token)=)[^&\s"']+/gi, "$1[redacted]"],
];

/** The line as written to the file, with secrets replaced. */
export function scrub(line: string): string {
  let s = line;
  for (const [re, to] of SECRETS) s = s.replace(re, to);
  return s;
}

/**
 * The main process's log on disk: <logs>/main.log, rotated to main.old.log
 * at LOG_MAX_BYTES (macOS: ~/Library/Logs/Aven). Writes are synchronous
 * appends: the log is a few lines a minute, and a line written just before
 * a crash or a quitAndInstall must be there. A write that fails (disk
 * full, folder removed) is dropped; logging never breaks the app.
 */
export class LogFile {
  readonly path: string;
  readonly oldPath: string;
  private size = -1;

  constructor(
    readonly dir: string,
    private readonly maxBytes = LOG_MAX_BYTES,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(dir, LOG_FILE);
    this.oldPath = join(dir, LOG_OLD_FILE);
  }

  write(level: string, line: string): void {
    const text = `${this.now().toISOString()} ${level.padEnd(5)} ${scrub(line)}\n`;
    try {
      if (this.size < 0) {
        mkdirSync(this.dir, { recursive: true });
        try {
          this.size = statSync(this.path).size;
        } catch {
          this.size = 0;
        }
      }
      const bytes = Buffer.byteLength(text);
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        renameSync(this.path, this.oldPath);
        this.size = 0;
      }
      appendFileSync(this.path, text);
      this.size += bytes;
    } catch {
      this.size = -1; // look again next time
    }
  }
}

type ConsoleMethod = "log" | "info" | "warn" | "error";

/**
 * Copies console.log/info/warn/error of the main process into the file
 * (the terminal still gets them): every `[scope] message` line, from the
 * daemon link, the updater and Chromium-side forwards alike.
 */
export function teeConsole(file: LogFile, target: Pick<Console, ConsoleMethod> = console): void {
  for (const m of ["log", "info", "warn", "error"] as const) {
    const orig = target[m].bind(target);
    target[m] = (...args: unknown[]) => {
      orig(...args);
      file.write(m === "log" ? "info" : m, format(...args));
    };
  }
}

/**
 * electron-updater's logger. Its debug lines are kept (they say when the
 * Squirrel.Mac proxy starts and what it serves) except the per-range ones
 * and the differential plan dump, which run to thousands of lines.
 */
export function updaterLogger(write: (level: string, msg: string) => void) {
  const line = (level: string) => (msg: unknown) => {
    const s = typeof msg === "string" ? msg : format(msg);
    write(level, `[electron-updater] ${s.length > 2000 ? s.slice(0, 2000) + "…" : s}`);
  };
  return {
    info: line("info"),
    warn: line("warn"),
    error: line("error"),
    debug: (msg: unknown) => {
      const s = typeof msg === "string" ? msg : "";
      if (!s || s.startsWith("download range:") || s.startsWith("[")) return;
      line("debug")(s);
    },
  };
}
