import { KnowledgePage } from "./knowledge/LazyKnowledgePage.js";
import { TerminalPane } from "./LazyTerminalPane.js";

/** Loads the code of every lazyView. Never rejects: a view that failed to load tries again when shown. */
export async function preloadViews(): Promise<void> {
  await Promise.allSettled([TerminalPane.preload(), KnowledgePage.preload()]);
}
