import type { ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { ICON } from "../icons.js";
import { IconButton } from "./IconButton.js";
import "./primitives.css";

/** Nothing to show yet: what is missing, and what to do about it. */
export function EmptyState({ title, children, action, className = "" }: { title?: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={`state-block empty-state ${className}`.trim()}>
      {title ? <p className="state-title">{title}</p> : null}
      {children ? <div className="state-text">{children}</div> : null}
      {action ? <div className="state-action">{action}</div> : null}
    </div>
  );
}

/** Waiting for data; announced politely. */
export function LoadingState({ label = "Loading…", className = "" }: { label?: string; className?: string }) {
  return (
    <div className={`state-block loading-state ${className}`.trim()} role="status">
      <span className="spinner" aria-hidden />
      <span>{label}</span>
    </div>
  );
}

/** A failure: what went wrong, and a retry when one helps. */
export function ErrorState({ message, onRetry, className = "" }: { message: string; onRetry?: () => void; className?: string }) {
  return (
    <div className={`state-block error-state ${className}`.trim()} role="alert">
      <span className="state-text">{message}</span>
      {onRetry ? (
        <IconButton icon={RotateCw} iconSize={ICON.sm} label="Retry" onClick={onRetry} />
      ) : null}
    </div>
  );
}
