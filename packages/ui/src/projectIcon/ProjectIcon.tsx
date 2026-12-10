import { createContext, useContext, useEffect, useState, type CSSProperties } from "react";
import type { AvenClient } from "@aven/protocol";
import { cachedAvatar, loadAvatar } from "./avatars.js";
import { githubOwner, monogram, monogramColor } from "./projectIcon.js";
import "./projectIcon.css";

/** The host daemon's client, which fetches GitHub avatars for every machine's projects. */
export const AvatarClientContext = createContext<AvenClient | null>(null);

/**
 * A project's icon, left of its name: the GitHub owner's avatar when the
 * origin is on github.com and the host daemon could fetch it, else a
 * two-letter monogram. A rounded square, decorative (the name beside it
 * carries the meaning). Sizes: 16 in rows and tables, 20 in the rail.
 */
export function ProjectIcon({ name, originUrl, size = 16 }: { name: string; originUrl?: string | undefined; size?: number }) {
  const client = useContext(AvatarClientContext);
  const owner = githubOwner(originUrl);
  const [src, setSrc] = useState<string | null | undefined>(() => (owner ? cachedAvatar(owner) : null));

  useEffect(() => {
    if (!owner || !client) {
      setSrc(null);
      return;
    }
    let live = true;
    const known = cachedAvatar(owner);
    setSrc(known);
    if (known === undefined) void loadAvatar(client, owner).then((url) => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [owner, client]);

  const style = { "--project-icon-size": `${size}px` } as CSSProperties;
  if (src) {
    return <img className="project-icon avatar" src={src} alt="" aria-hidden="true" width={size} height={size} style={style} draggable={false} />;
  }
  const c = monogramColor(name);
  const vars = {
    ...style,
    "--pi-bg": c.light.bg,
    "--pi-fg": c.light.fg,
    "--pi-bg-dark": c.dark.bg,
    "--pi-fg-dark": c.dark.fg,
  } as CSSProperties;
  const letters = monogram(name);
  return (
    <svg className="project-icon monogram" viewBox="0 0 16 16" width={size} height={size} style={vars} aria-hidden="true" focusable="false">
      <rect className="pi-tile" x="0" y="0" width="16" height="16" rx="4" />
      <text className="pi-letters" x="8" y="8.6" textAnchor="middle" dominantBaseline="middle" fontSize={letters.length > 1 ? 7.25 : 8.5}>
        {letters}
      </text>
    </svg>
  );
}
