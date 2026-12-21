import { RemoteAccessSettings } from "./access/index.js";
import { AvenMark } from "./brand/AvenMark.js";
import type { PickDirectory } from "./forms.js";
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { InstantSettings } from "./instant/InstantSettings.js";
import { VaultSettings } from "./knowledge/index.js";
import { EmptyState, ErrorState } from "./primitives/States.js";
import { setSetting, useSettings, type CloseRunningTab } from "./settings.js";
import { ShortcutMap } from "./ShortcutMap.js";
import { StatusBarSettings } from "./statusbar/index.js";
import { TerminalSettings } from "./TerminalSettings.js";
import type { StoreState } from "./store.js";
import { AppearanceSettings } from "./theme/Appearance.js";
import { UpdatesSettings, type UpdatesHost, type UpdateView } from "./updates/index.js";

/**
 * App settings: remote access (host, local socket only), where agents'
 * URLs open, agents and their CLIs, and what the app is connected to.
 */
export function SettingsView({
  hostState,
  localClient,
  embeddedBrowser,
  onProfiles,
  agentClis,
  pickDirectory,
  assistant,
  telegram,
  projectsFolder,
  agentPermissions,
  liveUsage,
  jumpTo,
  updates,
  updateView,
  daemonWaiting,
}: {
  hostState: StoreState;
  /** This client talks to the host daemon over its local socket (desktop), not through remote access. */
  localClient: boolean;
  embeddedBrowser: boolean;
  onProfiles: () => void;
  /** Settings › Agents: each machine's agent CLIs, installed or not. */
  agentClis?: ReactNode;
  /** Native folder picker (desktop) for "Use a local folder" and the instant sessions' start folder. */
  pickDirectory?: PickDirectory | undefined;
  /** Settings › Assistant (the CLI, model and clearing conversations). */
  assistant?: ReactNode;
  /** Settings › Telegram: the bot of each machine's daemon (local socket only). */
  telegram?: ReactNode;
  /** Settings › Projects folder (where clones go, per machine). */
  projectsFolder?: ReactNode;
  /** Settings › Agents: skip permission prompts, per machine. */
  agentPermissions?: ReactNode;
  /** Settings › Status bar: live usage, per machine. */
  liveUsage?: ReactNode;
  /** Scroll to this section on open and when it changes (a link from the assistant or the palette; seq: again on each request). */
  jumpTo?: { section: string; seq: number } | undefined;
  /** The desktop shell's updater; web clients have none and show no Updates section. */
  updates?: UpdatesHost | undefined;
  updateView?: UpdateView | null;
  /** Settings › Updates: the old background service waiting for its sessions to end (desktop). */
  daemonWaiting?: ReactNode;
}) {
  const settings = useSettings();
  const info = hostState.info;
  const client = hostState.client;
  const all: (SettingsSection | null)[] = [
    {
      id: "appearance",
      title: "Appearance",
      body: <AppearanceSettings />,
    },
    {
      id: "remote-access",
      title: "Remote access",
      // RemoteAccessSettings brings its own heading.
      heading: !(localClient && client),
      body:
        localClient && client ? (
          <RemoteAccessSettings client={client} />
        ) : localClient ? (
          <EmptyState>Not connected to the daemon. Remote access settings appear once it is.</EmptyState>
        ) : (
          <p className="muted">
            This device reaches {info?.hostname ?? "the computer"} through remote access. Turning the listener on or off, pairing devices and
            revoking them only work on that computer itself (the daemon accepts these calls on its local socket only), so a paired device
            cannot widen its own access. Open Settings in the Aven desktop app there.
          </p>
        ),
    },
    telegram
      ? {
          id: "telegram",
          title: "Telegram",
          body: localClient ? (
            telegram
          ) : (
            <p className="muted">
              Setting up, pairing and removing a Telegram bot only work on {info?.hostname ?? "the computer"} itself (the daemon accepts these
              calls on its local socket only), so neither a paired device nor Telegram can change them. Open Settings in the Aven desktop app
              there.
            </p>
          ),
        }
      : null,
    updates
      ? {
          id: "updates",
          title: "Updates",
          body: (
            <>
              <UpdatesSettings host={updates} view={updateView ?? null} />
              {daemonWaiting}
            </>
          ),
        }
      : null,
    {
      id: "browser",
      title: "Browser",
      body: (
        <>
          <label className="setting">
            <span>Open URLs from agents in</span>
            <select className="machine-select" value={settings.openUrlsIn} onChange={(e) => setSetting("openUrlsIn", e.target.value as "system" | "aven")}>
              <option value="system">System browser</option>
              <option value="aven">Aven browser</option>
            </select>
          </label>
          <p className="quiet">
            System browser: your default browser on this device.{" "}
            {embeddedBrowser
              ? "Aven browser: the browser pane of the agent's worktree, with localhost URLs on remote machines forwarded first."
              : "Aven browser: this client has no embedded browser, so its tabs show a link to open."}{" "}
            Saved on this device.
          </p>
        </>
      ),
    },
    projectsFolder ? { id: "projects-folder", title: "Projects folder", body: projectsFolder } : null,
    {
      id: "terminal",
      title: "Terminal",
      body: (
        <>
          <TerminalSettings />
          <label className="setting close-running-setting">
            <span>When you close a running tab</span>
            <select className="machine-select" value={settings.closeRunningTab} onChange={(e) => setSetting("closeRunningTab", e.target.value as CloseRunningTab)}>
              <option value="ask">Ask</option>
              <option value="stop">Stop it</option>
              <option value="keep">Keep running in background</option>
            </select>
          </label>
          <p className="quiet">
            A worktree or instant-session tab whose shell or agent still runs. Ask: a dialog offers both choices. Stop it: the program ends. Keep
            running in background: the tab hides and the session keeps running; reopen it from Home, the palette or the strip's "N hidden"
            chip. Saved on this device.
          </p>
        </>
      ),
    },
    {
      id: "notifications",
      title: "Notifications",
      body: (
        <>
          <label className="setting setting-check">
            <input type="checkbox" checked={settings.notifyChildFinished} onChange={(e) => setSetting("notifyChildFinished", e.target.checked)} />
            <span>Notify when agent-opened sessions finish</span>
          </label>
          <p className="quiet">
            Sessions another agent opened (workers, helpers) always notify when they need input or fail. Off: their finished turns stay
            quiet, since the agent that opened them reads the result. Saved on this device.
          </p>
        </>
      ),
    },
    {
      id: "instant-sessions",
      title: "Instant sessions",
      body: <InstantSettings homeDir={info?.homeDir ?? ""} hostname={info?.hostname ?? ""} pickDirectory={pickDirectory} />,
    },
    {
      id: "status-bar",
      title: "Status bar",
      body: (
        <>
          <StatusBarSettings />
          {liveUsage}
        </>
      ),
    },
    {
      id: "knowledge",
      title: "Knowledge",
      body: client ? (
        <VaultSettings client={client} pickDirectory={pickDirectory} />
      ) : (
        <EmptyState>Not connected to the daemon. Vault settings appear once it is.</EmptyState>
      ),
    },
    {
      id: "agents",
      title: "Agents",
      body: (
        <>
          <p className="quiet">
            Agent templates (CLI, soul, prompt, skills, MCP servers, memory, permission) are kept as YAML in <code>~/.aven/profiles</code> on each machine
            and edited on the Agents page. Start one machine-wide from Agents, or in a worktree from its Start agent menu.
          </p>
          <button type="button" className="btn" onClick={onProfiles}>
            Edit agent templates
          </button>
          {agentPermissions}
          {agentClis}
        </>
      ),
    },
    assistant ? { id: "assistant", title: "Assistant", body: assistant } : null,
    { id: "keyboard-shortcuts", title: "Keyboard shortcuts", body: <ShortcutMap /> },
    {
      id: "about",
      title: "About",
      body: (
        <>
          <div className="about-brand">
            <AvenMark size={32} />
            <span className="about-name">Aven</span>
          </div>
          {info ? (
            <dl className="facts">
              <dt>Host</dt>
              <dd>{info.hostname}</dd>
              <dt>Daemon</dt>
              <dd>avend {info.version}</dd>
              <dt>Protocol</dt>
              <dd>{info.protocolVersion}</dd>
              <dt>Platform</dt>
              <dd>
                {info.os}/{info.arch}
              </dd>
              <dt>Connection</dt>
              <dd>{localClient ? "local socket" : "remote access"}</dd>
            </dl>
          ) : hostState.errors.info ? (
            <ErrorState message={hostState.errors.info} />
          ) : (
            <EmptyState>Not connected to the daemon.</EmptyState>
          )}
        </>
      ),
    },
  ];
  const sections = all.filter((x): x is SettingsSection => x !== null);
  return <SettingsPage sections={sections} jumpTo={jumpTo} />;
}

