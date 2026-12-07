import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@aven/ui";
import "@aven/ui/styles.css";
import { probePairing, rpcURL, webConnection } from "./connection";
import { guessDeviceName, PairPage } from "./pair";

const root = createRoot(document.getElementById("root")!);

if (location.pathname === "/pair") {
  root.render(
    <StrictMode>
      <PairPage
        hash={location.hash}
        clearHash={() => history.replaceState(null, "", location.pathname)}
        done={() => location.replace("/")}
        defaultName={guessDeviceName(navigator.userAgent)}
      />
    </StrictMode>,
  );
} else {
  // No folder picker or file drops on the web; the UI hides them.
  const connection = webConnection(rpcURL(location), { probe: probePairing });
  root.render(
    <StrictMode>
      <App connection={connection} />
    </StrictMode>,
  );
}
