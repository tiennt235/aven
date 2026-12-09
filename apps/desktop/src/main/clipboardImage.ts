/** The part of Electron's clipboard the terminal's image paste uses (a fake in tests). */
export interface ImageClipboard {
  has(mimetype: string): Promise<boolean>;
  read(): Promise<Array<{ readonly types: string[]; getType(type: string): Promise<unknown> }>>;
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** Whether the clipboard holds an image (a screenshot, a copied picture), without reading it. */
export async function clipboardHasImage(c: ImageClipboard): Promise<boolean> {
  for (const t of IMAGE_TYPES) if (await c.has(t).catch(() => false)) return true;
  return false;
}

/**
 * The clipboard's image as bytes, or null when it has none. PNG when the
 * clipboard offers it (screenshots do); the system clipboard converts
 * bitmaps to image/png, so another type is the exception.
 */
export async function clipboardImagePng(c: ImageClipboard): Promise<Uint8Array | null> {
  for (const item of await c.read().catch(() => [])) {
    const type = IMAGE_TYPES.find((t) => item.types.includes(t));
    if (!type) continue;
    const blob = await item.getType(type).catch(() => null);
    if (!(blob instanceof Blob) || blob.size === 0) continue;
    return new Uint8Array(await blob.arrayBuffer());
  }
  return null;
}
