import { ExternalLink, X } from "lucide-react";
import { useEffect, useState } from "react";
import { describeError } from "../../errors.js";
import { MarkdownPreview, stripFrontmatter } from "../MarkdownPreview.js";
import { Icon } from "../../icons.js";
import { IconButton } from "../../primitives/IconButton.js";
import { LocalGraph } from "./LocalGraph.js";
import { basename, neighbours, noteId, type Graph, type GraphNode, type GraphOptions, type NoteData } from "./model.js";

const KIND_NAMES: Record<GraphNode["kind"], string> = {
  note: "Note",
  tag: "Tag",
  project: "Project",
  source: "Source",
  ghost: "Unresolved link",
};

/**
 * The selected node beside the graph. A note shows its title, path, tags,
 * source, links out and in, its local graph and (on the host's desktop app)
 * "Open in Obsidian". Other nodes list the notes attached to them.
 */
export function NoteDetail({
  node,
  graph,
  notes,
  options,
  incoming,
  onSelect,
  onOpenNote,
  readNote,
  onClose,
}: {
  node: GraphNode;
  graph: Graph;
  notes: readonly NoteData[];
  options: GraphOptions;
  incoming: Map<string, string[]>;
  onSelect: (id: string | null) => void;
  /** Opens the note in Obsidian; absent where the host's Obsidian is out of reach (web, phone). */
  onOpenNote?: ((path: string) => void) | undefined;
  /** Reads a note's markdown, for the preview; absent: no preview. */
  readNote?: ((path: string) => Promise<string>) | undefined;
  onClose: () => void;
}) {
  const byPath = new Map(notes.map((n) => [n.path, n]));
  const linkList = (paths: readonly string[], label: string) => (
    <section className="kg-detail-section" aria-label={label}>
      <h3 className="kn-label">
        {label} <span className="kg-count">{paths.length}</span>
      </h3>
      {paths.length ? (
        <ul className="kg-links">
          {paths.map((p) => (
            <li key={p}>
              <button type="button" className="kg-link" onClick={() => onSelect(noteId(p))}>
                {byPath.get(p)?.title || basename(p)}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="quiet">None</p>
      )}
    </section>
  );

  const n = node.note;
  return (
    <aside className="kg-detail" aria-label={`${KIND_NAMES[node.kind]}: ${node.label}`}>
      <div className="kg-detail-head">
        <div className="kg-detail-title">
          <span className="kg-kind">{KIND_NAMES[node.kind]}</span>
          <h2>{node.label}</h2>
        </div>
        <IconButton icon={X} label="Close details" onClick={onClose} />
      </div>
      {n ? (
        <>
          <p className="kg-path mono">{n.path}</p>
          {readNote ? <NotePreview key={n.path} path={n.path} read={readNote} /> : null}
          {onOpenNote ? (
            <div>
              <button type="button" className="btn small-btn" onClick={() => onOpenNote(n.path)}>
                <Icon icon={ExternalLink} size={14} />
                Open in Obsidian
              </button>
            </div>
          ) : null}
          <dl className="kg-facts">
            {n.kind ? (
              <>
                <dt>Kind</dt>
                <dd>{n.kind}</dd>
              </>
            ) : null}
            {n.project ? (
              <>
                <dt>Project</dt>
                <dd>{n.project}</dd>
              </>
            ) : null}
            {n.source ? (
              <>
                <dt>Source</dt>
                <dd>{n.source}</dd>
              </>
            ) : null}
            {n.tags.length ? (
              <>
                <dt>Tags</dt>
                <dd className="kg-tags">
                  {n.tags.map((t) => (
                    <span key={t} className="tag">
                      #{t}
                    </span>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
          {linkList(n.links, "Links out")}
          {linkList(incoming.get(n.path) ?? [], "Links in")}
          {n.unresolvedLinks.length ? (
            <section className="kg-detail-section" aria-label="Unresolved links">
              <h3 className="kn-label">
                Unresolved <span className="kg-count">{n.unresolvedLinks.length}</span>
              </h3>
              <ul className="kg-links">
                {n.unresolvedLinks.map((u) => (
                  <li key={u} className="muted">
                    [[{u}]]
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <LocalGraph key={node.id} notes={notes} center={node.id} options={options} onSelect={(id) => id && onSelect(id)} />
        </>
      ) : (
        linkList(
          [...neighbours(graph, node.id)].filter((id) => id.startsWith("n:")).map((id) => id.slice(2)),
          "Notes",
        )
      )}
    </aside>
  );
}

/** The note's text, rendered, in a box one screen high that scrolls. */
function NotePreview({ path, read }: { path: string; read: (path: string) => Promise<string> }) {
  const [text, setText] = useState<{ md?: string; error?: string }>({});
  useEffect(() => {
    let live = true;
    read(path).then(
      (md) => live && setText({ md }),
      (e) => live && setText({ error: describeError(e) }),
    );
    return () => {
      live = false;
    };
  }, [path, read]);
  if (text.error) return <p className="quiet kg-preview-note">Could not read the note: {text.error}</p>;
  if (text.md === undefined) return <p className="quiet kg-preview-note">Reading the note…</p>;
  const body = stripFrontmatter(text.md);
  return (
    <section className="kg-preview" aria-label="Note text" tabIndex={0}>
      {body.trim() ? <MarkdownPreview markdown={body} /> : <p className="quiet">The note has no text.</p>}
    </section>
  );
}
