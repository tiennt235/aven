import type { ComponentProps } from "react";
import { lazyView } from "./lazyView.js";
import type { TerminalPane as Pane } from "./TerminalPane.js";

/** TerminalPane with its code (xterm.js, about 170 KB gzipped) in a chunk of its own. */
export const TerminalPane = lazyView<ComponentProps<typeof Pane>>(
  "terminal",
  () => import("./TerminalPane.js").then((m) => m.TerminalPane),
  (props, state) => (
    <div className="terminal-pane" hidden={!props.visible}>
      {state}
    </div>
  ),
);
