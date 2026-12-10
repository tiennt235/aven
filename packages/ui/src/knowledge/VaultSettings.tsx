import { useCallback, useEffect, useState, type FormEvent } from "react";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import type { Project, Vault } from "@aven/protocol";
import { FolderOpen, FolderSync, Pencil, Trash2 } from "lucide-react";
import { ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import type { PickDirectory } from "../forms.js";
import { useAction } from "../useAction.js";
import type { KnowledgeClient } from "./model.js";
import "./knowledge.css";
import { candidates } from "./candidates.js";
import { AvenViews } from "./AvenViews.js";

export interface VaultSettingsProps {
  client: KnowledgeClient;
  /** Native folder picker for "Use a local folder", when the shell has one. */
  pickDirectory?: PickDirectory;
}

/**
 * Settings → Knowledge: connected vaults, connecting another one (import a
 * repo, use a local folder, create a private GitHub repo), each vault's
 * inbox folder and default projects, sync and remove.
 */
export function VaultSettings({ client, pickDirectory }: VaultSettingsProps) {
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [connecting, setConnecting] = useState(false);
  /** The vault connected in this visit: its row offers Aven views. */
  const [justConnected, setJustConnected] = useState<string | null>(null);
  const load = useAction();

  const reload = useCallback(async () => {
    const v = await load.run(() => client.listVaults());
    if (v) setVaults(v);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  useEffect(() => {
    void reload();
    client.listProjects().then(setProjects, () => setProjects([]));
  }, [client, reload]);

  const replace = (v: Vault) => setVaults((list) => (list ?? []).map((x) => (x.id === v.id ? v : x)));

  return (
    <section className="kn-settings" aria-label="Knowledge vaults">
      <div className="section-head first">
        <h2>Vaults</h2>
        {!connecting ? (
          <button type="button" className="btn small-btn" onClick={() => setConnecting(true)}>
            Connect vault
          </button>
        ) : null}
      </div>
      <p className="muted small">
        A vault is a git repository you own. Aven adds and edits markdown notes in it, commits and pushes; it never changes
        your .obsidian settings.
      </p>
      {connecting ? (
        <ConnectVault
          client={client}
          pickDirectory={pickDirectory}
          onCancel={() => setConnecting(false)}
          onDone={(v) => {
            setConnecting(false);
            setJustConnected(v.id);
            setVaults((list) => [...(list ?? []), v]);
          }}
        />
      ) : null}
      {load.error ? <ErrorState message={load.error} onRetry={() => void reload()} /> : null}
      {vaults === null && !load.error ? <LoadingState label="Loading vaults…" /> : null}
      {vaults && vaults.length === 0 && !connecting ? <EmptyState>No vault connected yet.</EmptyState> : null}
      <ul className="kn-vaults">
        {vaults?.map((v) => (
          <VaultRow
            key={v.id}
            client={client}
            vault={v}
            projects={projects}
            justConnected={justConnected === v.id}
            onDismissOffer={() => setJustConnected(null)}
            onChanged={replace}
            onRemoved={() => setVaults((list) => (list ?? []).filter((x) => x.id !== v.id))}
          />
        ))}
      </ul>
    </section>
  );
}

type Mode = "remote" | "local" | "github";

const MODES: { id: Mode; label: string }[] = [
  { id: "remote", label: "Import a repo" },
  { id: "local", label: "Use a local folder" },
  { id: "github", label: "Create on GitHub" },
];

function ConnectVault({
  client,
  pickDirectory,
  onDone,
  onCancel,
}: {
  client: KnowledgeClient;
  pickDirectory?: PickDirectory | undefined;
  onDone: (v: Vault) => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState<Mode>("remote");
  const [value, setValue] = useState("");
  const [name, setName] = useState("");
  const [inbox, setInbox] = useState("");
  const act = useAction();

  const source =
    mode === "remote"
      ? ({ case: "remoteUrl", value: value.trim() } as const)
      : mode === "local"
        ? ({ case: "localPath", value: value.trim() } as const)
        : ({ case: "createGithubRepo", value: value.trim() } as const);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v = await act.run(() => client.connectVault({ name: name.trim(), inboxFolder: inbox.trim(), source }));
    if (v) onDone(v);
  };

  const label = mode === "remote" ? "Repository URL" : mode === "local" ? "Folder" : "New repository";
  const placeholder =
    mode === "remote" ? "https://github.com/me/brain.git" : mode === "local" ? "/path/to/vault" : "owner/brain";

  return (
    <form className="kn-connect" onSubmit={submit} aria-label="Connect vault">
      <div className="kn-modes" role="radiogroup" aria-label="Vault source">
        {MODES.map((m) => (
          <label key={m.id} className={`kn-mode${mode === m.id ? " active" : ""}`}>
            <input type="radio" name="kn-mode" checked={mode === m.id} onChange={() => setMode(m.id)} />
            {m.label}
          </label>
        ))}
      </div>
      <p className="muted small">
        {mode === "remote"
          ? "Aven clones it with your own git credentials and keeps its layout as it is."
          : mode === "local"
            ? "Used in place. A folder that is not a git repository yet is initialised as one."
            : "Creates a private repository on your account (or an organization) with Inbox/, Projects/, Topics/ and Sources/."}
      </p>
      <label className="kn-field">
        <span className="kn-label">{label}</span>
        <div className="row">
          <input
            className="input mono"
            value={value}
            placeholder={placeholder}
            onChange={(e) => setValue(e.target.value)}
            autoFocus
          />
          {mode === "local" && pickDirectory ? (
            <IconButton
              icon={FolderOpen}
              label="Browse…"
              onClick={async () => {
                const dir = await act.run(() => pickDirectory("Vault folder"));
                if (dir) setValue(dir);
              }}
            />
          ) : null}
        </div>
      </label>
      <div className="kn-pair">
        <label className="kn-field">
          <span className="kn-label">Name</span>
          <input className="input" value={name} placeholder="from the repository" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="kn-field">
          <span className="kn-label">Inbox folder</span>
          <input
            className="input mono"
            value={inbox}
            placeholder="Inbox if it exists, else the root"
            onChange={(e) => setInbox(e.target.value)}
          />
        </label>
      </div>
      {act.error ? <p className="form-error" role="alert">{act.error}</p> : null}
      <div className="row">
        <button type="submit" className="btn primary" disabled={act.busy || !value.trim()}>
          {act.busy ? (mode === "remote" ? "Cloning…" : mode === "github" ? "Creating…" : "Connecting…") : "Connect"}
        </button>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={act.busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function VaultRow({
  client,
  vault,
  projects,
  justConnected,
  onDismissOffer,
  onChanged,
  onRemoved,
}: {
  client: KnowledgeClient;
  vault: Vault;
  projects: Project[];
  justConnected: boolean;
  onDismissOffer: () => void;
  onChanged: (v: Vault) => void;
  onRemoved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const act = useAction();

  const sync = async () => {
    const v = await act.run(() => client.syncVault(vault.id));
    if (v) onChanged(v);
  };

  return (
    <li className="kn-vault" aria-label={`Vault ${vault.name}`}>
      <div className="kn-vault-head">
        <div className="kn-vault-title">
          <strong>{vault.name}</strong>
          <span className="tag">{vault.noteCount} notes</span>
          {vault.remoteUrl ? null : <span className="tag">local only</span>}
          {vault.managed ? null : <span className="tag">your folder</span>}
        </div>
        <div className="row">
          <IconButton icon={FolderSync} iconSize={ICON.sm} label={act.busy ? "Syncing…" : "Sync"} busy={act.busy} disabled={!vault.remoteUrl} onClick={sync} />
          <IconButton icon={Pencil} iconSize={ICON.sm} label="Edit" aria-expanded={editing} onClick={() => setEditing((e) => !e)} />
          <IconButton icon={Trash2} iconSize={ICON.sm} label="Remove" onClick={() => setRemoving(true)} />
        </div>
      </div>
      <div className="kn-vault-meta muted small">
        <span className="mono">{vault.path}</span>
        {vault.remoteUrl ? <span className="mono">{vault.remoteUrl}</span> : null}
        <span>
          New notes: <span className="mono">{vault.inboxFolder ? `${vault.inboxFolder}/` : "vault root"}</span>
        </span>
        <span>{vault.keepSources ? <>Sources kept in <span className="mono">Sources/</span></> : "Sources not kept"}</span>
        {vault.lastSyncedAtUnixMs ? <span>Synced {new Date(Number(vault.lastSyncedAtUnixMs)).toLocaleString()}</span> : null}
      </div>
      {vault.error ? (
        <p className="form-error" role="alert">
          {vault.error}
        </p>
      ) : null}
      {act.error ? <p className="form-error" role="alert">{act.error}</p> : null}
      <AvenViews client={client} vault={vault} offer={justConnected} onDismiss={onDismissOffer} />
      {editing ? (
        <EditVault
          client={client}
          vault={vault}
          projects={projects}
          onDone={(v) => {
            setEditing(false);
            onChanged(v);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : null}
      {removing ? (
        <RemoveVault client={client} vault={vault} onDone={onRemoved} onCancel={() => setRemoving(false)} />
      ) : null}
    </li>
  );
}

function EditVault({
  client,
  vault,
  projects,
  onDone,
  onCancel,
}: {
  client: KnowledgeClient;
  vault: Vault;
  projects: Project[];
  onDone: (v: Vault) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(vault.name);
  const [inbox, setInbox] = useState(vault.inboxFolder);
  const [defaults, setDefaults] = useState(() => new Set(vault.defaultForProjectIds));
  const [keepSources, setKeepSources] = useState(vault.keepSources);
  const act = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v = await act.run(() =>
      client.updateVault({ vaultId: vault.id, name: name.trim(), inboxFolder: inbox.trim(), defaultForProjectIds: [...defaults], keepSources }),
    );
    if (v) onDone(v);
  };

  return (
    <form className="kn-edit" onSubmit={submit} aria-label={`Edit vault ${vault.name}`}>
      <div className="kn-pair">
        <label className="kn-field">
          <span className="kn-label">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="kn-field">
          <span className="kn-label">Inbox folder</span>
          <input
            className="input mono"
            value={inbox}
            placeholder="empty: vault root"
            onChange={(e) => setInbox(e.target.value)}
          />
        </label>
      </div>
      <div className="kn-setting">
        <label className="kn-check">
          <input type="checkbox" checked={keepSources} aria-describedby={`${vault.id}-keep-hint`} onChange={(e) => setKeepSources(e.target.checked)} />
          Keep distill sources
        </label>
        <p className="muted small" id={`${vault.id}-keep-hint`}>
          Saves the material each distill read to <span className="mono">Sources/</span> in the same commit, and links every note of that distill to it.
          Review can turn it off for one distill.
        </p>
      </div>
      <fieldset className="kn-projects">
        <legend className="kn-label">Default vault for</legend>
        {projects.length === 0 ? <p className="muted small">No projects.</p> : null}
        {projects.map((p) => (
          <label key={p.id} className="kn-check">
            <input
              type="checkbox"
              checked={defaults.has(p.id)}
              onChange={(e) => {
                const next = new Set(defaults);
                if (e.target.checked) next.add(p.id);
                else next.delete(p.id);
                setDefaults(next);
              }}
            />
            {p.name}
          </label>
        ))}
      </fieldset>
      {act.error ? <p className="form-error" role="alert">{act.error}</p> : null}
      <div className="row">
        <button type="submit" className="btn primary" disabled={act.busy}>
          Save
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function RemoveVault({
  client,
  vault,
  onDone,
  onCancel,
}: {
  client: KnowledgeClient;
  vault: Vault;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [deleteClone, setDeleteClone] = useState(false);
  const act = useAction();

  const remove = async () => {
    const ok = await act.run(async () => {
      await client.removeVault(vault.id, deleteClone);
      candidates.forgetVault(vault.id); // its drafts can no longer be saved
      return true;
    });
    if (ok) onDone();
  };

  return (
    <div className="kn-remove" role="group" aria-label={`Remove vault ${vault.name}`}>
      <p className="small">
        Aven stops using this vault. {deleteClone ? "Its clone is deleted from this machine." : "Its folder stays on disk."}
      </p>
      {vault.managed ? (
        <label className="kn-check">
          <input type="checkbox" checked={deleteClone} onChange={(e) => setDeleteClone(e.target.checked)} />
          Also delete the clone Aven made (unpushed commits are lost)
        </label>
      ) : null}
      {act.error ? <p className="form-error" role="alert">{act.error}</p> : null}
      <div className="row">
        <button type="button" className="btn danger" onClick={remove} disabled={act.busy}>
          Remove vault
        </button>
        <button type="button" className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
