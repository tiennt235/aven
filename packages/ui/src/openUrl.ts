import { createContext, useContext } from "react";

/** Opens a web URL the way the app opens external links (desktop: the system browser). */
export type OpenUrl = (url: string) => void;

export const OpenUrlContext = createContext<OpenUrl>((url) => void window.open(url, "_blank", "noopener,noreferrer"));

export function useOpenUrl(): OpenUrl {
  return useContext(OpenUrlContext);
}
