import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Download, FolderOpen, RotateCcw, Trash2, Upload } from "lucide-react";
import { IconButton } from "../primitives/IconButton.js";
import { Icon, ICON } from "../icons.js";
import type { Theme } from "./builtin.js";
import {
  allThemes,
  deleteUserTheme,
  exportCurrentTheme,
  openThemesFolder,
  saveThemeFile,
  schemeOf,
  setThemeChoice,
  useTheme,
  type ModeChoice,
} from "./engine.js";
import { ThemeSwatch } from "./ThemeSwatch.js";
import "./theme.css";

const modeText: Record<Theme["mode"], string> = { both: "Light and dark", light: "Light only", dark: "Dark only" };

/**
 * Settings › Appearance: theme cards, mode, accent, import/export and the
 * themes folder. Everything applies at once and is saved on this device.
 */
export function AppearanceSettings({ download = downloadFile }: { download?: (fileName: string, text: string) => void }) {
  const st = useTheme();
  const themes = allThemes(st);
  const current = st.applied.theme;
  const [notice, setNotice] = useState<{ bad: boolean; lines: string[] } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const modeName = useId();
  const accentId = useId();
  const single = current.mode !== "both";
  const userCurrent = st.user.find((u) => u.id === current.id);
  const broken = st.user.filter((u) => !u.theme);

  const pick = (t: Theme) => {
    setConfirmDelete(false);
    setNotice(null);
    setThemeChoice({ themeId: t.id });
  };
  /** Radio group keys: arrows move and select, like native radios. */
  const onGridKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = themes.findIndex((t) => t.id === current.id);
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const to = step ? (i + step + themes.length) % themes.length : e.key === "Home" ? 0 : e.key === "End" ? themes.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    pick(themes[to]!);
    requestAnimationFrame(() => grid.current?.querySelectorAll<HTMLElement>("[role=radio]")[to]?.focus());
  };

  const importFile = async (f: File) => {
    const r = await saveThemeFile(await f.text(), true);
    setNotice(r.ok ? { bad: false, lines: [`Imported and applied.`, ...r.warnings.map((w) => `Below AA: ${w}`)] } : { bad: true, lines: [`${f.name} is not a theme:`, ...r.errors] });
  };

  return (
    <div className="appearance">
      <div className="theme-grid" role="radiogroup" aria-label="Theme" ref={grid} onKeyDown={onGridKey}>
        {themes.map((t) => {
          const scheme = schemeOf(t, st.choice.mode, st.osDark);
          const on = t.id === current.id;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className={`theme-card ${on ? "on" : ""}`}
              onClick={() => pick(t)}
            >
              <ThemeSwatch variant={t[scheme]!} scheme={scheme} />
              <span className="theme-card-name">
                {t.name}
                {t.builtin ? null : <span className="tag">custom</span>}
              </span>
              <span className="theme-card-mode">{modeText[t.mode]}</span>
            </button>
          );
        })}
      </div>

      {broken.map((u) => (
        <div key={u.id} className="theme-broken" role="alert">
          <p>
            <span className="mono">{u.file}</span> is not loaded: {u.errors[0]}
            {u.errors.length > 1 ? ` (and ${u.errors.length - 1} more)` : ""}
          </p>
        </div>
      ))}

      <div className="appearance-rows">
        <div className="appearance-row" role="radiogroup" aria-labelledby={`${modeName}-l`}>
          <span id={`${modeName}-l`} className="appearance-label">
            Mode
          </span>
          <span className="segmented">
            {(["system", "light", "dark"] as ModeChoice[]).map((m) => (
              <label key={m} className={st.choice.mode === m ? "on" : ""}>
                <input type="radio" name={modeName} value={m} checked={st.choice.mode === m} disabled={single} onChange={() => setThemeChoice({ mode: m })} />
                {{ system: "System", light: "Light", dark: "Dark" }[m]}
              </label>
            ))}
          </span>
          {single ? <span className="quiet">{current.name} is {current.mode} only.</span> : null}
        </div>

        <div className="appearance-row">
          <label className="appearance-label" htmlFor={accentId}>
            Accent
          </label>
          <span className="accent-field">
            <input
              id={accentId}
              type="color"
              value={st.applied.variant["aven-accent"]}
              onChange={(e) => setThemeChoice({ accent: e.target.value })}
              aria-describedby={st.applied.accentNote ? `${accentId}-note` : undefined}
            />
            {st.choice.accent ? <span className="mono">{st.choice.accent}</span> : <span className="muted">Theme default</span>}
            {st.choice.accent ? (
              <IconButton icon={RotateCcw} iconSize={ICON.sm} label="Reset" onClick={() => setThemeChoice({ accent: null })} />
            ) : null}
          </span>
          {st.applied.accentNote ? (
            <span id={`${accentId}-note`} className="quiet">
              {st.applied.accentNote}
            </span>
          ) : null}
        </div>
      </div>

      {userCurrent?.warnings.length ? (
        <div className="theme-warnings">
          <p>
            {current.name} has {userCurrent.warnings.length} color {userCurrent.warnings.length === 1 ? "pair" : "pairs"} below WCAG AA:
          </p>
          <ul>
            {userCurrent.warnings.slice(0, 6).map((w) => (
              <li key={w} className="mono">
                {w}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="appearance-actions">
        <button type="button" className="btn" onClick={() => file.current?.click()}>
          <Icon icon={Upload} size={ICON.sm} />
          Import theme…
        </button>
        <input
          ref={file}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label="Theme file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void importFile(f);
          }}
        />
        <button
          type="button"
          className="btn"
          onClick={() => {
            const x = exportCurrentTheme();
            download(x.fileName, x.text);
          }}
        >
          <Icon icon={Download} size={ICON.sm} />
          Export current theme
        </button>
        {userCurrent ? (
          confirmDelete ? (
            <span className="confirm-inline" role="group" aria-label={`Delete ${current.name}`}>
              <span>Delete {current.name}?</span>
              <button
                type="button"
                className="btn danger small-btn"
                onClick={() => {
                  setConfirmDelete(false);
                  void deleteUserTheme(current.id);
                }}
              >
                Delete
              </button>
              <button type="button" className="btn ghost small-btn" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </span>
          ) : (
            <button type="button" className="btn ghost" onClick={() => setConfirmDelete(true)}>
              <Icon icon={Trash2} size={ICON.sm} />
              Delete {current.name}
            </button>
          )
        ) : null}
      </div>
      {notice ? (
        <div className={notice.bad ? "form-error theme-notice" : "quiet theme-notice"} role={notice.bad ? "alert" : "status"}>
          {notice.lines.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
        </div>
      ) : null}

      <p className="quiet appearance-help">
        {st.folder ? (
          <>
            Theme files live in <span className="mono">{st.folder}</span>
            {st.canOpenFolder ? (
              <>
                {" "}
                <button type="button" className="link" onClick={openThemesFolder}>
                  <Icon icon={FolderOpen} size={ICON.sm} /> Open folder
                </button>
              </>
            ) : null}
            . Any agent can write one there (format in docs/themes.md) and it loads at once; or ask Aven (Cmd/Ctrl+J) to "make it look like Solarized".
          </>
        ) : (
          <>Themes and this choice are saved in this browser. Import a theme file (format in docs/themes.md), or ask Aven (Cmd/Ctrl+J) to make one.</>
        )}
      </p>
    </div>
  );
}

function downloadFile(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
