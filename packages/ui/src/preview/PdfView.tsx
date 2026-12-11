import { useEffect, useRef, useState } from "react";
import { GlobalWorkerOptions, getDocument, PasswordException, PDFWorker, type PDFDocumentProxy } from "pdfjs-dist";
import PdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?worker";
import { formatSize } from "../files.js";
import { LoadingState } from "../primitives/States.js";

// Each document gets its own worker port; the global one is never used.
GlobalWorkerOptions.workerSrc = "";

/** Widest a page is drawn; narrower panes fit the page to their width. */
const MAX_PAGE_PX = 900;

/**
 * A PDF drawn by pdf.js onto canvases, in the app (desktop, web and phone
 * alike: phone browsers do not show PDFs inside a page). Pages draw as
 * they near the viewport. No annotation, text or form layer and no
 * scripting: nothing in the file runs or loads, and links are not
 * clickable. Fonts the file does not embed fall back to system fonts
 * (no standardFontDataUrl, so nothing is fetched).
 */
export default function PdfView({ data, name, size, onError }: { data: Uint8Array; name: string; size?: number | bigint | undefined; onError: (message: string) => void }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const errRef = useRef(onError);
  errRef.current = onError;

  useEffect(() => {
    const port = new PdfWorker();
    const worker = PDFWorker.create({ port });
    // pdf.js takes ownership of the buffer it is given: pass a copy.
    const task = getDocument({ data: data.slice(), worker, enableXfa: false, stopAtErrors: false });
    let live = true;
    task.promise.then(
      (d) => live && setDoc(d),
      (e: unknown) => {
        if (!live) return;
        errRef.current(e instanceof PasswordException ? "This PDF is password-protected; it does not open here." : `This PDF could not be read: ${e instanceof Error ? e.message : String(e)}`);
      },
    );
    return () => {
      live = false;
      void task.destroy().finally(() => {
        worker.destroy();
        port.terminate();
      });
    };
  }, [data]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.min(MAX_PAGE_PX, el.clientWidth - 32)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pages = doc ? Array.from({ length: doc.numPages }, (_, i) => i + 1) : [];
  return (
    <div className="media-view">
      <div className="media-bar">
        <span className="media-facts mono">{[doc ? `${doc.numPages} ${doc.numPages === 1 ? "page" : "pages"}` : "", size != null ? formatSize(size) : ""].filter(Boolean).join(" · ")}</span>
      </div>
      <div className="pdf-pages" ref={box} aria-label={`${name}, PDF`} role="document">
        {!doc ? <LoadingState className="pad" label="Opening PDF…" /> : null}
        {doc && width > 0 ? pages.map((n) => <PdfPage key={n} doc={doc} n={n} width={width} root={box} />) : null}
      </div>
    </div>
  );
}

/** One page: a placeholder of the page's shape until it comes near the viewport, then a canvas at the device's pixel ratio. */
function PdfPage({ doc, n, width, root }: { doc: PDFDocumentProxy; n: number; width: number; root: React.RefObject<HTMLDivElement | null> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(1.294);
  const [near, setNear] = useState(n <= 2);

  useEffect(() => {
    const el = canvas.current;
    if (!el || near) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), { root: root.current, rootMargin: "800px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near, root]);

  useEffect(() => {
    if (!near) return;
    let live = true;
    let cancel = () => {};
    void doc.getPage(n).then((page) => {
      if (!live || !canvas.current) return;
      const base = page.getViewport({ scale: 1 });
      setRatio(base.height / base.width);
      const dpr = window.devicePixelRatio || 1;
      const vp = page.getViewport({ scale: (width / base.width) * dpr });
      const c = canvas.current;
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      const task = page.render({ canvas: c, viewport: vp });
      cancel = () => task.cancel();
      task.promise.catch(() => {});
    });
    return () => {
      live = false;
      cancel();
    };
  }, [doc, n, width, near]);

  return <canvas ref={canvas} className="pdf-page" style={{ width, height: Math.round(width * ratio) }} aria-label={`Page ${n}`} role="img" />;
}
