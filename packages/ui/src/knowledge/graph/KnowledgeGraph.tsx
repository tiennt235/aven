import { Maximize, Minus, Plus, SlidersHorizontal } from "lucide-react";
import { ExportCanvas } from "./ExportCanvas.js";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AvenClient, Vault } from "@aven/protocol";
import { describeError } from "../../errors.js";
import { Icon, ICON } from "../../icons.js";
import { IconButton } from "../../primitives/IconButton.js";
import { Popover } from "../../primitives/Popover.js";
import { SearchInput } from "../../primitives/SearchInput.js";
import { EmptyState, ErrorState, LoadingState } from "../../primitives/States.js";
import { panelProps, Tabs } from "../../primitives/Tabs.js";
import { GraphCanvas, type GraphCanvasHandle } from "./GraphCanvas.js";
import { GraphList } from "./GraphList.js";
import { NoteDetail } from "./NoteDetail.js";
import {
  backlinks,
  buildGraph,
  DEFAULT_OPTIONS,
  filterValues,
  graphSummary,
  obsidianUrl,
  searchGraph,
  sparseLinks,
  type GraphOptions,
  type NoteData,
} from "./model.js";
import "./graph.css";

export type GraphClient = Pick<AvenClient, "listVaults" | "getVaultGraph"> & Partial<Pick<AvenClient, "exportGraphCanvas" | "readFile">>;

export interface KnowledgeGraphProps {
  client: GraphClient;
  /** Picks this project's default vault first. */
  projectId?: string | undefined;
  /**
   * Opens a URL outside Aven (desktop: the main process's open-external).
   * Give it only where the host's Obsidian is reachable, i.e. the desktop
   * app on the host; without it "Open in Obsidian" is hidden.
   */
  openExternal?: ((url: string) => void) | undefined;
}

type Load<T> = { state: "loading" } | { state: "error"; error: string } | { state: "ready"; value: T };

/**
 * The vault as a graph, like Obsidian's graph view: notes as dots sized by
 * links, wikilinks as lines; search, filters, optional tag, source and
 * unresolved nodes; a list view of the same data; details of the selected
 * note with its local graph.
 */
