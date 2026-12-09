import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import type { ThemeFileEntry } from "../shared/bridge";

/** Theme file names main reads and writes: a lowercase slug plus .json, nothing with a path in it. */
export const THEME_FILE = /^[a-z0-9][a-z0-9._-]{0,63}\.json$/;
/** Files larger than this are not themes (a full theme is about 2 KB). */
const MAX_BYTES = 256 * 1024;

/**
 * User themes (packages/ui theme/engine.ts): JSON files in
 * <userData>/themes that a person or an agent can drop in, and the
 * choice (theme, mode, accent) in <userData>/theme.json. The folder is
 * watched; any change is reported once per burst.
 */
export class ThemeFiles {
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    readonly folder: string,
    private readonly choicePath: string,
  ) {}

  list(): ThemeFileEntry[] {
    this.ensure();
    const out: ThemeFileEntry[] = [];
    for (const file of readdirSync(this.folder)) {
      if (!file.toLowerCase().endsWith(".json")) continue;
      const p = join(this.folder, file);
      try {
        const st = statSync(p);
        if (!st.isFile()) continue;
        out.push({ file, text: st.size > MAX_BYTES ? `{"error": "larger than ${MAX_BYTES} bytes"}` : readFileSync(p, "utf8") });
      } catch {
        // Gone while listing.
      }
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }

  write(file: string, text: string): void {
    const name = checkName(file);
    if (text.length > MAX_BYTES) throw new Error("theme file too large");
    this.ensure();
    const p = join(this.folder, name);
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, p);
  }

  remove(file: string): void {
    // Any listed .json may be removed (a broken file a person dropped in, too).
    const name = basename(file);
    if (name !== file || !name.toLowerCase().endsWith(".json")) throw new Error(`not a theme file: ${file}`);
    rmSync(join(this.folder, name), { force: true });
  }

  loadChoice(): string | null {
    try {
      return readFileSync(this.choicePath, "utf8");
    } catch {
      return null;
    }
  }

  saveChoice(text: string): void {
    if (text.length > 4096) throw new Error("theme choice too large");
    const tmp = `${this.choicePath}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, this.choicePath);
  }

  /** Calls onChange (debounced) when files in the folder change. */
  watch(onChange: () => void): void {
    this.ensure();
    this.watcher?.close();
    try {
      this.watcher = watch(this.folder, (_e, f) => {
        if (f && !String(f).toLowerCase().endsWith(".json")) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(onChange, 150);
      });
    } catch {
      this.watcher = null; // No watcher (some network drives): changes show on the next start.
    }
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
  }

  private ensure(): void {
    if (!existsSync(this.folder)) mkdirSync(this.folder, { recursive: true });
  }
}

function checkName(file: string): string {
  if (!THEME_FILE.test(file)) throw new Error(`not a theme file name: ${file}`);
  return file;
}
