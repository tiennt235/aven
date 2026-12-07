// Loaded lazily with the viewer's markdown preview.
import DOMPurify from "dompurify";
import { marked } from "marked";

/**
 * Markdown to sanitized HTML. Files come from any machine, so raw HTML and
 * script URLs in them are stripped before they reach the DOM.
 */
export function renderMarkdown(md: string): string {
  const html = marked.parse(md, { async: false, gfm: true });
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}
