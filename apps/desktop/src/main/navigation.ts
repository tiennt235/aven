/**
 * Where the main window may go. It only ever shows the app's own document
 * (appUrl: the dev server or the packaged index.html), since the preload
 * bridge it carries reaches the daemon. A web link opens in the user's
 * browser; everything else is refused.
 */
export type NavDecision = "allow" | "external" | "deny";

export function mainWindowNavigation(url: string, appUrl: string): NavDecision {
  let to: URL;
  let app: URL;
  try {
    to = new URL(url);
    app = new URL(appUrl);
  } catch {
    return "deny";
  }
  if (to.protocol === "file:" ? app.protocol === "file:" && to.pathname === app.pathname : to.origin !== "null" && to.origin === app.origin) {
    return "allow";
  }
  return to.protocol === "http:" || to.protocol === "https:" ? "external" : "deny";
}
