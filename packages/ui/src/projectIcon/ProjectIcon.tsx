import { createContext, useContext, useEffect, useState, type CSSProperties } from "react";
import type { AvenClient } from "@aven/protocol";
import { cachedAvatar, loadAvatar } from "./avatars.js";
import type { Project } from "@aven/protocol";
import { githubOwner, monogram, monogramColor, monogramColorNamed } from "./monogram.js";
import "./projectIcon.css";

/** The host daemon's client, which fetches GitHub avatars for every machine's projects. */
export const AvatarClientContext = createContext<AvenClient | null>(null);

/** Logo bytes as a data: URL, made once per array (the store keeps the same array until the project changes). */
const logoUrls = new WeakMap<Uint8Array, string>();
export function logoUrl(logo: Uint8Array): string {
  let url = logoUrls.get(logo);
  if (!url) {
    let s = "";
    for (let i = 0; i < logo.length; i += 0x8000) s += String.fromCharCode(...logo.subarray(i, i + 0x8000));
    url = `data:image/png;base64,${btoa(s)}`;
    logoUrls.set(logo, url);
  }
  return url;
}

/** The ProjectIcon props of a project: its name, origin, chosen logo and color. */
export function iconOf(p: Pick<Project, "name" | "originUrl" | "logo" | "iconColor">): { name: string; originUrl: string; logo: Uint8Array; color: string } {
  return { name: p.name, originUrl: p.originUrl, logo: p.logo, color: p.iconColor };
}

/**
 * A project's icon, left of its name: the logo the user chose, else the
 * monogram in the color the user picked, else the GitHub owner's avatar when
 * the origin is on github.com and the host daemon could fetch it, else a
 * two-letter monogram in a color from the name. A rounded square, decorative
 * (the name beside it carries the meaning). Sizes: 16 in rows and tables, 20
 * in the rail.
 */
export function ProjectIcon({
  name,
  originUrl,
  logo,
  color,
  size = 16,
}: {
  name: string;
  originUrl?: string | undefined;
  /** A PNG the user chose (Project.logo); wins over everything. */
  logo?: Uint8Array | undefined;
  /** A monogram color name the user picked (Project.icon_color); wins over the avatar. */
  color?: string | undefined;
  size?: number;
}) {
  const client = useContext(AvatarClientContext);
  const picked = monogramColorNamed(color);
  const owner = logo?.length || picked ? null : githubOwner(originUrl);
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
  if (logo?.length) {
    return <img className="project-icon avatar logo" src={logoUrl(logo)} alt="" aria-hidden="true" width={size} height={size} style={style} draggable={false} />;
  }
  if (src && owner) {
    return <img className="project-icon avatar" src={src} alt="" aria-hidden="true" width={size} height={size} style={style} draggable={false} />;
  }
  const c = picked ?? monogramColor(name);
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
