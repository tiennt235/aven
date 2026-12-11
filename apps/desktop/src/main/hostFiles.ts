import { stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";

/** Extensions the OS would run rather than show: never opened from Aven (Show in folder still works). */
const PROGRAMS = new Set([
  ".exe", ".msi", ".bat", ".cmd", ".com", ".scr", ".pif", ".cpl", ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".mjs", ".wsf", ".wsh", ".hta", ".jar",
  ".lnk", ".url", ".reg", ".app", ".command", ".tool", ".workflow", ".terminal", ".webloc", ".scpt", ".applescript", ".sh", ".bash", ".zsh", ".fish",
  ".py", ".rb", ".pl", ".php", ".desktop", ".appimage", ".run", ".bin", ".deb", ".rpm", ".pkg", ".mpkg", ".dmg", ".iso",
]);

/**
 * Whether a host file may be opened with its default app: an absolute path
 * to a regular file that is not a program (by extension, or with an
 * execute bit on macOS and Linux). Returns "" when it may, else the reason.
 */
export async function openRefusal(path: unknown, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (typeof path !== "string" || !isAbsolute(path)) return "Not an absolute path.";
  let s;
  try {
    s = await stat(path);
  } catch {
    return `${path} does not exist.`;
  }
  if (!s.isFile()) return `${path} is not a file.`;
  if (PROGRAMS.has(extname(path).toLowerCase())) return "Aven does not open programs or scripts; use Show in folder.";
  if (platform !== "win32" && (s.mode & 0o111) !== 0) return "Aven does not open executable files; use Show in folder.";
  return "";
}