export type SettingsSection = {
  id: string;
  title: string;
  body: ReactNode;
  /** False when the body brings its own heading. */
  heading?: boolean;
};

const sectionId = (id: string) => `settings-${id}`;

/** The section under the top of the scroll area: the last one whose top has passed it (a short last section counts once the page is at its end). */
function currentSection(root: HTMLElement, ids: string[], clicked: string | null): string | null {
  const scroller = root.closest<HTMLElement>(".main");
  const top = (scroller?.getBoundingClientRect().top ?? 0) + 96;
  let cur: string | null = ids[0] ?? null;
  for (const id of ids) {
    const el = document.getElementById(sectionId(id));
    if (el && el.getBoundingClientRect().top <= top) cur = id;
  }
  if (scroller && scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    // At the end: the clicked section if it is on screen, else the last one.
    const el = clicked ? document.getElementById(sectionId(clicked)) : null;
    const r = el?.getBoundingClientRect();
    return r && r.top >= 0 && r.top < innerHeight ? clicked : (ids[ids.length - 1] ?? cur);
  }
  return cur;
}

const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * The Settings page: every section in one scroll, with a section index beside it on wide windows
 * (sticky, marks where you are) and a sticky "Section" jump menu above it on narrow ones (DESIGN.md › Settings index).
 */
