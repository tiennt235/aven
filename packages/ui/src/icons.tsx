import type { ReactNode } from "react";

/**
 * The UI's icon set: 16px grid, 1.4px stroke, round caps, currentColor.
 * Drawn here instead of Unicode glyphs, which many fonts lack (they rendered
 * as blanks or tofu on Linux) and which never matched each other in weight.
 */
function Svg({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Agents: a small bot face. */
export function AgentsIcon() {
  return (
    <Svg>
      <rect x="2.5" y="4.5" width="11" height="8.5" rx="2" />
      <path d="M8 2v2.5M6 8.5v1M10 8.5v1" />
    </Svg>
  );
}

/** Files: a folder. */
export function FilesIcon() {
  return (
    <Svg>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.6h4.7A1.5 1.5 0 0 1 14 6.1v5.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
    </Svg>
  );
}

/** Profiles: stacked cards. */
export function ProfilesIcon() {
  return (
    <Svg>
      <rect x="2.5" y="5.5" width="11" height="8" rx="1.5" />
      <path d="M4.5 3.5h7M6 1.8h4" />
    </Svg>
  );
}

/** Knowledge: an open notebook. */
export function KnowledgeIcon() {
  return (
    <Svg>
      <path d="M8 4.2C6.6 3.2 4.6 2.8 2.5 3v9.5c2.1-.2 4.1.2 5.5 1.2 1.4-1 3.4-1.4 5.5-1.2V3c-2.1-.2-4.1.2-5.5 1.2zM8 4.2v9.5" />
    </Svg>
  );
}

/** Settings: a gear. */
export function GearIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.5v1.8M8 12.7v1.8M14.5 8h-1.8M3.3 8H1.5M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3M12.6 12.6l-1.3-1.3M4.7 4.7 3.4 3.4" />
      <circle cx="8" cy="8" r="4.6" />
    </Svg>
  );
}

/** Disclosure chevron; rotated by CSS when open. */
export function ChevronIcon() {
  return (
    <Svg size={12}>
      <path d="m6 4 4 4-4 4" />
    </Svg>
  );
}

/** A git branch (linked worktree). */
export function BranchIcon() {
  return (
    <Svg size={12}>
      <circle cx="5" cy="3.5" r="1.5" />
      <circle cx="5" cy="12.5" r="1.5" />
      <circle cx="11" cy="5.5" r="1.5" />
      <path d="M5 5v6M11 7c0 2.5-2 3-6 4" />
    </Svg>
  );
}

/** The main checkout: a commit on the trunk. */
export function TrunkIcon() {
  return (
    <Svg size={12}>
      <circle cx="8" cy="8" r="2.5" />
      <path d="M8 1.5v4M8 10.5v4" />
    </Svg>
  );
}

/** Hamburger, for the narrow-screen navigation drawer. */
export function MenuIcon() {
  return (
    <Svg>
      <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
    </Svg>
  );
}

/** A file (document with a folded corner). */
export function FileIcon() {
  return (
    <Svg size={14}>
      <path d="M4 1.8h5l3 3v9.4H4z" />
      <path d="M9 1.8v3h3" />
    </Svg>
  );
}

/** A folder, at row size. */
export function FolderIcon() {
  return (
    <Svg size={14}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.8l1.5 1.6h4.7A1.5 1.5 0 0 1 14 6.1v5.4a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
    </Svg>
  );
}

/** Edit (a pencil). */
export function PencilIcon() {
  return (
    <Svg size={14}>
      <path d="M10.8 2.7a1.6 1.6 0 0 1 2.3 2.3L5.5 12.6 2.5 13.5l.9-3z" />
    </Svg>
  );
}

/** Up one level. */
export function ArrowUpIcon() {
  return (
    <Svg size={14}>
      <path d="M8 13V3M4 7l4-4 4 4" />
    </Svg>
  );
}
