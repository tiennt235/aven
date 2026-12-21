import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { File as FileIcon, Folder } from "lucide-react";
import type { AvenClient, ChatCommandInfo, FoundFile } from "@aven/protocol";
import { Icon } from "../icons.js";
import { describeError } from "../errors.js";
import { commandText, fileQuery, fileRows, filterCommands, insertFile, pathParts, slashQuery, sourceLabel, type FileRow } from "./composer.js";

/** The wait after a keystroke before the daemon is asked for files. */
const FIND_DELAY_MS = 120;

type Open = { kind: "slash"; query: string } | { kind: "file"; at: { start: number; query: string } };

/**
 * The composer's "/" and "@" menus (docs/chat.md "The composer"): "/" at the start lists the agent's slash commands
 * (list_chat_commands, fetched once a chat), "@" anywhere lists the worktree's files and folders (find_files under
 * the agent's folder). Up/Down move, Enter or Tab picks, Escape closes until the word changes; a pick puts "/name "
 * or "@path " in the text. The textarea keeps focus (aria-activedescendant).
 */
export function useComposerMenus({
  client,
  agentId,
  root,
  text,
  caret,
  enabled,
  setText,
}: {
  client: AvenClient | null;
  agentId: string;
  /** The agent's working folder, for "@". */
  root: string;
  text: string;
  caret: number;
  enabled: boolean;
  setText: (text: string, caret: number) => void;
}) {
  const id = useId();
  const [commands, setCommands] = useState<ChatCommandInfo[] | null>(null);
  const [commandsError, setCommandsError] = useState<string | null>(null);
  const [found, setFound] = useState<{ query: string; files: FoundFile[] } | null>(null);
  const [finding, setFinding] = useState(false);
  const [active, setActive] = useState(0);
  // Escape closes a menu until the word it was for changes.
  const [closedFor, setClosedFor] = useState<string | null>(null);

  const on = enabled && caret >= 0;
  const slash = on ? slashQuery(text, caret) : null;
  const file = on && slash === null ? fileQuery(text, caret) : null;
  const open: Open | null = slash !== null ? { kind: "slash", query: slash } : file ? { kind: "file", at: file } : null;
  const key = open ? (open.kind === "slash" ? `/${open.query}` : `@${open.at.start}:${open.at.query}`) : null;
  const shown = open && key !== closedFor ? open : null;

  // Commands: once per chat, when "/" is first typed (or Send needs their kinds first).
  const asked = useRef<Promise<ChatCommandInfo[]> | null>(null);
  const loadCommands = (): Promise<ChatCommandInfo[]> => {
    if (!client) return Promise.resolve([]);
    asked.current ??= client.listChatCommands(agentId).then(
      (c) => {
        setCommands(c.commands);
        return c.commands;
      },
      (e: unknown) => {
        setCommandsError(describeError(e));
        setCommands([]);
        return [];
      },
    );
    return asked.current;
  };
  const wantCommands = shown?.kind === "slash" || text.startsWith("/");
  useEffect(() => {
    if (wantCommands) void loadCommands();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, agentId, wantCommands]);

  // Files: asked again as the query changes, the last answer kept until the next arrives.
  const fileQ = shown?.kind === "file" ? shown.at.query : null;
  useEffect(() => {
    if (!client || fileQ === null || !root) return;
    const ctl = new AbortController();
    setFinding(true);
    const t = setTimeout(() => {
      client.findFiles({ root, query: fileQ.replace(/\/$/, ""), limit: 40 }, ctl.signal).then(
        (r) => {
          if (ctl.signal.aborted) return;
          setFound({ query: fileQ, files: r.files });
          setFinding(false);
        },
        () => !ctl.signal.aborted && setFinding(false),
      );
    }, FIND_DELAY_MS);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [client, root, fileQ]);

  const rows = useMemo((): (ChatCommandInfo | FileRow)[] => {
    if (!shown) return [];
    if (shown.kind === "slash") return filterCommands(commands ?? [], shown.query);
    return found ? fileRows(found.files, shown.at.query) : [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, closedFor, commands, found]);

  useEffect(() => setActive(0), [key]);
  const index = Math.min(active, Math.max(0, rows.length - 1));
  const loading = shown?.kind === "slash" ? commands === null : shown?.kind === "file" ? finding && !found : false;
  const visible = Boolean(shown) && (rows.length > 0 || loading || (shown?.kind === "slash" && Boolean(commandsError)));

  const pick = (i: number) => {
    const row = rows[i];
    if (!row || !shown) return;
    if (shown.kind === "slash") {
      const t = commandText(row as ChatCommandInfo);
      const rest = text.slice(caret).replace(/^\S*/, "");
      const next = t + rest.replace(/^\s+/, "");
      setText(next, t.length);
    } else {
      const r = insertFile(text, shown.at, row as FileRow);
      setText(r.text, r.caret);
    }
  };

  /** Handles a key for an open menu; true when it did. */
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!visible || e.nativeEvent.isComposing) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!rows.length) return false;
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setActive((index + d + rows.length) % rows.length);
      return true;
    }
    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      if (!rows.length) return false;
      e.preventDefault();
      pick(index);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setClosedFor(key);
      return true;
    }
    return false;
  };

  const listId = `${id}-menu`;
  return {
    visible,
    onKey,
    /** The agent's commands, asked for once: Send reads their kind. */
    loadCommands,
    inputProps: {
      "aria-autocomplete": "list" as const,
      "aria-description": "Type / for commands, @ for files",
      "aria-controls": visible ? listId : undefined,
      "aria-activedescendant": visible && rows.length ? `${listId}-${index}` : undefined,
    },
    menu: visible && shown ? (
      <ComposerMenu
        id={listId}
        kind={shown.kind}
        rows={rows}
        active={index}
        loading={loading}
        error={shown.kind === "slash" ? commandsError : null}
        onPick={pick}
        onHover={setActive}
      />
    ) : null,
  };
}

