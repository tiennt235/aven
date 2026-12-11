import type { AvenClient, FileEntry, Transfer } from "@aven/protocol";
import { browserDownload, imageMime, joinPath, readWhole, uploadFile } from "./files.js";
import type { Store } from "./store.js";

/** What the Files views need from the app: machines, transfers, host capabilities. */
export interface FileEnv {
  /** The host ("") and every connected machine, with the client to reach it. */
  machines: { id: string; label: string; client: AvenClient | null }[];
  label(machineId: string): string;
  client(machineId: string): AvenClient | null;
  /** Host store: transfers go through the host daemon. */
  host: Store;
  /** Desktop only: the host path of a file dropped from the OS. */
  hostPathForFile?: ((f: File) => string | null) | undefined;
  /** Desktop only: open or show a file of the host (machine "") with the system. */
  hostFiles?: HostFiles | undefined;
  /** Opens a web link from a rendered document (markdown, Word) outside the app. */
  openLink?: ((url: string) => void) | undefined;
}

/** The desktop shell's way to hand a host file to the OS (Electron shell). */
export interface HostFiles {
  /** Opens the file with its default app; resolves "" when it opened, else why not. Programs are refused. */
  open(path: string): Promise<string>;
  /** Shows the file in Finder, Explorer or the file manager. */
  reveal(path: string): void;
}

/** Drag payload for a file or folder dragged out of a Files view. */
export interface DragPayload {
  machine: string;
  path: string;
  name: string;
  dir: boolean;
}

export const DRAG_TYPE = "application/x-aven-path";

export function setDragPayload(dt: DataTransfer, p: DragPayload): void {
  dt.setData(DRAG_TYPE, JSON.stringify(p));
  dt.setData("text/plain", p.path);
  dt.effectAllowed = "copy";
}

/** True while dragging something a Files view or machine can take (data is hidden until drop). */
export function acceptsDrag(dt: DataTransfer): boolean {
  const types = [...dt.types];
  return types.includes(DRAG_TYPE) || types.includes("Files");
}

export function getDragPayload(dt: DataTransfer): DragPayload | null {
  try {
    const raw = dt.getData(DRAG_TYPE);
    return raw ? (JSON.parse(raw) as DragPayload) : null;
  } catch {
    return null;
  }
}

/** Copies a dragged path into dstDir on dstMachine via a host transfer. Returns false for a no-op drop. */
/** Starts copying p into dstDir; null when that would copy it onto itself. */
export async function transferInto(env: FileEnv, p: DragPayload, dstMachine: string, dstDir: string): Promise<Transfer | null> {
  const dst = joinPath(dstDir, p.name);
  if (p.machine === dstMachine && (dst === p.path || dstDir === p.path)) return null;
  return env.host.startTransfer(p.machine, p.path, dstMachine, dst);
}

/**
 * Files dropped from the OS onto a folder of a machine. On the desktop the
 * host has their paths, so the host daemon copies them (host → machine).
 * Without host paths (web, mobile) each file is uploaded from the browser
 * in chunks with writeFile.
 */
export async function dropOsFiles(
  env: FileEnv,
  files: File[],
  machine: string,
  dir: string,
  onUpload: (name: string, done: number, total: number) => void,
): Promise<void> {
  for (const f of files) {
    const hostPath = env.hostPathForFile?.(f) || null;
    const dst = joinPath(dir, f.name);
    if (hostPath) {
      await env.host.startTransfer("", hostPath, machine, dst);
      continue;
    }
    const c = env.client(machine);
    if (!c) throw new Error(`${env.label(machine)} is not connected`);
    onUpload(f.name, 0, f.size);
    await uploadFile(c, f, dst, (done, total) => onUpload(f.name, done, total));
  }
}

/**
 * Download: a remote file on the desktop is copied to the host's
 * ~/Downloads by the host daemon; otherwise (host file, or web/mobile)
 * the bytes go through the browser's download.
 */
export async function downloadEntry(env: FileEnv, machine: string, e: FileEntry): Promise<string> {
  if (machine && env.hostPathForFile) {
    await env.host.startTransfer(machine, e.path, "", `~/Downloads/${e.name}`);
    return `Copying to ~/Downloads/${e.name}`;
  }
  const c = env.client(machine);
  if (!c) throw new Error(`${env.label(machine)} is not connected`);
  browserDownload(e.name, await readWhole(c, e.path), imageMime(e.path) ?? undefined);
  return `Downloaded ${e.name}`;
}
