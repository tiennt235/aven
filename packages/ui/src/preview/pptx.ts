import { unzipSync } from "fflate";

export interface SlideImage {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface SlideOutline {
  n: number;
  title: string;
  /** Text paragraphs other than the title, in shape order. */
  text: string[];
  notes: string[];
  images: SlideImage[];
}

/** Images bigger than this are left out of the outline; members bigger than MAX_MEMBER are not unpacked. */
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_MEMBER = 32 * 1024 * 1024;

const imageMimes: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml" };

function resolve(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

function relsPath(p: string): string {
  const i = p.lastIndexOf("/");
  return `${p.slice(0, i)}/_rels/${p.slice(i + 1)}.rels`;
}

const byLocal = (root: Element | Document, name: string) => [...root.getElementsByTagNameNS("*", name)];

/**
 * The outline of a PowerPoint file (pptx, pptm): per slide in show order,
 * the title, the other text, the speaker notes and the pictures. Read
 * from the OOXML zip; layout, themes, charts and macros are not read.
 * Throws on a file that is not a pptx zip.
 */
export function pptxOutline(data: Uint8Array): SlideOutline[] {
  const files = unzipSync(data, {
    filter: (f) => f.originalSize <= MAX_MEMBER && (f.name.endsWith(".xml") || f.name.endsWith(".rels") || f.name.startsWith("ppt/media/")),
  });
  const dec = new TextDecoder();
  const xml = (p: string): Document | null => {
    const b = files[p];
    if (!b) return null;
    const d = new DOMParser().parseFromString(dec.decode(b), "application/xml");
    return d.getElementsByTagName("parsererror").length > 0 ? null : d;
  };
  const rels = (p: string): Map<string, { type: string; target: string }> => {
    const m = new Map<string, { type: string; target: string }>();
    const d = xml(relsPath(p));
    for (const r of d ? byLocal(d, "Relationship") : []) {
      if (r.getAttribute("TargetMode") === "External") continue;
      m.set(r.getAttribute("Id") ?? "", { type: r.getAttribute("Type") ?? "", target: resolve(p, r.getAttribute("Target") ?? "") });
    }
    return m;
  };
  const pres = xml("ppt/presentation.xml");
  if (!pres) throw new Error("no ppt/presentation.xml: not a PowerPoint file");
  const presRels = rels("ppt/presentation.xml");
  const slides = byLocal(pres, "sldId")
    .map((s) => presRels.get(s.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ?? s.getAttribute("r:id") ?? "")?.target)
    .filter((t): t is string => Boolean(t));

  const paragraphs = (shape: Element) =>
    byLocal(shape, "p")
      .map((p) => byLocal(p, "t").map((t) => t.textContent ?? "").join(""))
      .map((t) => t.trim())
      .filter(Boolean);
  const placeholder = (shape: Element) => byLocal(shape, "ph")[0]?.getAttribute("type") ?? (byLocal(shape, "ph")[0] ? "body" : "");

  return slides.map((path, i) => {
    const d = xml(path);
    const out: SlideOutline = { n: i + 1, title: "", text: [], notes: [], images: [] };
    if (!d) return out;
    for (const sp of byLocal(d, "sp")) {
      const ph = placeholder(sp);
      const ps = paragraphs(sp);
      if ((ph === "title" || ph === "ctrTitle") && !out.title) out.title = ps.join(" ");
      else if (ph !== "sldNum" && ph !== "dt" && ph !== "ftr") out.text.push(...ps);
    }
    // Tables and other frames carry text too.
    for (const gf of byLocal(d, "graphicFrame")) out.text.push(...paragraphs(gf));
    const r = rels(path);
    for (const { type, target } of r.values()) {
      if (type.endsWith("/notesSlide")) {
        const n = xml(target);
        for (const sp of n ? byLocal(n, "sp") : []) if (placeholder(sp) === "body") out.notes.push(...paragraphs(sp));
      } else if (type.endsWith("/image")) {
        const ext = target.slice(target.lastIndexOf(".") + 1).toLowerCase();
        const b = files[target];
        const mime = imageMimes[ext];
        if (b && mime && b.length <= MAX_IMAGE && !out.images.some((x) => x.name === target)) out.images.push({ name: target, mime, data: b });
      }
    }
    return out;
  });
}