export function KnowledgeGraph({ client, projectId, openExternal }: KnowledgeGraphProps) {
  const [vaults, setVaults] = useState<Load<Vault[]>>({ state: "loading" });
  const [vaultId, setVaultId] = useState("");
  const [notes, setNotes] = useState<Load<NoteData[]>>({ state: "loading" });
  const [reload, setReload] = useState(0);
  const [options, setOptions] = useState<GraphOptions>(DEFAULT_OPTIONS);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"graph" | "list">("graph");
  const [selected, setSelected] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const canvas = useRef<GraphCanvasHandle>(null);
  // Tags follow the vault (on when it has few links) until the user sets them.
  const tagsSet = useRef(false);

  useEffect(() => {
    let live = true;
    setVaults({ state: "loading" });
    client.listVaults().then(
      (list) => {
        if (!live) return;
        setVaults({ state: "ready", value: list });
        const preferred = list.find((v) => projectId && v.defaultForProjectIds.includes(projectId)) ?? list[0];
        setVaultId((id) => (list.some((v) => v.id === id) ? id : (preferred?.id ?? "")));
      },
      (e) => live && setVaults({ state: "error", error: describeError(e) }),
    );
    return () => {
      live = false;
    };
  }, [client, projectId, reload]);

  useEffect(() => {
    if (!vaultId) return;
    let live = true;
    setNotes({ state: "loading" });
    setSelected(null);
    client.getVaultGraph(vaultId).then(
      (n) => {
        if (!live) return;
        setNotes({ state: "ready", value: n });
        if (!tagsSet.current) setOptions((o) => ({ ...o, showTags: sparseLinks(n) }));
      },
      (e) => live && setNotes({ state: "error", error: describeError(e) }),
    );
    return () => {
      live = false;
    };
  }, [client, vaultId, reload]);

  const all = notes.state === "ready" ? notes.value : EMPTY;
  const graph = useMemo(() => buildGraph(all, options), [all, options]);
  // Unfiltered, to show a note a detail link leads to outside the filters.
  const whole = useMemo(() => buildGraph(all, { ...options, project: "", tag: "", kind: "" }), [all, options]);
  const values = useMemo(() => filterValues(all), [all]);
  const incoming = useMemo(() => backlinks(all), [all]);
  const matchIds = useMemo(() => searchGraph(graph, query), [graph, query]);
  const matches = useMemo(() => new Set(matchIds), [matchIds]);
  const label = useMemo(() => graphSummary(graph), [graph]);
  const vault = vaults.state === "ready" ? vaults.value.find((v) => v.id === vaultId) : undefined;
  const vaultPath = vault?.path;
  const reader = useMemo(
    () => (client.readFile && vaultPath ? (path: string) => readNote(client as Required<Pick<GraphClient, "readFile">>, vaultPath, path) : undefined),
    [client, vaultPath],
  );
  const selectedNode = selected ? (graph.byId.get(selected) ?? whole.byId.get(selected)) : undefined;

  const select = (id: string | null) => {
    setSelected(id);
    if (id && mode === "graph") canvas.current?.centerOn(id);
  };
  /** Project, tag and kind filters in use; the Show toggles are views, named by the legend. */
  const active = [options.project, options.tag, options.kind].filter(Boolean).length;
  const set = <K extends keyof GraphOptions>(k: K, v: GraphOptions[K]) => setOptions((o) => ({ ...o, [k]: v }));

  if (vaults.state === "loading") return <LoadingState label="Loading vaults…" />;
  if (vaults.state === "error") return <ErrorState message={`Could not list vaults: ${vaults.error}`} onRetry={() => setReload((n) => n + 1)} />;
  if (vaults.value.length === 0)
    return (
      <EmptyState title="No vault connected">
        <p>Connect a vault in Settings → Knowledge to see its notes and links as a graph.</p>
      </EmptyState>
    );

  const openNote = openExternal && vault ? (path: string) => openExternal(obsidianUrl(vault.path, path)) : undefined;

  return (
    <div className="kg">
      <div className="kg-toolbar">
        <SearchInput
          className="kg-search"
          label="Search notes"
          placeholder="Search notes"
          value={query}
          onChange={setQuery}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matchIds[0]) {
              e.preventDefault();
              select(matchIds[0]);
            }
          }}
        />
        {query.trim() ? (
          <span className="kg-matches" role="status">
            {matchIds.length === 1 ? "1 match" : `${matchIds.length} matches`}
          </span>
        ) : null}
        {vaults.value.length > 1 ? (
          <select className="input kg-select" aria-label="Vault" value={vaultId} onChange={(e) => setVaultId(e.target.value)}>
            {vaults.value.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        ) : null}
        <Popover
          className="kg-filters"
          buttonClassName={`btn small-btn${active ? " on" : ""}`}
          label={active ? `Filters, ${active} on` : "Filters"}
          open={filtersOpen}
          onOpenChange={setFiltersOpen}
          placement="down"
          trigger={
            <>
              <Icon icon={SlidersHorizontal} size={ICON.sm} />
              Filters
              {active ? (
                <span className="badge count" aria-hidden>
                  {active}
                </span>
              ) : null}
            </>
          }
        >
          <div className="kg-filter-panel">
            <Filter label="Project" all="All projects" values={values.projects} value={options.project} onChange={(v) => set("project", v)} />
            <Filter label="Tag" all="All tags" values={values.tags} value={options.tag} onChange={(v) => set("tag", v)} format={(t) => `#${t}`} />
            <Filter label="Kind" all="All kinds" values={values.kinds} value={options.kind} onChange={(v) => set("kind", v)} />
            <fieldset className="kg-toggles">
              <legend className="kn-label">Show</legend>
              <Toggle
                label="Tags"
                checked={options.showTags}
                onChange={(v) => {
                  tagsSet.current = true;
                  set("showTags", v);
                }}
              />
              <Toggle label="Sources" checked={options.showSources} onChange={(v) => set("showSources", v)} />
              <Toggle label="Unresolved" checked={options.showUnresolved} onChange={(v) => set("showUnresolved", v)} />
            </fieldset>
            {active ? (
              <button type="button" className="btn small-btn ghost kg-filter-clear" onClick={() => setOptions((o) => ({ ...o, project: "", tag: "", kind: "" }))}>
                Clear filters
              </button>
            ) : null}
          </div>
        </Popover>
        <span className="kg-grow" />
        {client.exportGraphCanvas && vault && graph.nodes.some((n) => n.kind === "note") ? (
          <ExportCanvas
            client={client as Pick<AvenClient, "exportGraphCanvas">}
            vault={vault}
            positions={() =>
              canvas.current?.notePositions() ??
              // The list view has no layout: the shown notes on a grid.
              graph.nodes
                .filter((n) => n.kind === "note" && n.note)
                .map((n, i, all) => {
                  const cols = Math.ceil(Math.sqrt(all.length));
                  return { path: n.note!.path, x: i % cols, y: Math.floor(i / cols) };
                })
            }
            onOpen={openExternal ? (path) => openExternal(obsidianUrl(vault.path, path)) : undefined}
          />
        ) : null}
        <Tabs
          className="kg-mode"
          label="View"
          idPrefix="kg-mode"
          value={mode}
          onChange={setMode}
          items={[
            { id: "graph", label: "Graph" },
            { id: "list", label: "List" },
          ]}
        />
      </div>

      <div className={`kg-body${selectedNode ? " with-detail" : ""}`}>
        <div className="kg-main" {...panelProps("kg-mode", mode)} tabIndex={-1}>
          {notes.state === "loading" ? (
            <LoadingState label="Reading the vault…" className="centered" />
          ) : notes.state === "error" ? (
            <ErrorState message={`Could not read ${vault?.name ?? "the vault"}: ${notes.error}`} onRetry={() => setReload((n) => n + 1)} className="centered" />
          ) : all.length === 0 ? (
            <EmptyState title={`${vault?.name ?? "This vault"} has no notes yet`} className="centered">
              <p>Distill a transcript or terminal output into notes, or add Markdown files to the vault.</p>
            </EmptyState>
          ) : mode === "graph" ? (
            <>
              <GraphCanvas ref={canvas} graph={graph} label={label} selected={selected} onSelect={setSelected} matches={matches} />
              <div className="kg-zoom">
                <IconButton icon={Plus} label="Zoom in" onClick={() => canvas.current?.zoomBy(1.25)} />
                <IconButton icon={Minus} label="Zoom out" onClick={() => canvas.current?.zoomBy(0.8)} />
                <IconButton icon={Maximize} label="Fit to view" onClick={() => canvas.current?.fit()} />
              </div>
              <Legend options={options} />
            </>
          ) : (
            <GraphList graph={graph} matches={matches} query={query} selected={selected} onSelect={select} incoming={incoming} />
          )}
        </div>
        {selectedNode ? (
          <NoteDetail
            node={selectedNode}
            graph={whole}
            notes={all}
            options={options}
            incoming={incoming}
            onSelect={select}
            onOpenNote={openNote}
            readNote={reader}
            onClose={() => setSelected(null)}
          />
        ) : null}
      </div>
    </div>
  );
}

