import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { AgentProfile, AgentProfileList, AgentProfilePreview, AvenClient } from "@aven/protocol";
import { useOverlay } from "../overlay.js";
import { useAction } from "../useAction.js";
import {
  CLAUDE_PERMISSION_MODES,
  KINDS,
  emptyDraft,
  emptyMcp,
  fromDraft,
  toDraft,
  type McpDraft,
  type ProfileDraft,
} from "./draft.js";
import "./profiles.css";

const CodeEditor = lazy(() => import("../editor/CodeEditor.js"));

/** The client calls the profiles UI uses; an AvenClient has them all. */
export type ProfilesClient = Pick<
  AvenClient,
  "listAgentProfiles" | "listProfileTemplates" | "saveAgentProfile" | "deleteAgentProfile" | "previewAgentProfile" | "readFile" | "writeFile"
>;

export interface ProfilesPanelProps {
  client: ProfilesClient;
}

/**
 * The selected profile's name, or a new profile: blank, or prefilled from a
 * template. seq keys the editor, so picking New again starts over.
 */
type Selection = { name: string } | { template: AgentProfile | null; seq: number } | null;

/**
 * Agent profiles: the list (with files that failed to parse), an editor
 * with a form and a raw YAML tab, Save/Delete, and a preview of what the
 * profile runs.
 */
