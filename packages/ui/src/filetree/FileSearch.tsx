import { CaseSensitive, ChevronRight, FileSearch as FileSearchIcon, ListFilter, Regex, TextSearch, WholeWord } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { AvenClient, ContentMatch, FoundFile } from "@aven/protocol";
import { describeError } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import { listKeys } from "../primitives/focus.js";
import { SearchInput } from "../primitives/SearchInput.js";
import { ErrorState } from "../primitives/States.js";
import { fileIcon } from "./fileIcons.js";

export type SearchMode = "name" | "text";

export interface SearchOpen {
  preview: boolean;
  focus: boolean;
  line?: number;
  column?: number;
  length?: number;
  /** An HTML file's source, not the page in the browser (the tree's Edit source). */
  source?: boolean;
}

/** Matches asked of the daemon; the panel says when it stopped there. */
export const CONTENT_LIMIT = 2000;
const NAME_LIMIT = 100;

/**
 * The search box at the top of the Files tab: file names (fuzzy, ranked
 * by the daemon, instant) or file contents (streamed, grouped by file).
 * The parent owns the query and mode, and shows the tree while the query
 * is empty.
 */
export function FileSearch({
  client,
  root,
  mode,
  onMode,
  query,
  onQuery,
  inputRef,
  onOpen,
}: {
  client: AvenClient;
  root: string;
  mode: SearchMode;
  onMode: (m: SearchMode) => void;
  query: string;
  onQuery: (q: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  /** path is absolute. */
  onOpen: (path: string, how: SearchOpen) => void;
}) {
  const [caseSensitive, setCase] = useState(false);
  const [wholeWord, setWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [filters, setFilters] = useState(false);
  const [include, setInclude] = useState("");
  const [exclude, setExclude] = useState("");
  const listId = useId();
  const results = useRef<HTMLDivElement>(null);
  const abs = (rel: string) => `${root}/${rel}`;

  const names = useNameSearch(client, root, mode === "name" ? query : "");
  const text = useTextSearch(client, root, mode === "text" ? query : "", { caseSensitive, wholeWord, regex, include, exclude });
  // The highlight is the picked file's path for the query it was picked in,
  // and the row index is worked out from it on every render: a new query
  // starts at the top, and the same query's results arriving again (a stream,
  // a refresh) keep the pick, so Enter opens what the user chose. No effect
  // resets it, so a key pressed as results land is never undone.
  const [pick, setPick] = useState<{ query: string; path: string } | null>(null);
  const picked = pick && pick.query === query ? names.files.findIndex((f) => f.path === pick.path) : -1;
  const active = picked >= 0 ? picked : 0;
  const setActive = (i: number) => {
    const f = names.files[i];
    if (f) setPick({ query, path: f.path });
  };

  const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (mode === "name" && names.files.length > 0) {
      const n = names.files.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((active + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const f = names.files[active];
        if (f) onOpen(abs(f.path), { preview: false, focus: true });
      }
    } else if (mode === "text" && e.key === "ArrowDown") {
      const first = results.current?.querySelector<HTMLElement>("[data-result]");
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (mode === "text" && e.key === "Enter") {
      const m = text.groups[0]?.matches[0];
      if (m) {
        e.preventDefault();
        onOpen(abs(m.path), matchOpen(m));
      }
    }
  };

  const toggle = (label: string, icon: typeof CaseSensitive, on: boolean, set: (v: boolean) => void) => (
    <IconButton icon={icon} label={label} iconSize={ICON.md} aria-pressed={on} className={`search-toggle ${on ? "on" : ""}`} onClick={() => set(!on)} />
  );

  return (
    <div className="file-search">
      <div className="search-row">
        <SearchInput
          ref={inputRef}
          value={query}
          onChange={onQuery}
          label={mode === "name" ? "Search file names" : "Search in files"}
          placeholder={mode === "name" ? "Go to file…" : "Search text…"}
          spellCheck={false}
          autoComplete="off"
          onKeyDown={onInputKey}
          role={mode === "name" ? "combobox" : undefined}
          aria-expanded={mode === "name" ? names.files.length > 0 : undefined}
          aria-controls={mode === "name" ? listId : undefined}
          aria-activedescendant={mode === "name" && names.files[active] ? `${listId}-${active}` : undefined}
          aria-keyshortcuts={mode === "name" ? "Control+P Meta+P" : "Control+Shift+F Meta+Shift+F"}
          className="grow"
        />
      </div>
      <div className="search-row search-opts">
        <div className="seg search-mode" role="group" aria-label="Search">
          <IconButton icon={FileSearchIcon} iconSize={ICON.md} label="Names" aria-pressed={mode === "name"} onClick={() => onMode("name")} />
          <IconButton icon={TextSearch} iconSize={ICON.md} label="Text" aria-pressed={mode === "text"} onClick={() => onMode("text")} />
        </div>
        {mode === "text" ? (
          <>
            <span className="grow" />
            {toggle("Match case", CaseSensitive, caseSensitive, setCase)}
            {toggle("Whole word", WholeWord, wholeWord, setWord)}
            {toggle("Regular expression", Regex, regex, setRegex)}
            {toggle("Files to include or exclude", ListFilter, filters || Boolean(include || exclude), setFilters)}
          </>
        ) : null}
      </div>
      {mode === "text" && (filters || include || exclude) ? (
        <div className="search-globs">
          <input className="input mono" aria-label="Files to include" placeholder="Include, e.g. *.ts, src/**" value={include} onChange={(e) => setInclude(e.target.value)} spellCheck={false} />
          <input className="input mono" aria-label="Files to exclude" placeholder="Exclude, e.g. *.test.ts, gen" value={exclude} onChange={(e) => setExclude(e.target.value)} spellCheck={false} />
        </div>
      ) : null}

      {query.trim() ? (
        <div className="search-results" ref={results}>
          {mode === "name" ? (
            names.error ? (
              <ErrorState className="pad" message={names.error} />
            ) : (
              <>
                <p className="search-summary quiet" role="status">
                  {names.busy && names.files.length === 0 ? "Searching…" : names.files.length === 0 ? "No matching files." : `${names.files.length}${names.truncated ? "+" : ""} files`}
                </p>
                <ul className="name-results" role="listbox" id={listId} aria-label="Matching files">
                  {names.files.map((f, i) => (
                    <li
                      key={f.path}
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === active}
                      className={`name-result ${i === active ? "active" : ""}`}
                      title={f.path}
                      onMouseMove={() => i !== active && setActive(i)}
                      onClick={(e) => e.detail < 2 && onOpen(abs(f.path), { preview: true, focus: false })}
                      onDoubleClick={() => onOpen(abs(f.path), { preview: false, focus: true })}
                    >
                      <span className="file-icon" aria-hidden>
                        <Icon icon={fileIcon(baseOf(f.path))} />
                      </span>
                      <NameMatch file={f} />
                    </li>
                  ))}
                </ul>
              </>
            )
          ) : text.error ? (
            <ErrorState className="pad" message={text.error} />
          ) : (
            <>
              <p className="search-summary quiet" role="status">
                {summary(text)}
              </p>
              <div className="text-results" onKeyDown={(e) => listKeys(e, "[data-result]")}>
                {text.groups.map((g) => (
                  <FileGroup key={g.path} path={g.path} matches={g.matches} onOpen={(m, how) => onOpen(abs(m.path), how)} />
                ))}
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function summary(t: TextSearch): string {
  const n = t.count;
  const files = t.groups.length;
  const found = `${n} ${n === 1 ? "result" : "results"} in ${files} ${files === 1 ? "file" : "files"}`;
  if (t.busy) return n === 0 ? "Searching…" : `${found}, searching…`;
  if (n === 0) return "No results.";
  if (t.timedOut) return `${found}. Stopped after the time limit.`;
  if (t.truncated) return `${found}. Stopped at ${n} results: narrow the search.`;
  return found;
}

function baseOf(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

/** Where a content match opens: its line, with the first match selected. */
function matchOpen(m: ContentMatch, preview = true): SearchOpen {
  const r = m.ranges[0];
  return { preview, focus: true, line: m.line, column: m.column, length: r ? r.end - r.start : 0 };
}

/** A path with its fuzzy-matched characters marked: the base name first, then its folder. */
function NameMatch({ file }: { file: FoundFile }) {
  const cut = file.path.lastIndexOf("/") + 1;
  const pos = new Set(file.positions);
  const marked = (from: number, to: number) => {
    const out: ReactNode[] = [];
    let run = "";
    let on = false;
    const flush = (i: number) => {
      if (run) out.push(on ? <mark key={i}>{run}</mark> : run);
      run = "";
    };
    for (let i = from; i < to; i++) {
      const hit = pos.has(i);
      if (hit !== on) {
        flush(i);
        on = hit;
      }
      run += file.path[i];
    }
    flush(to);
    return out;
  };
  return (
    <span className="name-match">
      <span className="name-base">{marked(cut, file.path.length)}</span>
      {cut > 0 ? <span className="name-dir muted">{marked(0, cut - 1)}</span> : null}
    </span>
  );
}

function FileGroup({ path, matches, onOpen }: { path: string; matches: ContentMatch[]; onOpen: (m: ContentMatch, how: SearchOpen) => void }) {
  const [open, setOpen] = useState(true);
  const cut = path.lastIndexOf("/");
  return (
    <section className="text-group" aria-label={`${path}, ${matches.length} ${matches.length === 1 ? "result" : "results"}`}>
      <button type="button" className="text-file" data-result aria-expanded={open} title={path} onClick={() => setOpen((o) => !o)}>
        <span className={`tree-caret ${open ? "open" : ""}`} aria-hidden>
          <Icon icon={ChevronRight} size={ICON.sm} />
        </span>
        <span className="file-icon" aria-hidden>
          <Icon icon={fileIcon(baseOf(path))} />
        </span>
        <span className="name-match">
          <span className="name-base">{path.slice(cut + 1)}</span>
          {cut > 0 ? <span className="name-dir muted">{path.slice(0, cut)}</span> : null}
        </span>
        <span className="text-count">{matches.length}</span>
      </button>
      {open ? (
        <ul className="text-lines">
          {matches.map((m) => (
            <li key={`${m.line}:${m.column}`}>
              <button
                type="button"
                className="text-line"
                data-result
                onClick={(e) => e.detail < 2 && onOpen(m, matchOpen(m))}
                onDoubleClick={() => onOpen(m, matchOpen(m, false))}
              >
                <span className="text-lno" aria-label={`line ${m.line}`}>
                  {m.line}
                </span>
                <span className="text-snippet mono">
                  <Snippet m={m} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/** Characters of context kept before the first match: the panel is narrow, the match must show. */
const SNIPPET_LEAD = 12;

function Snippet({ m }: { m: ContentMatch }) {
  const first = m.ranges[0]?.start ?? 0;
  const cut = first > SNIPPET_LEAD + 4 ? first - SNIPPET_LEAD : 0;
  const out: ReactNode[] = cut > 0 ? ["…"] : [];
  let at = cut;
  for (const [i, r] of m.ranges.entries()) {
    if (r.start < at) continue;
    if (r.start > at) out.push(m.preview.slice(at, r.start));
    out.push(<mark key={i}>{m.preview.slice(r.start, r.end)}</mark>);
    at = r.end;
  }
  out.push(m.preview.slice(at));
  return <>{out}</>;
}

// --- searches ---

interface NameSearch {
  files: FoundFile[];
  truncated: boolean;
  busy: boolean;
  error: string | null;
}

/** File names for q, asked again on every change; the previous request is cancelled. */
function useNameSearch(client: AvenClient, root: string, q: string): NameSearch {
  const [s, setS] = useState<NameSearch>({ files: [], truncated: false, busy: false, error: null });
  useEffect(() => {
    if (!q.trim()) return setS({ files: [], truncated: false, busy: false, error: null });
    const ctl = new AbortController();
    setS((x) => ({ ...x, busy: true, error: null }));
    const t = setTimeout(() => {
      client.findFiles({ root, query: q, limit: NAME_LIMIT }, ctl.signal).then(
        (r) => !ctl.signal.aborted && setS({ files: r.files, truncated: r.truncated, busy: false, error: null }),
        (e: unknown) => !ctl.signal.aborted && setS({ files: [], truncated: false, busy: false, error: describeError(e) }),
      );
    }, 30);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [client, root, q]);
  return s;
}

interface TextSearch {
  groups: { path: string; matches: ContentMatch[] }[];
  count: number;
  busy: boolean;
  truncated: boolean;
  timedOut: boolean;
  error: string | null;
}

interface TextOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
}

const globs = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Content matches for q, streamed; a new query or option cancels the running search. */
function useTextSearch(client: AvenClient, root: string, q: string, o: TextOptions): TextSearch {
  const empty: TextSearch = { groups: [], count: 0, busy: false, truncated: false, timedOut: false, error: null };
  const [s, setS] = useState<TextSearch>(empty);
  const key = useMemo(() => JSON.stringify(o), [o.caseSensitive, o.wholeWord, o.regex, o.include, o.exclude]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!q) return setS(empty);
    let live = true;
    const byPath = new Map<string, ContentMatch[]>();
    let count = 0;
    let sub: ReturnType<AvenClient["searchContent"]> | null = null;
    setS((x) => ({ ...x, busy: true, error: null }));
    const t = setTimeout(() => {
      const first = { current: true };
      sub = client.searchContent(
        { root, query: q, caseSensitive: o.caseSensitive, wholeWord: o.wholeWord, regex: o.regex, include: globs(o.include), exclude: globs(o.exclude), limit: CONTENT_LIMIT },
        (b) => {
          if (!live) return;
          for (const m of b.matches) {
            const list = byPath.get(m.path);
            if (list) list.push(m);
            else byPath.set(m.path, [m]);
          }
          count += b.matches.length;
          // The first batch replaces the previous query's results; later ones add to it.
          first.current = false;
          setS({
            groups: [...byPath].map(([path, matches]) => ({ path, matches })),
            count,
            busy: !b.done,
            truncated: b.truncated,
            timedOut: b.timedOut,
            error: null,
          });
        },
      );
      sub.done.then(
        () => live && setS((x) => ({ ...x, busy: false, ...(first.current ? { groups: [], count: 0 } : {}) })),
        (e: unknown) => live && setS({ ...empty, error: describeError(e) }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
      sub?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, root, q, key]);
  return s;
}
