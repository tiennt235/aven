import { fireEvent, screen, within } from "@testing-library/react";

/** The app's sidebar. */
export const sidebar = () => document.querySelector(".sidebar") as HTMLElement;
/** The page area. */
export const main = () => document.querySelector("main") as HTMLElement;

/** Opens the workspace menu at the bottom of the sidebar and returns it. */
export async function workspaceMenu(): Promise<HTMLElement> {
  fireEvent.click(await within(sidebar()).findByRole("button", { name: /^Workspace:/ }));
  return within(sidebar()).getByRole("menu", { name: "Workspace" });
}

/** Switches the sidebar and pages to the machine named name (its Home). */
export async function switchMachine(name: string | RegExp): Promise<void> {
  const menu = await workspaceMenu();
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: typeof name === "string" ? new RegExp(`^${name}`) : name }));
}

/** Opens Machines, Files, Agent profiles or Settings from the workspace menu. */
export async function openFromWorkspace(item: "Machines" | "Files" | "Agent profiles" | "Settings"): Promise<void> {
  const menu = await workspaceMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: item }));
}

export { screen };

const pageKeys = { Home: "1", Projects: "2", Agents: "3", Knowledge: "4" } as const;
/**
 * Opens Home, Projects, Agents or Knowledge with Cmd/Ctrl+1…4. The sidebar
 * has only Home; the other pages are reached from Home's cards, the palette
 * and these keys.
 */
export function openPage(page: keyof typeof pageKeys): void {
  const key = pageKeys[page];
  fireEvent.keyDown(window, { key, code: `Digit${key}`, ctrlKey: true });
}
