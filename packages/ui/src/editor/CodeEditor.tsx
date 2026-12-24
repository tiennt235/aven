// Loaded lazily (React.lazy) so Monaco stays out of the main bundle.
import { useEffect, useRef } from "react";
import "./monacoImports.js";
import * as monaco from "monaco-editor/editor/editor.api.js";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import type { CodeEditorProps } from "./types.js";
import { getThemeState, onThemeChange } from "../theme/engine.js";

// Only the core editor worker: language services are not bundled (see monacoImports.ts).
(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

const dark = () => getThemeState().applied.scheme === "dark";

/** Monaco bound to one file's text. The parent owns the text; Mod+S calls onSave. */
export default function CodeEditor({ path, value, language, onChange, onSave, reveal, autoFocus = true }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const cb = useRef({ onChange, onSave });
  cb.current = { onChange, onSave };

  useEffect(() => {
    const model = monaco.editor.createModel(value, language, monaco.Uri.file(path));
    const ed = monaco.editor.create(host.current!, {
      model,
      theme: dark() ? "vs-dark" : "vs",
      automaticLayout: true,
      fontFamily: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace',
      fontSize: 13,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderWhitespace: "selection",
      tabSize: 2,
    });
    editor.current = ed;
    const sub = model.onDidChangeContent(() => cb.current.onChange(model.getValue()));
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => cb.current.onSave());
    const untheme = onThemeChange(() => monaco.editor.setTheme(dark() ? "vs-dark" : "vs"));
    if (autoFocus) ed.focus();
    return () => {
      untheme();
      sub.dispose();
      ed.dispose();
      model.dispose();
      editor.current = null;
    };
    // One editor per file: the parent keys this component by path.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Text replaced from outside (reload after a conflict).
  useEffect(() => {
    const m = editor.current?.getModel();
    if (m && m.getValue() !== value) m.setValue(value);
  }, [value]);

  // A search match: cursor on it, selected, centred.
  useEffect(() => {
    const ed = editor.current;
    if (!ed || !reveal) return;
    const { line, column, length, markTo } = reveal;
    if (markTo) {
      const last = ed.getModel()?.getLineCount() ?? 0;
      // The file is shorter now: nothing to point at.
      if (line > last) return;
      const range = new monaco.Range(line, 1, Math.min(Math.max(line, markTo), last), 1);
      ed.setPosition({ lineNumber: line, column });
      ed.revealRangeInCenter(range);
      const mark = ed.createDecorationsCollection([{ range, options: { isWholeLine: true, className: "code-line-mark" } }]);
      const subs = [ed.onMouseDown(() => mark.clear()), ed.onKeyDown(() => mark.clear()), ed.onDidChangeModelContent(() => mark.clear())];
      return () => {
        mark.clear();
        for (const s of subs) s.dispose();
      };
    }
    ed.setSelection(new monaco.Range(line, column, line, column + length));
    ed.revealRangeInCenterIfOutsideViewport(new monaco.Range(line, column, line, column + length));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.seq]);

  return <div className="code-editor" ref={host} />;
}