/** The listbox over the composer: commands (name, description, source) or files (icon, name, folder). */
function ComposerMenu({
  id,
  kind,
  rows,
  active,
  loading,
  error,
  onPick,
  onHover,
}: {
  id: string;
  kind: "slash" | "file";
  rows: (ChatCommandInfo | FileRow)[];
  active: number;
  loading: boolean;
  error: string | null;
  onPick: (i: number) => void;
  onHover: (i: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>("[aria-selected='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [active]);
  return (
    <div ref={list} id={id} className="chat-menu" role="listbox" aria-label={kind === "slash" ? "Commands" : "Files"}>
      {rows.map((r, i) => {
        const common = {
          id: `${id}-${i}`,
          role: "option" as const,
          "aria-selected": i === active,
          className: `chat-menu-row ${kind === "slash" ? "cmd" : "file"}`,
          onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
          onMouseMove: () => i !== active && onHover(i),
          onClick: () => onPick(i),
        };
        if (kind === "slash") {
          const c = r as ChatCommandInfo;
          const src = sourceLabel(c.source);
          return (
            <div key={`${c.source}/${c.name}`} {...common}>
              <span className="chat-menu-name">/{c.name}</span>
              <span className="chat-menu-desc">{c.description}</span>
              {src ? <span className="chat-menu-src">{src}</span> : null}
            </div>
          );
        }
        const f = r as FileRow;
        const p = pathParts(f.path);
        return (
          <div key={`${f.dir ? "d" : "f"}/${f.path}`} {...common}>
            <Icon icon={f.dir ? Folder : FileIcon} size={14} />
            <span className="chat-menu-name">
              {p.name}
              {f.dir ? "/" : ""}
            </span>
            {p.dir ? <span className="chat-menu-desc">{p.dir}</span> : null}
          </div>
        );
      })}
      {loading && rows.length === 0 ? (
        <div className="chat-menu-note" role="presentation">
          {kind === "slash" ? "Loading commands…" : "Finding files…"}
        </div>
      ) : null}
      {error && rows.length === 0 ? (
        <div className="chat-menu-note" role="presentation">
          Could not list commands: {error}
        </div>
      ) : null}
    </div>
  );
}
