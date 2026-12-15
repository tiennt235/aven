import { RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { ICON, Icon } from "./icons.js";
import { fontSuggestions } from "./fonts.js";
import { defaultSettings, resetToDefaults, setSetting, useSettings, type TerminalContrast, type TerminalFontWeight, type TerminalGpu } from "./settings.js";
import { clampFontSize, clampLineHeight, FONT_SIZE_MAX, FONT_SIZE_MIN, LINE_HEIGHT_MAX, LINE_HEIGHT_MIN } from "./terminalGrid.js";
import { redrawTerminals } from "./terminalRedraw.js";
import { webglUnavailable } from "./webgl.js";

const weights: { value: TerminalFontWeight; label: string }[] = [
  { value: "300", label: "Light (300)" },
  { value: "normal", label: "Regular (400)" },
  { value: "500", label: "Medium (500)" },
  { value: "600", label: "Semibold (600)" },
  { value: "bold", label: "Bold (700)" },
  { value: "800", label: "Extra bold (800)" },
];

/** What "Reset to defaults" puts back. */
const RESET_KEYS = [
  "terminalFontFamily",
  "terminalFontSize",
  "terminalFontWeight",
  "terminalFontWeightBold",
  "terminalLineHeight",
  "terminalMinimumContrast",
  "terminalLigatures",
  "terminalGpu",
  "terminalPasteImages",
  "terminalProgramCopy",
] as const;

/** Settings › Terminal: font, size, weights, line height, ligatures, renderer. Saved on this device; open terminals follow. */
export function TerminalSettings() {
  const s = useSettings();
  const d = defaultSettings();
  const [family, setFamily] = useState(s.terminalFontFamily);
  useEffect(() => setFamily(s.terminalFontFamily), [s.terminalFontFamily]);
  const id = useId();
  const weightLabel = (w: TerminalFontWeight) => weights.find((x) => x.value === w)?.label ?? w;
  /** The default this display gets, beside the fields whose default depends on it. */
  const hint = (key: string, text: string) => (
    <span id={`${id}-${key}`} className="setting-default">
      Default: {text} on this display
    </span>
  );
  const gpuProblem = s.terminalGpu === "off" ? null : webglUnavailable(s.terminalGpu === "on");
  return (
    <div className="term-settings">
      <label className="setting">
        <span>Font family</span>
        <input
          className="input mono term-font"
          list="terminal-font-suggestions"
          placeholder="Native monospace of this system"
          value={family}
          onChange={(e) => setFamily(e.target.value)}
          onBlur={() => setSetting("terminalFontFamily", family.trim())}
          onKeyDown={(e) => e.key === "Enter" && setSetting("terminalFontFamily", family.trim())}
        />
        <datalist id="terminal-font-suggestions">
          {fontSuggestions().map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </label>
      <div className="setting">
        <label htmlFor={`${id}-size`}>Font size</label>
        <input
          id={`${id}-size`}
          aria-describedby={`${id}-size-default`}
          className="input narrow term-num"
          type="number"
          min={FONT_SIZE_MIN}
          max={FONT_SIZE_MAX}
          step={0.5}
          value={s.terminalFontSize}
          onChange={(e) => e.target.value && setSetting("terminalFontSize", clampFontSize(Number(e.target.value), d.terminalFontSize))}
        />
        {hint("size-default", String(d.terminalFontSize))}
      </div>
      <div className="setting">
        <label htmlFor={`${id}-weight`}>Font weight</label>
        <select
          id={`${id}-weight`}
          aria-describedby={`${id}-weight-default`}
          className="machine-select"
          value={s.terminalFontWeight}
          onChange={(e) => setSetting("terminalFontWeight", e.target.value as TerminalFontWeight)}
        >
          {weights.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
        {hint("weight-default", weightLabel(d.terminalFontWeight))}
      </div>
      <div className="setting">
        <label htmlFor={`${id}-bold`}>Bold weight</label>
        <select
          id={`${id}-bold`}
          aria-describedby={`${id}-bold-default`}
          className="machine-select"
          value={s.terminalFontWeightBold}
          onChange={(e) => setSetting("terminalFontWeightBold", e.target.value as TerminalFontWeight)}
        >
          {weights.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
        {hint("bold-default", weightLabel(d.terminalFontWeightBold))}
      </div>
      <div className="setting">
        <label htmlFor={`${id}-line`}>Line height</label>
        <input
          id={`${id}-line`}
          aria-describedby={`${id}-line-default`}
          className="input narrow term-num"
          type="number"
          min={LINE_HEIGHT_MIN}
          max={LINE_HEIGHT_MAX}
          step={0.05}
          value={s.terminalLineHeight}
          onChange={(e) => e.target.value && setSetting("terminalLineHeight", clampLineHeight(Number(e.target.value)))}
        />
        {hint("line-default", String(d.terminalLineHeight))}
      </div>
      <label className="setting">
        <span>Minimum contrast</span>
        <select
          className="machine-select"
          value={String(s.terminalMinimumContrast)}
          title="Text whose color is too close to its background is lightened or darkened until it reaches this ratio"
          onChange={(e) => setSetting("terminalMinimumContrast", Number(e.target.value) as TerminalContrast)}
        >
          <option value="1">Off (colors as the program draws them)</option>
          <option value="4.5">4.5:1 (WCAG AA)</option>
          <option value="7">7:1 (WCAG AAA)</option>
        </select>
      </label>
      <label className="setting">
        <span>GPU renderer</span>
        <select className="machine-select" value={s.terminalGpu} onChange={(e) => setSetting("terminalGpu", e.target.value as TerminalGpu)}>
          <option value="auto">Auto (hardware GPU)</option>
          <option value="on">On (also software GPU)</option>
          <option value="off">Off (DOM renderer)</option>
        </select>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={s.terminalLigatures} onChange={(e) => setSetting("terminalLigatures", e.target.checked)} />
        <span>Ligatures (fonts that have them, such as Fira Code; WebGL renderer only)</span>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={s.terminalPasteImages} onChange={(e) => setSetting("terminalPasteImages", e.target.checked)} />
        <span>Paste images as file paths (uploads pasted images and dropped files to the terminal's machine)</span>
      </label>
      <label className="setting setting-check">
        <input type="checkbox" checked={s.terminalProgramCopy} onChange={(e) => setSetting("terminalProgramCopy", e.target.checked)} />
        <span>Let programs copy to the clipboard (Claude Code's mouse selection, vim or tmux over SSH; they can never read it)</span>
      </label>
      {gpuProblem ? (
        <div className="term-renderer">
          <p className="quiet">
            Terminals use the DOM renderer here:{" "}
            {gpuProblem.startsWith("software renderer")
              ? "this system draws WebGL on the CPU, which is slower than the DOM renderer. Choose On to use it anyway."
              : "WebGL is not available on this system."}
          </p>
          <details className="setting-details">
            <summary>Details</summary>
            <p className="mono">{gpuProblem}</p>
          </details>
        </div>
      ) : null}
      <p className="quiet">
        Size, weight and line height follow the display until you change them: a 1x monitor gets Medium text and Extra bold where the font has them.
        Line height 1 keeps box drawing seamless with the DOM renderer; the GPU renderer draws borders to fill the line. Minimum contrast keeps dim hints, such as Claude Code's grey text,
        readable on every theme. Empty font family uses this system's monospace face, then the bundled JetBrains Mono. Saved on this device;
        open terminals follow.
      </p>
      <div className="setting-actions">
        <button
          type="button"
          className="btn"
          onClick={() => resetToDefaults(RESET_KEYS)}
        >
          <Icon icon={RotateCcw} size={ICON.sm} />
          Reset to defaults
        </button>
        <button type="button" className="btn" onClick={() => redrawTerminals()}>
          <Icon icon={RefreshCw} size={ICON.sm} />
          Redraw terminals
        </button>
      </div>
      <p className="quiet">Text in a terminal looks broken? Redraw repaints every open terminal (also Terminal: Redraw in the command palette).</p>
    </div>
  );
}
