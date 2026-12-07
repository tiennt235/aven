import { useSyncExternalStore } from "react";
import type { Store, StoreState } from "./store.js";

export function useStore(store: Store): StoreState {
  return useSyncExternalStore(store.subscribe, store.getState);
}
