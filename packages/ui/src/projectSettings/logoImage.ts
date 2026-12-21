/** The side of the square PNG a chosen logo becomes before it goes to the daemon (which keeps at most 128). */
export const LOGO_PX = 128;
/** Larger files are refused before they are read. */
export const LOGO_MAX_FILE = 4 * 1024 * 1024;
export const LOGO_ACCEPT = "image/png,image/jpeg,image/svg+xml,image/webp,image/gif";

/**
 * Turns an image file the user picked (PNG, JPEG, SVG, WebP, GIF) into a square PNG of LOGO_PX: drawn whole,
 * centred on a transparent square, so a wide logo is not cropped. An SVG is rasterized here, in an <img>
 * (no scripts run there), so the daemon never stores or serves SVG.
 */
export async function rasterizeLogo(file: Blob): Promise<Uint8Array> {
  if (file.size > LOGO_MAX_FILE) throw new Error("The image is larger than 4 MB.");
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("The file could not be read."));
    r.readAsDataURL(file);
  });
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  try {
    await img.decode();
  } catch {
    throw new Error("That file is not an image Aven can read (PNG, JPEG, SVG, WebP or GIF).");
  }
  const w = img.naturalWidth || LOGO_PX;
  const h = img.naturalHeight || LOGO_PX;
  const scale = Math.min(LOGO_PX / w, LOGO_PX / h);
  const dw = Math.max(1, Math.round(w * scale));
  const dh = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement("canvas");
  canvas.width = LOGO_PX;
  canvas.height = LOGO_PX;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This window cannot draw images.");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, Math.floor((LOGO_PX - dw) / 2), Math.floor((LOGO_PX - dh) / 2), dw, dh);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The image could not be converted.");
  return new Uint8Array(await blob.arrayBuffer());
}
