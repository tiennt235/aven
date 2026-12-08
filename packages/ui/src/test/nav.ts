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

/** Opens Machines…, Files, Agent profiles or Settings from the workspace menu. */
export async function openFromWorkspace(item: "Machines…" | "Files" | "Agent profiles" | "Settings"): Promise<void> {
  const menu = await workspaceMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: item }));
}

export { screen };
