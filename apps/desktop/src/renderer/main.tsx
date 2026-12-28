import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, preloadViews, redrawTerminals } from "@aven/ui";
import "@aven/ui/styles.css";
import type { AvenBridge } from "../shared/bridge";
import { bridgeConnection } from "./connection";

declare global {
  interface Window {
    aven: AvenBridge;
  }
}

// macOS windows use an inset title bar (traffic lights over the sidebar):
// styles.css leaves room for them only when this is set.
const mac = /Mac/i.test(navigator.platform);
if (mac) document.documentElement.dataset.titlebar = "inset";

const connection = bridgeConnection(window.aven);
window.aven.onRedrawTerminals(() => redrawTerminals());
// The code split for phones is on this disk: load it all up front, so nothing shows a loading state here.
const [themesFolder] = await Promise.all([window.aven.themes.folder().catch(() => undefined), preloadViews()]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App
      connection={connection}
      pickDirectory={(title) => window.aven.pickDirectory(title)}
      hostPathForFile={(f) => window.aven.getPathForFile(f)}
      hostFiles={{ open: (p) => window.aven.openPath(p), reveal: (p) => window.aven.showItemInFolder(p) }}
      openExternal={(url) => window.aven.openExternal(url)}
      copyText={(text) => window.aven.copyText(text)}
      readClipboardImage={() => window.aven.readClipboardImage()}
      clipboardHasImage={() => window.aven.clipboardHasImage()}
      browserHost={window.aven.browser}
      updates={window.aven.updates}
      daemonHost={window.aven.daemon}
      themeHost={{ ...window.aven.themes, folder: themesFolder }}
      {...(mac ? { osNotifications: window.aven.notifications } : {})}
      localClient
    />
  </StrictMode>,
);
