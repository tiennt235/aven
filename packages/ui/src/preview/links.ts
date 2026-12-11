/**
 * A click on a link inside a rendered document: in-page anchors scroll;
 * web and mail links go to open (the app's link handler, outside the
 * app); nothing navigates the app's own page.
 */
export function onDocLinkClick(e: React.MouseEvent, open: (url: string) => void): void {
  const a = (e.target as Element).closest?.("a");
  if (!a) return;
  const href = a.getAttribute("href") ?? "";
  e.preventDefault();
  if (href.startsWith("#")) {
    const id = decodeURIComponent(href.slice(1));
    const t = (e.currentTarget as Element).querySelector(`[id="${CSS.escape(id)}"], [name="${CSS.escape(id)}"]`);
    t?.scrollIntoView({ block: "start" });
    return;
  }
  if (/^(https?:|mailto:)/i.test(href)) open(href);
}
