import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { FolderOpen, ImagePlus } from "lucide-react";
import { MarkGithubIcon } from "@primer/octicons-react";
import type { Project } from "@aven/protocol";
import { ProjectSetupSection } from "../create/ProjectSetup.js";
import { describeError } from "../errors.js";
import { CopyUrlButton, type CopyUrl } from "../forwards.js";
import { Icon, ICON, Octicon } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { githubOwner, githubRepoUrl, iconOf, MONOGRAM_COLORS, ProjectIcon } from "../projectIcon/index.js";
import { SettingsPage, type SettingsSection } from "../SettingsView.js";
import type { Store } from "../store.js";
import { LOGO_ACCEPT, rasterizeLogo } from "./logoImage.js";
import "./projectSettings.css";

/** The page's sections, in order; a view's section names one of them. */
export const PROJECT_SECTIONS = ["general", "repository", "worktrees", "danger"] as const;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "github.com/owner/repo" for a GitHub web URL. */
const shortGithub = (url: string) => url.replace(/^https:\/\//, "");

/**
 * One project's settings, a main-area page in the Settings layout (DESIGN.md › Project settings): General (name,
 * logo, default base branch, path), Repository (origin and its GitHub page, when there is an origin), Worktrees
 * (the setup script) and Remove from Aven. Every change goes to the daemon of the project's machine and shows
 * everywhere the project does at once.
 */
export function ProjectSettingsPage({
  store,
  project,
  machineName,
  homeDir,
  jumpTo,
  onRemove,
  onOpenUrl,
  onCopy,
  onReveal,
  revealLabel = "Show in folder",
  rasterize = rasterizeLogo,
}: {
  store: Store;
  project: Project;
  /** The machine's name, shown under Path when the app knows several machines; undefined hides it. */
  machineName?: string | undefined;
  homeDir: string;
  jumpTo?: { section: string; seq: number } | undefined;
  onRemove: () => void;
  onOpenUrl: (url: string) => void;
  onCopy: CopyUrl;
  /** Show the folder in the system file manager (desktop, this computer's projects only). */
  onReveal?: ((path: string) => void) | undefined;
  revealLabel?: string;
  /** Tests: the file → PNG step (a canvas, which jsdom has not). */
  rasterize?: (file: Blob) => Promise<Uint8Array>;
}) {
  const github = githubRepoUrl(project.originUrl);
  const sections: SettingsSection[] = [
    {
      id: "general",
      title: "General",
      body: (
        <>
          <NameField key={`name-${project.id}`} store={store} project={project} />
          <LogoField store={store} project={project} rasterize={rasterize} />
          <BaseBranchField store={store} project={project} />
          <div className="setting ps-fact">
            <span>Path</span>
            <code className="ps-value" title={project.path}>
              {tildePath(project.path, homeDir)}
            </code>
            <span className="ps-actions">
              <CopyUrlButton url={project.path} onCopyUrl={onCopy} label="Copy path" />
              {onReveal ? <IconButton icon={FolderOpen} iconSize={ICON.sm} label={revealLabel} onClick={() => onReveal(project.path)} /> : null}
            </span>
          </div>
          {machineName ? <p className="quiet ps-under">On {machineName}.</p> : null}
        </>
      ),
    },
    ...(project.originUrl
      ? [
          {
            id: "repository",
            title: "Repository",
            body: (
              <>
                <div className="setting ps-fact">
                  <span>Origin</span>
                  <code className="ps-value" title={project.originUrl}>
                    {project.originUrl}
                  </code>
                  <span className="ps-actions">
                    <CopyUrlButton url={project.originUrl} onCopyUrl={onCopy} label="Copy origin URL" />
                  </span>
                </div>
                {github ? (
                  <div className="setting ps-fact">
                    <span>GitHub</span>
                    <a
                      className="ps-value mono"
                      href={github}
                      title={github}
                      onClick={(e) => {
                        e.preventDefault();
                        onOpenUrl(github);
                      }}
                    >
                      {shortGithub(github)}
                    </a>
                    <span className="ps-actions">
                      <IconButton icon={<Octicon icon={MarkGithubIcon} size={ICON.sm} />} label="Open on GitHub" onClick={() => onOpenUrl(github)} />
                      <CopyUrlButton url={github} onCopyUrl={onCopy} label="Copy GitHub URL" />
                    </span>
                  </div>
                ) : null}
                <p className="quiet ps-under">
                  The main checkout's <code>origin</code> remote. Change it with <code>git remote set-url origin</code> in the repository.
                </p>
              </>
            ),
          },
        ]
      : []),
    {
      id: "worktrees",
      title: "Setup script",
      // The panel's heading names the section, so the section's own heading is hidden.
      body: <ProjectSetupSection store={store} project={project} embedded />,
    },
    {
      id: "danger",
      title: "Remove from Aven",
      body: (
        <>
          <p className="quiet">
            Aven forgets the project and its worktree list, and stops what runs in its worktrees first. The folder, its worktrees and
            branches stay on disk; you can add it again later.
          </p>
          <div className="setting-actions">
            <button type="button" className="btn" onClick={onRemove}>
              Remove from Aven…
            </button>
          </div>
        </>
      ),
    },
  ];
  return <SettingsPage sections={sections} jumpTo={jumpTo} label={`${project.name} settings sections`} className="project-settings-page" />;
}

function tildePath(p: string, home: string): string {
  if (!home) return p;
  if (p === home) return "~";
  return p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function folderName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
}

/** Name: the display name. Enter or Save saves, Escape or Cancel puts the saved name back. */
function NameField({ store, project }: { store: Store; project: Project }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const value = draft ?? project.name;
  const dirty = draft !== null && draft.trim() !== project.name;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || !value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await store.updateProject(project.id, { name: value.trim() });
      setDraft(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => {
    setDraft(null);
    setError(null);
  };
  return (
    <>
      <form className="setting ps-name" onSubmit={(e) => void save(e)}>
        <label htmlFor={`${id}-name`}>Name</label>
        <input
          ref={input}
          id={`${id}-name`}
          className="input"
          value={value}
          maxLength={100}
          spellCheck={false}
          aria-describedby={`${id}-help`}
          aria-invalid={error ? true : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && draft !== null) {
              e.preventDefault();
              cancel();
            }
          }}
        />
        {dirty ? (
          <span className="ps-actions">
            <button type="submit" className="btn primary" disabled={busy || !value.trim()}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn ghost" onClick={() => (cancel(), input.current?.focus())}>
              Cancel
            </button>
          </span>
        ) : null}
      </form>
      <p className="quiet ps-under" id={`${id}-help`}>
        Shown in the sidebar, Home, tabs and the graph. The folder keeps its name, {folderName(project.path)}.
      </p>
      {error ? (
        <p className="form-error ps-under" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

type LogoChoice = "auto" | "image" | string;

/**
 * Logo: one radio group of tiles, each showing the icon it gives: Automatic (the GitHub avatar or the
 * name's color), the chosen image when there is one, and the project's own letters in each palette tint.
 * Choose image… picks a file; it becomes a 128px PNG kept by the project's daemon.
 */
function LogoField({ store, project, rasterize }: { store: Store; project: Project; rasterize: (file: Blob) => Promise<Uint8Array> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const id = useId();
  const owner = githubOwner(project.originUrl);
  const current: LogoChoice = project.logo.length > 0 ? "image" : project.iconColor || "auto";
  const run = async (fields: Parameters<Store["updateProject"]>[1]) => {
    setBusy(true);
    setError(null);
    try {
      await store.updateProject(project.id, fields);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const choose = (c: LogoChoice) => {
    if (c === current || c === "image") return;
    void run(c === "auto" ? { logo: new Uint8Array(), iconColor: "" } : { logo: new Uint8Array(), iconColor: c });
  };
  const picked = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setError(null);
    let png: Uint8Array;
    try {
      png = await rasterize(f);
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : describeError(err));
      return;
    }
    await run({ logo: png });
  };
  const tiles: { value: LogoChoice; label: string; icon: React.ReactNode }[] = [
    {
      value: "auto",
      label: owner ? `Automatic: the GitHub avatar of ${owner}` : "Automatic: a color from the name",
      icon: <ProjectIcon name={project.name} originUrl={project.originUrl} size={24} />,
    },
    ...(project.logo.length > 0 ? [{ value: "image", label: "Chosen image", icon: <ProjectIcon {...iconOf(project)} size={24} /> }] : []),
    ...MONOGRAM_COLORS.map((c) => ({ value: c.name, label: `${capital(c.name)} monogram`, icon: <ProjectIcon name={project.name} color={c.name} size={24} /> })),
  ];
  return (
    <>
      <div className="setting ps-logo">
        <span id={`${id}-label`}>Logo</span>
        <div className="ps-logo-body">
          <div className="logo-picker" role="radiogroup" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} aria-busy={busy || undefined}>
            {tiles.map((t, i) => (
              <label key={t.value} className={`logo-tile ${i === 0 || (t.value === "image") ? "lead" : ""}`} title={t.label}>
                <input
                  type="radio"
                  name={`${id}-logo`}
                  value={t.value}
                  checked={current === t.value}
                  disabled={busy}
                  aria-label={t.label}
                  onChange={() => choose(t.value)}
                />
                {t.icon}
              </label>
            ))}
          </div>
          <button type="button" className="btn ps-choose" disabled={busy} onClick={() => file.current?.click()}>
            <Icon icon={ImagePlus} size={ICON.sm} />
            {project.logo.length > 0 ? "Choose another image…" : "Choose image…"}
          </button>
          <input
            ref={file}
            type="file"
            accept={LOGO_ACCEPT}
            hidden
            aria-label="Logo image"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              void picked(f);
            }}
          />
        </div>
      </div>
      <p className="quiet ps-under" id={`${id}-help`}>
        Beside the name everywhere in Aven. An image (PNG, JPEG, SVG, WebP) is scaled to 128 px and kept by Aven on this project's machine,
        not in the repository.
      </p>
      {error ? (
        <p className="form-error ps-under" role="alert">
          Could not change the logo: {error}
        </p>
      ) : null}
    </>
  );
}

/** Default base branch: a select of the main checkout's local branches; a change saves at once. */
function BaseBranchField({ store, project }: { store: Store; project: Project }) {
  const [branches, setBranches] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  useEffect(() => {
    let live = true;
    store.listBranches(project.id).then(
      (b) => live && setBranches(b),
      (e: unknown) => live && (setBranches([]), setError(`Could not list branches: ${describeError(e)}`)),
    );
    return () => {
      live = false;
    };
  }, [store, project.id]);
  const options = branches && branches.length > 0 ? (branches.includes(project.defaultBaseBranch) ? branches : [project.defaultBaseBranch, ...branches]) : [project.defaultBaseBranch];
  const save = async (b: string) => {
    if (b === project.defaultBaseBranch) return;
    setBusy(true);
    setError(null);
    try {
      await store.updateProject(project.id, { defaultBaseBranch: b });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="setting">
        <label htmlFor={`${id}-base`}>Default base branch</label>
        <select
          id={`${id}-base`}
          className="machine-select mono"
          value={project.defaultBaseBranch}
          disabled={!branches || busy}
          aria-describedby={`${id}-help`}
          onChange={(e) => void save(e.target.value)}
        >
          {options.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </div>
      <p className="quiet ps-under" id={`${id}-help`}>
        {branches ? "New worktrees start from this branch when no base is given." : "Reading the branches…"}
      </p>
      {error ? (
        <p className="form-error ps-under" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
