import type { FileEnv } from "./fileEnv.js";
import { FilePane } from "./FilePane.js";
import { FileViewer } from "./FileViewer.js";

export interface PaneState {
  machine: string;
  path: string;
}

export interface FilesState {
  /** One pane, or two side by side (drag between them to copy). */
  panes: PaneState[];
  open: { machine: string; path: string } | null;
}

/** Directory panes plus the open file. State lives in the App so it survives view switches. */
export function FilesView({ env, files, onChange }: { env: FileEnv; files: FilesState; onChange: (f: FilesState) => void }) {
  const setPane = (i: number, p: Partial<PaneState>) => onChange({ ...files, panes: files.panes.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  const two = files.panes.length > 1;
  return (
    <div className={`files-view ${two ? "split" : ""} ${files.open ? "with-viewer" : ""}`}>
      {files.panes.map((p, i) => (
        <FilePane
          key={i}
          env={env}
          machine={p.machine}
          path={p.path}
          openPath={files.open?.machine === p.machine ? files.open.path : null}
          onNavigate={(path) => setPane(i, { path })}
          onMachine={(machine) => setPane(i, { machine, path: "~" })}
          onOpen={(e) => onChange({ ...files, open: { machine: p.machine, path: e.path } })}
          onSplit={!two ? () => onChange({ ...files, panes: [...files.panes, { ...p }] }) : undefined}
          onClosePane={two ? () => onChange({ ...files, panes: files.panes.filter((_, j) => j !== i) }) : undefined}
        />
      ))}
      {files.open ? (
        <FileViewer
          key={`${files.open.machine}:${files.open.path}`}
          env={env}
          machine={files.open.machine}
          path={files.open.path}
          onClose={() => onChange({ ...files, open: null })}
        />
      ) : null}
    </div>
  );
}
