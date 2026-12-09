import { createContext, useContext } from "react";
import type { AddProjectTab } from "./AddProjectDialog.js";

/** Opens the Add project dialog, on a machine ("" = host) and tab. */
export type OpenAddProject = (machineId?: string, tab?: AddProjectTab) => void;

export const AddProjectContext = createContext<OpenAddProject>(() => {});

/** Every Add project entry point (sidebar, Projects, Home, Create, palette) opens the same dialog. */
export function useAddProject(): OpenAddProject {
  return useContext(AddProjectContext);
}
