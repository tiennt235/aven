import DOMPurify from "dompurify";

let purifier: ReturnType<typeof DOMPurify> | null = null;

/**
 * Sanitizes HTML made from a document (a Word file): DOMPurify's HTML
 * profile, no styles or forms, images only from data: or blob: URLs (never
 * fetched from the network), links only to web, mail or in-page anchors.
 * Its own instance, so these hooks do not touch the markdown preview's.
 */
export function sanitizeDocHtml(html: string): string {
  if (!purifier) {
    purifier = DOMPurify(window);
    purifier.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "IMG") {
        const src = node.getAttribute("src") ?? "";
        if (!/^(data:image\/|blob:)/i.test(src)) node.removeAttribute("src");
        node.removeAttribute("srcset");
      }
      if (node.tagName === "A") {
        const href = node.getAttribute("href") ?? "";
        if (/^(https?:|mailto:)/i.test(href)) node.setAttribute("rel", "noopener noreferrer");
        else if (!href.startsWith("#")) node.removeAttribute("href");
      }
    });
  }
  return purifier.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "link", "meta", "base"],
    FORBID_ATTR: ["style", "srcset", "action", "formaction", "ping"],
  });
}
