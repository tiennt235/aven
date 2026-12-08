import { useMemo, useState } from "react";
import { GraphCanvas } from "./GraphCanvas.js";
import { buildGraph, graphSummary, localGraph, type GraphOptions, type NoteData } from "./model.js";
import "./graph.css";

export interface LocalGraphProps {
  notes: readonly NoteData[];
  /**
   * Node id to centre on: noteId(path) for a note, or projectId(name) for a
   * project (turn options.showSources on so project nodes exist).
   */
  center: string;
  options?: Partial<GraphOptions>;
  /** Steps out from the centre; the control lets the user pick 1 or 2. */
  defaultDepth?: 1 | 2;
  /** A dot was clicked (null: empty space). */
  onSelect?: (id: string | null) => void;
  className?: string;
}

/** The neighbourhood of one note (or project), depth 1 or 2, like Obsidian's local graph. */
export function LocalGraph({ notes, center, options, defaultDepth = 1, onSelect, className = "" }: LocalGraphProps) {
  const [depth, setDepth] = useState<1 | 2>(defaultDepth);
  const full = useMemo(() => buildGraph(notes, options), [notes, options]);
  const g = useMemo(() => localGraph(full, center, depth), [full, center, depth]);
  return (
    <div className={`kg-local ${className}`.trim()}>
      <div className="kg-local-head">
        <span className="kn-label">Local graph</span>
        <div className="kg-seg" role="group" aria-label="Depth">
          {([1, 2] as const).map((d) => (
            <button key={d} type="button" className="kg-seg-btn" aria-pressed={depth === d} onClick={() => setDepth(d)}>
              {d === 1 ? "1 step" : "2 steps"}
            </button>
          ))}
        </div>
      </div>
      {g.nodes.length > 1 ? (
        <GraphCanvas
          key={center}
          graph={g}
          label={graphSummary(g).replace(/^Knowledge graph/, "Local graph").replace(" The list view has the same notes.", "")}
          selected={center}
          centre={center}
          onSelect={(id) => onSelect?.(id)}
        />
      ) : (
        <p className="quiet">No links {depth === 1 ? "to or from this note" : "within two steps"}.</p>
      )}
    </div>
  );
}