const EMPTY: NoteData[] = [];

function Filter({
  label,
  all,
  values,
  value,
  onChange,
  format = (v) => v,
}: {
  label: string;
  all: string;
  values: string[];
  value: string;
  onChange: (v: string) => void;
  format?: (v: string) => string;
}) {
  if (!values.length) return null;
  return (
    <label className="kn-field">
      <span className="kn-label">{label}</span>
      <select className="input kg-select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{all}</option>
        {values.map((v) => (
          <option key={v} value={v}>
            {format(v)}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The first 64 KB of a note, from the host's working copy of the vault. */
async function readNote(client: Required<Pick<GraphClient, "readFile">>, vaultPath: string, path: string): Promise<string> {
  const chunk = await client.readFile({ path: `${vaultPath.replace(/\/+$/, "")}/${path}`, length: 64 * 1024 });
  return new TextDecoder().decode(chunk.data);
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="kn-check kg-toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

/** What the shapes and lines mean, for the kinds on screen. */
function Legend({ options }: { options: GraphOptions }) {
  return (
    <ul className="kg-legend" aria-label="Legend">
      <li>
        <span className="kg-key dot" aria-hidden /> Note
      </li>
      <li>
        <span className="kg-key line" aria-hidden /> Link
      </li>
      {options.showTags ? (
        <li>
          <span className="kg-key ring" aria-hidden /> <span className="kg-key line dotted" aria-hidden /> Tag
        </li>
      ) : null}
      {options.showSources ? (
        <li>
          <span className="kg-key square" aria-hidden /> <span className="kg-key diamond" aria-hidden /> <span className="kg-key line dashed" aria-hidden /> Project, source
        </li>
      ) : null}
      {options.showUnresolved ? (
        <li>
          <span className="kg-key ring faint" aria-hidden /> Unresolved
        </li>
      ) : null}
    </ul>
  );
}
