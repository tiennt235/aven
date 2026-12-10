import { useEffect, useId, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError } from "../errors.js";
import { FolderBrowser } from "./FolderBrowser.js";

/** Settings › Projects folder: where clones go, one setting per connected machine (its daemon keeps it). */
export function ProjectsFolderSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  if (live.length === 0) return <p className="quiet">Connect a machine to set where its clones go.</p>;
  return (
    <div className="projects-folder-rows">
      <p className="quiet">New project and Clone from GitHub put projects in this folder on each machine. Default: ~/aven/projects, beside the worktrees in ~/aven/workspaces.</p>
      {live.map((m) => (
        <FolderRow key={m.id || "host"} label={m.label} client={m.client!} />
      ))}
    </div>
  );
}

/** path, or its closest ancestor that exists (the folder may not be made yet), else home. */
async function nearestFolder(client: AvenClient, path: string, home: string): Promise<string> {
  for (let p = path.replace(/\/+$/, ""); p.startsWith("/") && p.length > 1; p = p.replace(/\/[^/]*$/, "")) {
    if (await client.statPath(p).then(() => true, () => false)) return p;
  }
  return home || "/";
}

function FolderRow({ label, client }: { label: string; client: AvenClient }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  /** The machine's home while browsing (tildifies the pick); null when closed. */
  const [browse, setBrowse] = useState<{ home: string; start: string } | null>(null);
  const [path, setPath] = useState("");
  const id = useId();
  useEffect(() => {
    let on = true;
    client.getProjectSettings().then(
      (s) => on && (setSaved(s.projectsDir), setValue(s.projectsDir), setPath(s.projectsDirPath)),
      (e) => on && setError(describeError(e)),
    );
    return () => {
      on = false;
    };
  }, [client]);
  const save = async () => {
    setError(null);
    setNote(null);
    try {
      const s = await client.setProjectSettings(value.trim());
      setSaved(s.projectsDir);
      setValue(s.projectsDir);
      setPath(s.projectsDirPath);
      setNote(`Saved: ${s.projectsDirPath}`);
    } catch (e) {
      setError(describeError(e));
    }
  };
  return (
    <div>
      <div className="projects-folder-row">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          className="input mono"
          value={value}
          disabled={saved === null}
          onChange={(e) => (setValue(e.target.value), setNote(null))}
          onKeyDown={(e) => e.key === "Enter" && void save()}
          spellCheck={false}
        />
        <div className="row projects-folder-actions">
          <button
            type="button"
            className="btn"
            aria-expanded={browse !== null}
            disabled={saved === null}
            onClick={async () => {
              if (browse) return setBrowse(null);
              const home = await client.getInfo().then((i) => i.homeDir, () => "");
              setBrowse({ home, start: await nearestFolder(client, path, home) });
            }}
          >
            Browse
          </button>
          <button type="button" className="btn" disabled={saved === null || value.trim() === saved} onClick={save}>
            Save
          </button>
        </div>
      </div>
      {browse ? (
        <FolderBrowser
          client={client}
          start={browse.start}
          machineLabel={label}
          pickRepos={false}
          onPick={(p) => {
            const h = browse.home.replace(/\/+$/, "");
            setValue(h && (p === h || p.startsWith(`${h}/`)) ? `~${p.slice(h.length)}` : p);
            setNote(null);
            setBrowse(null);
          }}
          onClose={() => setBrowse(null)}
        />
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : note ? (
        <p className="quiet" role="status">
          {note}
        </p>
      ) : null}
    </div>
  );
}
