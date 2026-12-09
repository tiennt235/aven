import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetHiddenTabs } from "../hiddenTabs.js";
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

// The full suite runs next to Go tests; give async UI queries room under load.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  resetHiddenTabs();
  resetSettings();
  globalThis.localStorage?.clear(); // nav preferences (aven.nav) start fresh in every test
});
