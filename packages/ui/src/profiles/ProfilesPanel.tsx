import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { sectionDomId } from "./Section.js";
import { setLeaveGuard } from "../leaveGuard.js";
import type { Agent, AgentKind, AgentProfile, AgentProfileList, AgentProfilePreview, AvenClient } from "@aven/protocol";
import { AgentStatus } from "@aven/protocol";
import { ArrowLeft, ArrowUpRight, Eye, Play, Plus, Trash2 } from "lucide-react";
import { listKeys, useRoving } from "../primitives/focus.js";
import { MenuButton, MenuItem, MenuSeparator } from "../primitives/Menu.js";
import { EmptyState, ErrorState, LoadingState } from "../primitives/States.js";
import { StatusMark } from "../primitives/StatusBadge.js";
import { IconButton } from "../primitives/IconButton.js";
import { ProjectIcon } from "../projectIcon/ProjectIcon.js";
import { statusLabel } from "../model.js";
import { useAction } from "../useAction.js";
import { Icon, ICON } from "../icons.js";
import type { ProfileDraftRequest } from "../view.js";
import { emptyDraft, fromDraft, kindLabel, toDraft, type ProfileDraft } from "./draft.js";
import { AdvancedSection, IdentitySection, McpSection, PromptSection, ProviderSection, SoulSection } from "./sections.js";
import { PermissionSection } from "./PermissionPicker.js";
import { SkillsSection } from "./SkillsPicker.js";
import { MemorySection } from "./MemoryEditor.js";
import "./profiles.css";

const CodeEditor = lazy(() => import("../editor/CodeEditor.js"));

/** The client calls the Bots page uses; an AvenClient has them all. */
export type ProfilesClient = Pick<
  AvenClient,
  | "listAgentProfiles"
  | "listProfileTemplates"
  | "saveAgentProfile"
  | "deleteAgentProfile"
  | "previewAgentProfile"
  | "readFile"
  | "writeFile"
  | "listSkillChoices"
  | "getAgentMemory"
  | "setAgentMemory"
>;

/** A running agent started from a saved agent, with where it runs. */
export interface Instance {
  agent: Agent;
  /** "project / worktree", or "instant". */
  place: string;
}

export interface ProfilesPanelProps {
  client: ProfilesClient;
  /** Changes each time quick create asks for a new agent: the New menu opens. */
  openNew?: number | undefined;
  /** Aven's Edit…: open this agent unsaved; a saved one of that name when replace. */
  draft?: ProfileDraftRequest | undefined;
  /** Saved elsewhere (Aven's Save): reload, then select it. */
  saved?: { name: string; seq: number } | undefined;
  /** The machine's name, for notes ("Not installed on build-box"). */
  machineLabel?: string;
  /** The machine's agent CLIs: install state and the permissions each supports. */
  kinds?: AgentKind[] | null | undefined;
  /** The machine's Settings › Agents choice: skip permission prompts by default. Null while unknown. */
  skipByDefault?: boolean | null | undefined;
  /** Running agents by the saved agent they were started from. */
  instances?: ReadonlyMap<string, Instance[]>;
  /** Projects on this machine, whose .claude/skills the Skills section lists. */
  projectPaths?: string[];
  onOpenInstance?: ((a: Agent) => void) | undefined;
  /** Start the saved agent: the page asks for a worktree and a prompt. */
  onStart?: ((name: string) => void) | undefined;
}

/**
 * The selected agent's name, or a new agent: blank, or prefilled from a
 * template. seq keys the editor, so picking New again starts over.
 */
type Selection =
  | { name: string; /** Unsaved edits from Aven to show over the saved agent. */ draft?: AgentProfile; seq?: number }
  | { template: AgentProfile | null; seq: number; fromAssistant?: boolean }
  | null;

/**
 * Agents (saved agent profiles) on one machine: the roster, with the files
 * that failed to parse and each agent's running instances, beside an
 * editor in sections (Identity to Advanced) with Save, Start and Delete.
 */
