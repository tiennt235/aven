import { useEffect, useState } from "react";
import type { AvenClient } from "@aven/protocol";
import { describeError } from "../errors.js";

/** An image the composer holds before sending: its bytes for attach_chat_image and a preview URL. */
export interface Attachment {
  id: number;
  name: string;
  data: Uint8Array;
  url: string;
}

/** The long edge an attached image is cut to, and the size past which it is re-encoded as JPEG. */
export const MAX_EDGE = 2000;
export const MAX_BYTES = 5 << 20;
/** The daemon refuses more than 8 images per message. */
export const MAX_IMAGES = 8;

const ACCEPTED = /^image\/(png|jpeg|gif|webp)$/;

/**
 * Readies a pasted, dropped or picked image for the agent: cut to a 2000px long edge and under ~5 MB (PNG kept when
 * it fits, else JPEG), in the renderer; the bytes then go to the daemon through the client (the preload bridge on
 * desktop). An image already within bounds is sent as it is (a GIF keeps its frames). Throws for other files.
 */
export async function prepareImage(file: Blob, name = "image"): Promise<Attachment> {
  if (!ACCEPTED.test(file.type)) throw new Error(`${name} is not a PNG, JPEG, GIF or WebP image`);
  let blob: Blob = file;
  const bitmap = typeof createImageBitmap === "function" ? await createImageBitmap(file).catch(() => null) : null;
  if (bitmap) {
    const long = Math.max(bitmap.width, bitmap.height);
    if (long > MAX_EDGE || file.size > MAX_BYTES) {
      const scale = Math.min(1, MAX_EDGE / long);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const encode = (type: string, q?: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
      const png = await encode("image/png");
      blob = png && png.size <= MAX_BYTES ? png : ((await encode("image/jpeg", 0.88)) ?? file);
    }
    bitmap.close();
  }
  if (blob.size > MAX_BYTES * 1.6) throw new Error(`${name} is ${(blob.size / (1 << 20)).toFixed(1)} MB; the limit is 8 MB`);
  const data = new Uint8Array(await blob.arrayBuffer());
  return { id: Math.random(), name, data, url: URL.createObjectURL(blob) };
}

/** Image files among a paste's or a drop's items. */
export function imageFiles(list: DataTransfer | null): File[] {
  if (!list) return [];
  return [...list.files].filter((f) => ACCEPTED.test(f.type));
}

// Fetched images, by client (one per machine) and agent/index/part: object URLs live for the window.
const cache = new WeakMap<AvenClient, Map<string, Promise<string>>>();

function fetchImage(client: AvenClient, agentId: string, index: number, part: number): Promise<string> {
  let m = cache.get(client);
  if (!m) cache.set(client, (m = new Map()));
  const key = `${agentId}/${index}/${part}`;
  let p = m.get(key);
  if (!p) {
    p = client.readChatImage(agentId, index, part).then((img) => URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mediaType })));
    p.catch(() => m.delete(key));
    m.set(key, p);
  }
  return p;
}

/** A message's image as an object URL, fetched on first use (read_chat_image). */
export function useChatImage(client: AvenClient | null, agentId: string, index: number, part: number) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client) return;
    let live = true;
    fetchImage(client, agentId, index, part).then(
      (u) => live && setUrl(u),
      (e: unknown) => live && setError(describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [client, agentId, index, part]);
  return { url, error };
}
