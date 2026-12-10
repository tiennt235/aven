import { useState } from "react";
import { FolderOpen } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import type { PickDirectory } from "../forms.js";
import { setSetting, useSettings } from "../settings.js";

/**
 * Settings › Instant sessions: the folder new instant sessions start in, on
 * the host. The instant window reads the same setting, so a change here
 * applies to the next session at once.
 */
export function InstantSettings({ homeDir, hostname, pickDirectory }: { homeDir: string; hostname: string; pickDirectory?: PickDirectory | undefined }) {
  const cwd = useSettings().instantCwd;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(cwd);
  const set = (v: string) => setSetting("instantCwd", v);
  const change = async () => {
    if (pickDirectory) {
      const dir = await pickDirectory().catch(() => null);
      if (dir) set(dir);
      return;
    }
    setText(cwd);
    setEditing(true);
  };
  return (
    <>
      <div className="setting">
        <span>Start folder</span>
        {editing ? (
          <form
            className="instant-folder-form"
            aria-label="Folder for new sessions"
            onSubmit={(e) => {
              e.preventDefault();
              set(text.trim());
              setEditing(false);
            }}
            onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
          >
            <input
              className="input mono"
              aria-label="Folder path"
              placeholder="Absolute path; empty for the home folder"
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              autoFocus
            />
            <button type="submit" className="btn">
              Use
            </button>
            <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <div className="instant-folder-value">
            <span className="mono instant-cwd" title={cwd || homeDir || "home folder"}>
              {cwd ? tildify(cwd, homeDir) : "~"}
            </span>
            {cwd ? null : <span className="muted instant-home">home folder</span>}
            <IconButton icon={FolderOpen} label="Change folder…" onClick={() => void change()} />
            {cwd ? (
              <button type="button" className="btn ghost" onClick={() => set("")}>
                Use home
              </button>
            ) : null}
          </div>
        )}
      </div>
      <p className="quiet">
        New instant sessions, from the corner button or Ctrl/Cmd+Shift+`, start in this folder{hostname ? ` on ${hostname}` : ""}. Sessions already
        open keep theirs. Saved on this device.
      </p>
    </>
  );
}

export function tildify(path: string, home: string): string {
  if (home && (path === home || path.startsWith(home + "/"))) return "~" + path.slice(home.length);
  return path;
}