export function ProfilesPanel({ client, openNew, draft, saved, machineLabel = "this machine", kinds, skipByDefault, instances, projectPaths, onOpenInstance, onStart }: ProfilesPanelProps) {
  const [list, setList] = useState<AgentProfileList | null>(null);
  const [sel, setSel] = useState<Selection>(() => draftSelection(draft));
  // A newer draft (Edit… again) replaces what the editor shows.
  const draftSeq = useRef(draft?.seq);
  useEffect(() => {
    if (draft && draft.seq !== draftSeq.current) {
      draftSeq.current = draft.seq;
      setSel(draftSelection(draft));
    }
  }, [draft]);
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

  const savedSeq = useRef(saved?.seq);
  useEffect(() => {
    if (saved && saved.seq !== savedSeq.current) {
      savedSeq.current = saved.seq;
      void reload().then(() => setSel({ name: saved.name }));
    }
  }, [saved, reload]);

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
  const items = useRef<HTMLUListElement>(null);
  const roving = useRoving(items, ".agent-row");
  // Leaving an agent with unsaved edits (its fields or its memory) waits for Discard.
  const unsaved = useRef(false);
  const onDirty = useCallback((d: boolean) => void (unsaved.current = d), []);
  // next: the selection after Discard; after: a navigation away (another page or machine) to run then.
  const [pending, setPending] = useState<{ next: (s: Selection) => Selection; what: string; after?: () => void } | null>(null);
  const editingName = selectedName ?? (sel && "template" in sel ? "the new template" : "this template");
  const nameRef = useRef(editingName);
  nameRef.current = editingName;
  const go = (next: (s: Selection) => Selection) => {
    if (unsaved.current) setPending({ next, what: editingName });
    else setSel(next);
  };
  const discard = () => {
    if (!pending) return;
    unsaved.current = false;
    setSel(pending.next);
    setPending(null);
    pending.after?.();
  };
  // Leaving the page or its machine with unsaved edits waits on the same bar.
  useEffect(
    () =>
      setLeaveGuard((proceed) => {
        if (!unsaved.current) return false;
        setPending({ next: (s) => s, what: nameRef.current, after: proceed });
        return true;
      }),
    [],
  );
  const startNew = (template: AgentProfile | null) => go((s) => ({ template, seq: s && "template" in s ? s.seq + 1 : 0 }));
  const editing = sel !== null && ("template" in sel || selected !== undefined);
  const shared = { client, kinds, skipByDefault, machineLabel, projectPaths, onOpenInstance, onDirty, onBack: () => go(() => null) };

  // On a wide window the editor never sits empty: open the agent that waits for an answer, else the first.
  useEffect(() => {
    if (sel !== null || !list || list.profiles.length === 0) return;
    if (!window.matchMedia?.("(min-width: 721px)").matches) return;
    const waiting = list.profiles.find((p) => instances?.get(p.name)?.some((i) => i.agent.status === AgentStatus.NEEDS_INPUT));
    setSel({ name: (waiting ?? list.profiles[0]!).name });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, sel]);

  return (
    <div className={`agents-layout${editing ? " editing" : ""}`}>
      <aside className="agents-roster" aria-label="Templates">
        <div className="agents-roster-head">
          <h2>
            Templates{list && list.profiles.length > 0 ? <span className="agents-count">{list.profiles.length}</span> : null}
          </h2>
          <NewAgentMenu key={openNew ?? 0} open={Boolean(openNew)} saved={list?.profiles ?? []} templates={templates} error={templatesError} onPick={startNew} />
        </div>
        {load.error ? <ErrorState message={load.error} onRetry={() => void reload()} /> : null}
        {list === null && !load.error ? <LoadingState /> : null}
        {list && list.profiles.length === 0 ? <p className="profile-hint">None on {machineLabel} yet.</p> : null}
        <ul className="agents-list" ref={items} onKeyDown={(e) => listKeys(e, ".agent-row")} {...roving}>
          {list?.profiles.map((p) => (
            <li key={p.name}>
              <RosterRow profile={p} kinds={kinds} active={selectedName === p.name} running={instances?.get(p.name) ?? []} onClick={() => (selectedName === p.name ? undefined : go(() => ({ name: p.name })))} />
            </li>
          ))}
        </ul>
        {list && list.errors.length > 0 ? (
          <div className="profile-errors" role="status" aria-label="Templates that failed to load">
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
      <section className="agents-main" aria-label="Template">
        {pending ? <DiscardBar what={pending.what} onDiscard={discard} onCancel={() => setPending(null)} /> : null}
        {sel && "template" in sel ? (
          <AgentEditor
            key={`new-${sel.seq}`}
            {...shared}
            profile={null}
            template={sel.template}
            fromAssistant={sel.fromAssistant}
            existing={list?.profiles.map((p) => p.name) ?? []}
            onSaved={async (p) => {
              await reload();
              setSel({ name: p.name });
            }}
            onDeleted={() => setSel(null)}
          />
        ) : selected ? (
          <AgentEditor
            key={`${selected.name}-${sel && "name" in sel ? (sel.seq ?? "") : ""}`}
            {...shared}
            profile={selected}
            proposed={sel && "name" in sel ? sel.draft : undefined}
            running={instances?.get(selected.name) ?? []}
            onStart={onStart}
            onSaved={async () => {
              await reload();
            }}
            onDeleted={async () => {
              setSel(null);
              await reload();
            }}
          />
        ) : list && list.profiles.length > 0 ? (
          <EmptyState>Pick a template to edit it, or create one with New.</EmptyState>
        ) : list ? (
          <FirstAgent templates={templates} onPick={startNew} />
        ) : null}
      </section>
    </div>
  );
}

/** No agents yet: what an agent is, then a blank one or a template, one click each. */
function FirstAgent({ templates, onPick }: { templates: AgentProfile[] | null; onPick: (t: AgentProfile | null) => void }) {
  return (
    <div className="agents-first">
      <h2>No templates yet</h2>
      <p>
        A template is one of your CLIs set up for a job: who it is, what it is told, the skills and MCP servers it gets, what it remembers between
        sessions and how much it may do without asking. Run it machine-wide as a bot (one at a time), or in any worktree.
      </p>
      <ul className="agents-first-options">
        <li>
          <button type="button" className="agents-first-option" onClick={() => onPick(null)}>
            <span className="agents-first-name">Blank template</span>
            <span className="agents-first-desc">Every section empty; pick the provider first.</span>
          </button>
        </li>
        {templates?.map((t) => (
          <li key={t.name}>
            <button type="button" className="agents-first-option" onClick={() => onPick(t)}>
              <span className="agents-first-name mono">{t.name}</span>
              <span className="agents-first-desc">{t.description}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Where Aven's draft opens: over the saved agent it replaces, or as a new one. */
function draftSelection(d: ProfileDraftRequest | undefined): Selection {
  if (!d) return null;
  return d.replace ? { name: d.profile.name, draft: d.profile, seq: d.seq } : { template: d.profile, seq: d.seq, fromAssistant: true };
}

/** "2 running, 1 needs input": what the row's mark says. */
export function instancesText(running: Instance[]): string {
  const waiting = running.filter((i) => i.agent.status === AgentStatus.NEEDS_INPUT).length;
  const parts = [`${running.length} running`];
  if (waiting) parts.push(`${waiting} ${waiting === 1 ? "needs" : "need"} input`);
  return parts.join(", ");
}

function RosterRow({ profile: p, kinds, active, running, onClick }: { profile: AgentProfile; kinds: AgentKind[] | null | undefined; active: boolean; running: Instance[]; onClick: () => void }) {
  const waiting = running.some((i) => i.agent.status === AgentStatus.NEEDS_INPUT);
  return (
    <button type="button" data-rk={p.name} className={`agent-row${active ? " active" : ""}`} aria-current={active ? "true" : undefined} onClick={onClick}>
      <ProjectIcon name={p.name} size={20} />
      <span className="agent-row-text">
        <span className="agent-row-name">{p.name}</span>
        <span className="agent-row-sub">{p.description || kindLabel(p.kind, kinds)}</span>
      </span>
      {running.length > 0 ? (
        <span className={`agent-row-running${waiting ? " waiting" : ""}`}>
          <StatusMark status={waiting ? AgentStatus.NEEDS_INPUT : AgentStatus.WORKING} small label={instancesText(running)} />
          <span aria-hidden="true">{running.length}</span>
        </span>
      ) : null}
    </button>
  );
}

/**
 * "New": Blank, a copy of each saved template, then the built-in examples, each with its description. Picking one
 * opens an unsaved editor; nothing is written until Save. The list scrolls when it outgrows the window.
 */
function NewAgentMenu({
  open,
  saved,
  templates,
  error,
  onPick,
}: {
  open: boolean;
  saved: AgentProfile[];
  templates: AgentProfile[] | null;
  error: string;
  onPick: (template: AgentProfile | null) => void;
}) {
  return (
    <MenuButton
      label={
        <>
          <Icon icon={Plus} size={ICON.sm} />
          New
        </>
      }
      buttonLabel="New template"
      menuLabel="New template"
      buttonClassName="btn small-btn"
      menuClassName="profiles-new-menu"
      defaultOpen={open}
    >
      {(close) => {
        const pick = (t: AgentProfile | null) => {
          close();
          onPick(t);
        };
        return (
          <>
            <MenuItem onClick={() => pick(null)}>
              <span className="grow">Blank</span>
            </MenuItem>
            {saved.length > 0 ? (
              <>
                <MenuSeparator />
                <div className="menu-label">Copy a template</div>
                {saved.map((t) => (
                  <MenuItem key={`copy-${t.name}`} className="profile-template" onClick={() => pick(copyOf(t, saved))}>
                    <span className="mono">{t.name}</span>
                    {t.description ? <span className="muted small">{t.description}</span> : null}
                  </MenuItem>
                ))}
              </>
            ) : null}
            <MenuSeparator />
            <div className="menu-label">Examples</div>
            {templates === null && !error ? <p className="quiet menu-note">Loading examples…</p> : null}
            {error ? <p className="quiet menu-note">Examples did not load: {error}</p> : null}
            {templates?.map((t) => (
              <MenuItem key={t.name} className="profile-template" onClick={() => pick(t)}>
                <span className="mono">{t.name}</span>
                {t.description ? <span className="muted small">{t.description}</span> : null}
              </MenuItem>
            ))}
          </>
        );
      }}
    </MenuButton>
  );
}

/** A saved template as the start of a new one: the same settings under a free name ("reviewer-2"). */
export function copyOf(t: AgentProfile, saved: AgentProfile[]): AgentProfile {
  const taken = new Set(saved.map((p) => p.name));
  let n = 2;
  while (taken.has(`${t.name}-${n}`)) n++;
  return { ...t, name: `${t.name}-${n}`, path: "", memoryPath: "" };
}

/** Asks before unsaved edits go: Discard changes or Cancel (focused; Escape cancels). */
function DiscardBar({ what, onDiscard, onCancel }: { what: string; onDiscard: () => void; onCancel: () => void }) {
  return (
    <div className="agent-confirm agent-discard" role="alert" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <span>Discard unsaved changes to {what}?</span>
      <button type="button" className="btn danger small-btn" onClick={onDiscard}>
        Discard changes
      </button>
      <button type="button" className="btn ghost small-btn" autoFocus onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

const SECTIONS = [
  ["identity", "Identity"],
  ["provider", "Provider"],
  ["soul", "Soul"],
  ["prompt", "Prompt"],
  ["skills", "Skills"],
  ["mcp", "MCP servers"],
  ["memory", "Memory"],
  ["permission", "Permission"],
  ["advanced", "Advanced"],
] as const;


function AgentEditor({
  client,
  profile,
  template = null,
  proposed,
  fromAssistant = false,
  existing = [],
  kinds,
  skipByDefault,
  machineLabel,
  projectPaths,
  running = [],
  onOpenInstance,
  onStart,
  onBack,
  onDirty,
  onSaved,
  onDeleted,
}: {
  client: ProfilesClient;
  profile: AgentProfile | null;
  /** Prefills a new agent; ignored when editing one. */
  template?: AgentProfile | null;
  /** Unsaved values to show over profile (Aven's Edit…). */
  proposed?: AgentProfile | undefined;
  /** The template is Aven's proposal, not a built-in one. */
  fromAssistant?: boolean | undefined;
  /** Names already taken; a new agent may not reuse one. */
  existing?: string[];
  kinds: AgentKind[] | null | undefined;
  skipByDefault: boolean | null | undefined;
  machineLabel: string;
  projectPaths: string[] | undefined;
  running?: Instance[];
  onOpenInstance: ((a: Agent) => void) | undefined;
  onStart?: ((name: string) => void) | undefined;
  onBack: () => void;
  /** Called with whether the agent or its memory has unsaved edits. */
  onDirty: (dirty: boolean) => void;
  onSaved: (p: AgentProfile) => Promise<void> | void;
  onDeleted: () => Promise<void> | void;
}) {
  const [draft, setDraft] = useState<ProfileDraft>(() => {
    const from = (profile && proposed) ?? profile ?? template;
    return from ? toDraft(from) : emptyDraft();
  });
  const draftFromAssistant = Boolean((profile && proposed) || fromAssistant);
  const [problems, setProblems] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirty, setDirty] = useState(Boolean(profile && proposed));
  const [yaml, setYaml] = useState(false);
  const [memDirty, setMemDirty] = useState(false);
  const save = useAction();
  useEffect(() => onDirty(dirty || memDirty), [dirty, memDirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  const trash = useRef<HTMLButtonElement>(null);
  const refocusTrash = useRef(false);
  useEffect(() => {
    if (!confirmDelete && refocusTrash.current) {
      refocusTrash.current = false;
      trash.current?.focus();
    }
  }, [confirmDelete]);
  const cancelDelete = () => {
    refocusTrash.current = true;
    setConfirmDelete(false);
  };
  // The section in view, for the index (aria-current) and the Section select.
  const [current, setCurrent] = useState<string>("identity");
  useEffect(() => {
    const onScroll = () => {
      // The line under the sticky head (and the Section select when it shows).
      const bottom = (sel: string) => document.querySelector(sel)?.getBoundingClientRect().bottom ?? 0;
      const line = Math.max(bottom(".agent-head"), bottom(".agent-section-select")) + 24;
      let at: string = SECTIONS[0][0];
      for (const [id] of SECTIONS) {
        const el = document.getElementById(sectionDomId(id));
        if (el && el.getBoundingClientRect().top <= line) at = id;
      }
      setCurrent(at);
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, []);

  // A reload after saving brings a new profile object: show what was stored.
  // Not the first one: that may carry Aven's unsaved draft.
  const shown = useRef(profile);
  useEffect(() => {
    if (profile && profile !== shown.current) {
      shown.current = profile;
      setDraft(toDraft(profile));
      setDirty(false);
    }
  }, [profile]);

  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    setDirty(true);
  };
  const patch = (p: Partial<ProfileDraft>) => {
    setDraft((d) => ({ ...d, ...p }));
    setDirty(true);
  };

  // A new agent never replaces one: Save waits for a free name, and the
  // daemon refuses (create) if one appeared meanwhile.
  const taken = !profile && existing.includes(draft.name.trim()) ? draft.name.trim() : "";
  const kind = kinds?.find((k) => k.id === draft.kind);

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

  const jump = (id: string) => {
    const el = document.getElementById(sectionDomId(id));
    el?.scrollIntoView?.({ block: "start" });
    el?.focus({ preventScroll: true });
  };
  const title = profile ? profile.name : draft.name.trim() || "New template";
  const formId = `agent-form-${profile?.name ?? "new"}`;

  return (
    <div className="agent-editor">
      <header className="agent-head">
        <IconButton icon={ArrowLeft} label="All templates" className="agent-back" onClick={onBack} />
        <ProjectIcon name={draft.name.trim() || "new agent"} size={32} />
        <div className="agent-head-text">
          <h2>{title}</h2>
          <p>
            {kindLabel(draft.kind, kinds)}
            {draft.model.trim() ? <span className="mono"> · {draft.model.trim()}</span> : null}
            {dirty || !profile ? <span className="agent-unsaved"> · {profile ? "Unsaved changes" : "Not saved yet"}</span> : null}
            {memDirty ? <span className="agent-unsaved"> · Unsaved memory</span> : null}
          </p>
        </div>
        <div className="agent-head-actions">
          {profile && onStart ? (
            <button type="button" className="btn" onClick={() => onStart(profile.name)} disabled={dirty} title={dirty ? "Save your changes first" : undefined}>
              <Icon icon={Play} size={ICON.sm} />
              Start…
            </button>
          ) : null}
          <button type="submit" form={formId} className="btn primary" disabled={save.busy || !!taken || (!!profile && !dirty)}>
            Save
          </button>
          {profile ? (
            confirmDelete ? null : <IconButton ref={trash} icon={Trash2} label="Delete template" onClick={() => setConfirmDelete(true)} />
          ) : null}
        </div>
      </header>
      {profile && confirmDelete ? (
        <div className="agent-confirm" role="alert" onKeyDown={(e) => e.key === "Escape" && cancelDelete()}>
          <span>
            Delete {profile.name}? Its file and its memory go; bots and agents running from it keep running.
          </span>
          <button type="button" className="btn danger small-btn" disabled={save.busy} onClick={() => void remove()}>
            Delete {profile.name}
          </button>
          <button type="button" className="btn ghost small-btn" autoFocus onClick={cancelDelete}>
            Cancel
          </button>
        </div>
      ) : null}
      {draftFromAssistant && (dirty || !profile) ? (
        <p className="profile-draft-note" role="status">
          {profile ? "Aven's proposed changes, not saved yet. Save replaces the template; picking another template drops them." : "Aven's proposed template, not saved yet."}
        </p>
      ) : null}
      {running.length > 0 ? <RunningList running={running} onOpen={onOpenInstance} /> : null}

      <div className="agent-body">
        <nav className="agent-index" aria-label="Template sections">
          <ul>
            {SECTIONS.map(([id, label]) => (
              <li key={id}>
                <a href={`#${sectionDomId(id)}`} aria-current={current === id ? "location" : undefined} onClick={(e) => (e.preventDefault(), jump(id))}>
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <label className="agent-section-select">
          <span className="profile-label">Section</span>
          <select className="input" value={current} onChange={(e) => (setCurrent(e.target.value), jump(e.target.value))}>
            {SECTIONS.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <form id={formId} className="agent-form" onSubmit={submit} aria-label="Template settings">
          <IdentitySection draft={draft} set={set} saved={!!profile} taken={taken} />
          <ProviderSection draft={draft} set={set} kinds={kinds} machineLabel={machineLabel} />
          <SoulSection draft={draft} set={set} />
          <PromptSection draft={draft} set={set} />
          <SkillsSection client={client} kind={draft.kind} value={draft.skills} projectPaths={projectPaths} onChange={(v) => set("skills", v)} />
          <McpSection draft={draft} set={set} />
          <MemorySection client={client} name={profile?.name ?? ""} enabled={draft.memory} kind={draft.kind} onToggle={(on) => set("memory", on)} onDirty={setMemDirty} />
          <PermissionSection draft={draft} kind={kind} skipByDefault={skipByDefault} machineLabel={machineLabel} onChange={patch} />
          <AdvancedSection draft={draft} set={set}>
            {profile ? (
              <div className="agent-yaml-toggle">
                <button type="button" className="btn small-btn" aria-expanded={yaml} onClick={() => setYaml((v) => !v)}>
                  {yaml ? "Close the YAML file" : "Edit the YAML file"}
                </button>
                <span className="muted small mono">{profile.path}</span>
              </div>
            ) : null}
          </AdvancedSection>
          {problems.length ? (
            <ul className="form-error" role="alert">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
          {save.error ? (
            <p className="form-error" role="alert">
              {save.error}
            </p>
          ) : null}
        </form>
      </div>
      {profile && yaml ? <YamlEditor client={client} profile={profile} onSaved={() => onSaved(profile)} /> : null}
      {profile ? <PreviewPane client={client} name={profile.name} stale={dirty} /> : null}
    </div>
  );
}

/** The agents running from this one, each with a way to its terminal. */
function RunningList({ running, onOpen }: { running: Instance[]; onOpen: ((a: Agent) => void) | undefined }) {
  return (
    <section className="agent-running" aria-label="Running">
      <h3>Running · {instancesText(running)}</h3>
      <ul>
        {running.map(({ agent: a, place }) => (
          <li key={a.id} className={a.status === AgentStatus.NEEDS_INPUT ? "waiting" : undefined}>
            <StatusMark status={a.status} small decorative />
            <span className="agent-running-state">{statusLabel(a.status)}</span>
            <span className={`agent-running-place${a.instant ? "" : " mono"}`}>{place}</span>
            {onOpen && a.sessionId ? <IconButton icon={ArrowUpRight} iconSize={ICON.sm} label={`Open terminal: ${place}`} onClick={() => onOpen(a)} /> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Edits the agent's file as text; the daemon parses it on the next list. */
function YamlEditor({ client, profile, onSaved }: { client: ProfilesClient; profile: AgentProfile; onSaved: () => Promise<void> | void }) {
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
    <section className="profile-yaml" aria-label="YAML file">
      <h3>YAML file</h3>
      {text === null ? (
        io.error ? null : <p className="muted">Loading…</p>
      ) : (
        <Suspense fallback={<p className="muted">Loading editor…</p>}>
          <CodeEditor path={profile.path} value={text} language="yaml" onChange={setText} onSave={() => void save()} />
        </Suspense>
      )}
      {io.error ? (
        <p className="form-error" role="alert">
          {io.error}
        </p>
      ) : null}
      <div className="row">
        <button type="button" className="btn primary" disabled={io.busy || text === null} onClick={() => void save()}>
          Save YAML
        </button>
        <span className="muted small">Saving from the form rewrites this file with the known fields only.</span>
      </div>
    </section>
  );
}

/** Shows what the saved agent runs, without starting it. */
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
      <h3>What it runs</h3>
      <form className="row" onSubmit={submit}>
        <input className="input" aria-label="Preview prompt" placeholder="prompt (optional)" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        <IconButton type="submit" icon={Eye} label="Preview" disabled={busy} />
      </form>
      {stale ? <p className="muted small">Preview shows the saved template; save to include your changes.</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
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