export function SettingsPage({
  sections,
  jumpTo,
  label = "Settings sections",
  className = "",
}: {
  sections: SettingsSection[];
  jumpTo?: { section: string; seq: number } | undefined;
  /** The index's name. */
  label?: string;
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const clicked = useRef<string | null>(null);
  const ids = sections.map((s) => s.id);
  const key = ids.join(" ");
  const [active, setActive] = useState<string | null>(ids[0] ?? null);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const list = key.split(" ");
    let frame = 0;
    const update = () => {
      frame = 0;
      setActive(currentSection(el, list, clicked.current));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      if (frame) cancelAnimationFrame(frame);
    };
  }, [key]);
  const jump = (id: string) => {
    const el = document.getElementById(sectionId(id));
    if (!el) return;
    clicked.current = id;
    setActive(id);
    el.scrollIntoView?.({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
  };
  // Opened for one section (a link from the assistant or the palette, the usage panel's Live usage settings):
  // go there once it is on the page.
  useEffect(() => {
    if (jumpTo && ids.includes(jumpTo.section)) jump(jumpTo.section);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTo?.section, jumpTo?.seq]);
  const onLink = (e: MouseEvent<HTMLAnchorElement>, id: string) => {
    e.preventDefault();
    jump(id);
  };
  return (
    <div className={`page settings ${className}`} ref={root}>
      <div className="settings-layout">
        <nav className="settings-index" aria-label={label}>
          <ul>
            {sections.map((s) => (
              <li key={s.id}>
                <a href={`#${sectionId(s.id)}`} aria-current={active === s.id ? "location" : undefined} onClick={(e) => onLink(e, s.id)}>
                  {s.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <div className="settings-jump">
          <label>
            <span>Section</span>
            <select className="machine-select" value={active ?? ""} onChange={(e) => jump(e.target.value)}>
              {sections.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="settings-sections">
          {sections.map((s) => (
            <section key={s.id} id={sectionId(s.id)} className="panel" aria-label={s.title} tabIndex={-1}>
              {s.heading === false ? null : <h2>{s.title}</h2>}
              {s.body}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
