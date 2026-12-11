import { useEffect, useState } from "react";
import mammoth from "mammoth";
import { LoadingState } from "../primitives/States.js";
import { onDocLinkClick } from "./links.js";
import { sanitizeDocHtml } from "./sanitize.js";

/**
 * A Word file (docx, docm, dotx) as HTML: mammoth reads the structure
 * (headings, lists, tables, bold and italic, embedded images as data URLs,
 * links), not the page layout. Linked files outside the document are never
 * read (externalFileAccess off) and the HTML is sanitized. Macros are not
 * read at all.
 */
export default function DocxView({ data, name, openLink, onError }: { data: Uint8Array; name: string; openLink: (url: string) => void; onError: (message: string) => void }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    // arrayBuffer for the browser build; buffer for mammoth's Node entry (tests), which takes an ArrayBuffer too.
    const input = { arrayBuffer: buf, buffer: buf } as unknown as { arrayBuffer: ArrayBuffer };
    mammoth.convertToHtml(input, { externalFileAccess: false }).then(
      (r) => live && setHtml(sanitizeDocHtml(r.value)),
      (e: unknown) => live && onError(`This document could not be read: ${e instanceof Error ? e.message : String(e)}`),
    );
    return () => {
      live = false;
    };
    // onError is the viewer's setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  if (html === null) return <LoadingState className="pad" label="Reading document…" />;
  return (
    <article
      className="markdown office-doc"
      aria-label={name}
      onClick={(e) => onDocLinkClick(e, openLink)}
      // Sanitized by sanitizeDocHtml.
      dangerouslySetInnerHTML={{ __html: html || "<p>The document has no text.</p>" }}
    />
  );
}
