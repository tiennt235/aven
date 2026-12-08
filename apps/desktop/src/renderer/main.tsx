import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@aven/ui";
import "@aven/ui/styles.css";
import type { AvenBridge } from "../shared/bridge";
import { bridgeConnection } from "./connection";

declare global {
  interface Window {
    aven: AvenBridge;
  }
}

const connection = bridgeConnection(window.aven);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App
      connection={connection}
      pickDirectory={() => window.aven.pickDirectory()}
      hostPathForFile={(f) => window.aven.getPathForFile(f)}
      openExternal={(url) => window.aven.openExternal(url)}
      browserHost={window.aven.browser}
      localClient
    />
  </StrictMode>,
);
