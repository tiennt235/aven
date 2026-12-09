import { useEffect, useId, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError } from "../errors.js";

/** Settings › Projects folder: where clones go, one setting per connected machine (its daemon keeps it). */
export function ProjectsFolderSettings({ machines }: { machines: { id: string; label: string; client: AvenClient | null }[] }) {
  const live = machines.filter((m) => m.client);
  if (live.length === 0) return <p className="quiet">Connect a machine to set where its clones go.</p>;
  return (
    <div className="projects-folder-rows">
      <p className="quiet">Clone from GitHub puts new projects in this folder on each machine. Default: ~/aven/projects, beside the worktrees in ~/aven/workspaces.</p>
      {live.map((m) => (
        <FolderRow key={m.id || "host"} label={m.label} client={m.client!} />
      ))}
    </div>
  );
}

function FolderRow({ label, client }: { label: string; client: AvenClient }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const id = useId();
  useEffect(() => {
    let on = true;
    client.getProjectSettings().then(
      (s) => on && (setSaved(s.projectsDir), setValue(s.projectsDir)),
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
        <button type="button" className="btn" disabled={saved === null || value.trim() === saved} onClick={save}>
          Save
        </button>
      </div>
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
