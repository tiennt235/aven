/**
 * Why a typed name cannot be a new folder (a new project, or New folder in
 * the folder browser), or null when it can. Mirrors the daemon's
 * ValidProjectName (daemon/internal/projects/create.go); the daemon stays
 * the authority. Empty is null: nothing to say yet, the action is disabled.
 */
export function folderNameProblem(name: string, existing: Iterable<string> = []): string | null {
  if (name === "") return null;
  if (/[/\\]/.test(name)) return "A name can’t contain / or \\.";
  if (name.trim() !== name) return "Remove the space at the start or end.";
  if (name === "." || name === "..") return `“${name}” can’t be a folder name.`;
  if (name.includes("\0")) return "A name can’t contain a NUL character.";
  for (const e of existing) if (e === name) return `A folder named “${name}” is already here.`;
  return null;
}
