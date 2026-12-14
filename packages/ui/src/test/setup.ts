import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetHiddenTabs } from "../hiddenTabs.js";
import { resetAgentViews } from "../chat/viewMode.js";
import { resetSettings } from "../settings.js";

// jsdom has no matchMedia; xterm.js and the theme listener need it.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

// jsdom has no canvas. xterm.js 6.1's DOM renderer measures glyph widths
// with a 2D context (WidthCache): give it one where every glyph is 8px wide.
if (typeof HTMLCanvasElement !== "undefined") {
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
    if (kind !== "2d") return (getContext as (...a: unknown[]) => unknown).call(this, kind, ...rest);
    return { canvas: this, font: "", measureText: (s: string) => ({ width: 8 * s.length }), fillText() {}, clearRect() {}, fillRect() {} };
  } as never;
}

// The full suite runs next to Go tests; give async UI queries room under load.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  resetHiddenTabs();
  resetAgentViews();
  resetSettings();
  globalThis.localStorage?.clear(); // nav preferences (aven.nav) start fresh in every test
});