export function ProfilesPanel({ client }: ProfilesPanelProps) {
  const [list, setList] = useState<AgentProfileList | null>(null);
  const [sel, setSel] = useState<Selection>(null);
  const [templates, setTemplates] = useState<AgentProfile[] | null>(null);
  const [templatesError, setTemplatesError] = useState("");
  const load = useAction();

  const reload = useCallback(async () => {
    const l = await load.run(() => client.listAgentProfiles());
    if (l) setList(l);
    return l;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Templates only fill the New menu: without them, Blank still works.
  useEffect(() => {
    let live = true;
    client.listProfileTemplates().then(
      (t) => live && setTemplates(t),
      (e: unknown) => live && setTemplatesError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [client]);

  const selectedName = sel && "name" in sel ? sel.name : null;
  const selected = selectedName !== null ? list?.profiles.find((p) => p.name === selectedName) : undefined;
  const startNew = (template: AgentProfile | null) => setSel((s) => ({ template, seq: s && "seq" in s ? s.seq + 1 : 0 }));

  return (
    <div className="profiles">
      <aside className="profiles-list" aria-label="Agent profiles">
        <div className="section-head first">
          <h2>Profiles</h2>
          <NewProfileMenu templates={templates} error={templatesError} onPick={startNew} />
        </div>
        {load.error ? <p className="form-error" role="alert">{load.error}</p> : null}
        {list === null && !load.error ? <p className="muted">Loading…</p> : null}
        {list && list.profiles.length === 0 ? <p className="muted">No profiles yet. New can start one from a template.</p> : null}
        <ul className="tree">
          {list?.profiles.map((p) => (
            <li key={p.name}>
              <button
                type="button"
                className={`profile-item${selectedName === p.name ? " active" : ""}`}
                aria-current={selectedName === p.name ? "true" : undefined}
                onClick={() => setSel({ name: p.name })}
              >
                <span className="mono">{p.name}</span>
                <span className="tag">{kindLabel(p.kind)}</span>
              </button>
            </li>
          ))}
        </ul>
        {list && list.errors.length > 0 ? (
          <div className="profile-errors" role="status" aria-label="Profiles that failed to load">
            <p className="warn-text small">Not loaded:</p>
            <ul>
              {list.errors.map((e) => (
                <li key={e} className="mono small">
                  {e}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </aside>
      <section className="profiles-main">
        {sel && "seq" in sel ? (
          <ProfileEditor
            key={`new-${sel.seq}`}
            client={client}
            profile={null}
            template={sel.template}
            existing={list?.profiles.map((p) => p.name) ?? []}
            onSaved={async (p) => {
              await reload();
              setSel({ name: p.name });
            }}
            onDeleted={() => setSel(null)}
          />
        ) : selected ? (
          <ProfileEditor
            key={selected.name}
            client={client}
            profile={selected}
            onSaved={async () => {
              await reload();
            }}
            onDeleted={async () => {
              setSel(null);
              await reload();
            }}
          />
        ) : (
          <p className="muted pad">Pick a profile, or create one with New.</p>
        )}
      </section>
    </div>
  );
}

/**
 * "New ▾": Blank, then each template with its description. Picking one
 * opens an unsaved editor; nothing is written until Save.
 */
function NewProfileMenu({
  templates,
  error,
  onPick,
}: {
  templates: AgentProfile[] | null;
  error: string;
  onPick: (template: AgentProfile | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useOverlay(menu, open);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };

  // Close on outside click or Escape; focus the first item on open.
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || close(false);
    const key = (e: globalThis.KeyboardEvent) => e.key === "Escape" && close(true);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  // Arrow keys move between items; Tab works too.
  const arrows = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const pick = (t: AgentProfile | null) => {
    close(false);
    onPick(t);
  };

  return (
    <div className="menu-root" ref={root}>
      <button
        ref={button}
        type="button"
        className="btn small-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close(false) : setOpen(true))}
      >
        New ▾
      </button>
      {open ? (
        <div className="menu profiles-new-menu" role="menu" aria-label="New profile" ref={menu} onKeyDown={arrows}>
          <button type="button" role="menuitem" className="menu-item" onClick={() => pick(null)}>
            <span className="grow">Blank</span>
          </button>
          <div className="menu-sep" role="separator" />
          {templates === null && !error ? <p className="quiet menu-note">Loading templates…</p> : null}
          {error ? <p className="quiet menu-note">Templates did not load: {error}</p> : null}
          {templates?.map((t) => (
            <button key={t.name} type="button" role="menuitem" className="menu-item profile-template" onClick={() => pick(t)}>
              <span className="mono">{t.name}</span>
              {t.description ? <span className="muted small">{t.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function kindLabel(id: string): string {
  return KINDS.find((k) => k.id === id)?.label ?? id;
}

function ProfileEditor({
  client,
  profile,
  template = null,
  existing = [],
  onSaved,
  onDeleted,
}: {
  client: ProfilesClient;
  profile: AgentProfile | null;
  /** Prefills a new profile; ignored when editing one. */
  template?: AgentProfile | null;
  /** Names already taken; a new profile may not reuse one. */
  existing?: string[];
  onSaved: (p: AgentProfile) => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
}) {
  const [draft, setDraft] = useState<ProfileDraft>(() => {
    const from = profile ?? template;
    return from ? toDraft(from) : emptyDraft();
  });
  const [tab, setTab] = useState<"form" | "yaml">("form");
  const [problems, setProblems] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirty, setDirty] = useState(false);
  const save = useAction();

  // A reload after saving brings a new profile object: show what was stored.
  useEffect(() => {
    if (profile) {
      setDraft(toDraft(profile));
      setDirty(false);
    }
  }, [profile]);

  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setDirty(true);
  };

  // A new profile never replaces one: Save waits for a free name, and the
  // daemon refuses (create) if one appeared meanwhile.
  const taken = !profile && existing.includes(draft.name.trim()) ? draft.name.trim() : "";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (taken) return;
    const { profile: p, problems } = fromDraft(draft);
    setProblems(problems);
    if (problems.length) return;
    const saved = await save.run(() => client.saveAgentProfile(p, { create: !profile }));
    if (saved) {
      setDirty(false);
      await onSaved(saved);
    }
  };

  const remove = async () => {
    if (!profile) return;
    const ok = await save.run(async () => {
      await client.deleteAgentProfile(profile.name);
      return true;
    });
    if (ok) await onDeleted();
  };

  return (
    <div className="profile-editor">
      <div className="profile-editor-head">
        <h2 className="mono">{profile ? profile.name : "New profile"}</h2>
        {profile ? <span className="muted small mono">{profile.path}</span> : null}
      </div>
      <div className="tabs profile-tabs" role="tablist">
        <div className={`tab${tab === "form" ? " active" : ""}`}>
          <button type="button" role="tab" aria-selected={tab === "form"} className="tab-label" onClick={() => setTab("form")}>
            Form
          </button>
        </div>
        <div className={`tab${tab === "yaml" ? " active" : ""}`}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "yaml"}
            className="tab-label"
            disabled={!profile}
            title={profile ? undefined : "Save the profile first"}
            onClick={() => setTab("yaml")}
          >
            YAML
          </button>
        </div>
      </div>

      {tab === "yaml" && profile ? (
        <YamlTab client={client} profile={profile} onSaved={() => onSaved(profile)} />
      ) : (
        <form className="profile-form" onSubmit={submit} aria-label="Profile">
          <Field label="Name" error={taken ? `A profile named ${taken} already exists` : undefined} errorId="profile-name-taken">
            <input
              className="input mono"
              value={draft.name}
              aria-invalid={taken ? true : undefined}
              aria-describedby={taken ? "profile-name-taken" : undefined}
              readOnly={!!profile}
              placeholder="pr-reviewer"
              onChange={(e) => set("name", e.target.value)}
            />
          </Field>
          <Field label="Description">
            <input className="input" value={draft.description} onChange={(e) => set("description", e.target.value)} />
          </Field>
          <Field label="Kind">
            <select className="input" value={draft.kind} onChange={(e) => set("kind", e.target.value)}>
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Model" hint="Passed to the CLI's model flag; empty keeps its default.">
            <input className="input mono" value={draft.model} placeholder="opus" onChange={(e) => set("model", e.target.value)} />
          </Field>
          <Field label="System prompt" hint="Added to the CLI's system prompt.">
            <textarea className="input" rows={4} value={draft.systemPrompt} onChange={(e) => set("systemPrompt", e.target.value)} />
          </Field>
          <Field label="Initial prompt" hint="Sent before the prompt given at start.">
            <textarea className="input" rows={2} value={draft.initialPrompt} onChange={(e) => set("initialPrompt", e.target.value)} />
          </Field>
          <div className="profile-pair">
            <Field label="Allowed tools" hint="One per line, e.g. Bash(git *)">
              <textarea className="input mono" rows={3} value={draft.allowedTools} onChange={(e) => set("allowedTools", e.target.value)} />
            </Field>
            <Field label="Disallowed tools" hint="One per line">
              <textarea className="input mono" rows={3} value={draft.disallowedTools} onChange={(e) => set("disallowedTools", e.target.value)} />
            </Field>
          </div>
          <Field label="Permission mode">
            <input
              className="input mono"
              list="aven-permission-modes"
              value={draft.permissionMode}
              placeholder="default"
              onChange={(e) => set("permissionMode", e.target.value)}
            />
            <datalist id="aven-permission-modes">
              {CLAUDE_PERMISSION_MODES.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>
          <McpEditor servers={draft.mcp} onChange={(mcp) => set("mcp", mcp)} />
          <div className="profile-pair">
            <Field label="Environment" hint="KEY=VALUE, one per line">
              <textarea className="input mono" rows={3} value={draft.env} onChange={(e) => set("env", e.target.value)} />
            </Field>
            <Field label="Extra arguments" hint="One per line, passed to the CLI as is">
              <textarea className="input mono" rows={3} value={draft.extraArgs} onChange={(e) => set("extraArgs", e.target.value)} />
            </Field>
          </div>
          <label className="check">
            <input type="checkbox" checked={draft.newWorktree} onChange={(e) => set("newWorktree", e.target.checked)} />
            Start in a new worktree
          </label>

          {problems.length ? (
            <ul className="form-error" role="alert">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
          {save.error ? <p className="form-error" role="alert">{save.error}</p> : null}
          <div className="row">
            <button type="submit" className="btn primary" disabled={save.busy || !!taken}>
              Save
            </button>
            {profile ? (
              confirmDelete ? (
                <>
                  <button type="button" className="btn danger" disabled={save.busy} onClick={() => void remove()}>
                    Delete {profile.name}
                  </button>
                  <button type="button" className="btn ghost" onClick={() => setConfirmDelete(false)}>
                    Keep
                  </button>
                </>
              ) : (
                <button type="button" className="btn ghost" onClick={() => setConfirmDelete(true)}>
                  Delete…
                </button>
              )
            ) : null}
          </div>
        </form>
      )}

      {profile ? <PreviewPane client={client} name={profile.name} stale={dirty} /> : null}
    </div>
  );
}

function Field({
  label,
  hint,
  error,
  errorId,
  children,
}: {
  label: string;
  hint?: string;
  /** Shown under the input; the input points at it with aria-describedby={errorId}. */
  error?: string;
  errorId?: string;
  children: ReactNode;
}) {
  return (
    <label className="profile-field">
      <span className="profile-label">{label}</span>
      {children}
      {hint ? <span className="muted small">{hint}</span> : null}
      {error ? (
        <span id={errorId} className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}

function McpEditor({ servers, onChange }: { servers: McpDraft[]; onChange: (s: McpDraft[]) => void }) {
  const update = (i: number, patch: Partial<McpDraft>) => onChange(servers.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <fieldset className="profile-mcp">
      <legend className="profile-label">MCP servers</legend>
      {servers.length === 0 ? <p className="muted small">None. The CLI's own MCP servers stay enabled.</p> : null}
      {servers.map((s, i) => (
        <div key={i} className="profile-mcp-server" role="group" aria-label={`MCP server ${s.name || i + 1}`}>
          <div className="row">
            <input
              className="input mono"
              aria-label="Server name"
              placeholder="name"
              value={s.name}
              onChange={(e) => update(i, { name: e.target.value })}
            />
            <select
              className="input"
              aria-label="Transport"
              value={s.transport}
              onChange={(e) => update(i, { transport: e.target.value as McpDraft["transport"] })}
            >
              <option value="stdio">Command (stdio)</option>
              <option value="remote">URL (HTTP)</option>
            </select>
            <button type="button" className="btn ghost small-btn" onClick={() => onChange(servers.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
          {s.transport === "stdio" ? (
            <>
              <input
                className="input mono"
                aria-label="Command"
                placeholder="command"
                value={s.command}
                onChange={(e) => update(i, { command: e.target.value })}
              />
              <div className="profile-pair">
                <textarea
                  className="input mono"
                  aria-label="Arguments"
                  placeholder="arguments, one per line"
                  rows={2}
                  value={s.args}
                  onChange={(e) => update(i, { args: e.target.value })}
                />
                <textarea
                  className="input mono"
                  aria-label="Server environment"
                  placeholder="KEY=VALUE"
                  rows={2}
                  value={s.env}
                  onChange={(e) => update(i, { env: e.target.value })}
                />
              </div>
            </>
          ) : (
            <>
              <input
                className="input mono"
                aria-label="URL"
                placeholder="https://…/mcp"
                value={s.url}
                onChange={(e) => update(i, { url: e.target.value })}
              />
              <textarea
                className="input mono"
                aria-label="Headers"
                placeholder="Name=value, one per line"
                rows={2}
                value={s.headers}
                onChange={(e) => update(i, { headers: e.target.value })}
              />
            </>
          )}
        </div>
      ))}
      <button type="button" className="btn small-btn" onClick={() => onChange([...servers, emptyMcp()])}>
        Add MCP server
      </button>
    </fieldset>
  );
}

/** Edits the profile's file as text; the daemon parses it on the next list. */
function YamlTab({ client, profile, onSaved }: { client: ProfilesClient; profile: AgentProfile; onSaved: () => Promise<void> | void }) {
  const [text, setText] = useState<string | null>(null);
  const io = useAction();

  useEffect(() => {
    let live = true;
    void io.run(async () => {
      const chunk = await client.readFile({ path: profile.path });
      if (live) setText(new TextDecoder().decode(chunk.data));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, profile.path]);

  const save = async () => {
    if (text === null) return;
    const ok = await io.run(async () => {
      await client.writeFile({ path: profile.path, data: new TextEncoder().encode(text), truncate: true });
      return true;
    });
    if (ok) await onSaved();
  };

  return (
    <div className="profile-yaml">
      {text === null ? (
        io.error ? null : <p className="muted">Loading…</p>
      ) : (
        <Suspense fallback={<p className="muted">Loading editor…</p>}>
          <CodeEditor path={profile.path} value={text} language="yaml" onChange={setText} onSave={() => void save()} />
        </Suspense>
      )}
      {io.error ? <p className="form-error" role="alert">{io.error}</p> : null}
      <div className="row">
        <button type="button" className="btn primary" disabled={io.busy || text === null} onClick={() => void save()}>
          Save YAML
        </button>
        <span className="muted small">Saving from the form rewrites this file with the known fields only.</span>
      </div>
    </div>
  );
}

/** Shows what the saved profile runs, without starting it. */
function PreviewPane({ client, name, stale }: { client: ProfilesClient; name: string; stale: boolean }) {
  const [prompt, setPrompt] = useState("");
  const [preview, setPreview] = useState<AgentProfilePreview | null>(null);
  const { busy, error, run } = useAction();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const pv = await run(() => client.previewAgentProfile(name, prompt));
    if (pv) setPreview(pv);
  };

  const files = preview ? Object.keys(preview.files).sort() : [];
  return (
    <section className="profile-preview" aria-label="Preview">
      <h3>Preview</h3>
      <form className="row" onSubmit={submit}>
        <input className="input" aria-label="Preview prompt" placeholder="prompt (optional)" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        <button type="submit" className="btn" disabled={busy}>
          Preview
        </button>
      </form>
      {stale ? <p className="muted small">Preview shows the saved profile; save to include your changes.</p> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {preview ? (
        <>
          {preview.warnings.length ? (
            <ul className="profile-warnings" aria-label="Warnings">
              {preview.warnings.map((w) => (
                <li key={w} className="warn-text">
                  {w}
                </li>
              ))}
            </ul>
          ) : null}
          <h4>Command</h4>
          <ol className="profile-argv" aria-label="Arguments">
            {preview.argv.map((a, i) => (
              <li key={i}>
                <code>{a}</code>
              </li>
            ))}
          </ol>
          <h4>Environment</h4>
          <pre className="profile-pre">{preview.env.join("\n")}</pre>
          {files.map((f) => (
            <div key={f}>
              <h4 className="mono small">{f}</h4>
              <pre className="profile-pre">{preview.files[f]}</pre>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}
