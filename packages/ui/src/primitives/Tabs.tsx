import type { KeyboardEvent, ReactNode } from "react";
import { moveFocus } from "./focus.js";
import "./primitives.css";

/**
 * Keyboard for any role="tablist": ArrowLeft/ArrowRight/Home/End move to a
 * tab and select it (automatic activation). Put it on the tablist's
 * onKeyDown; tabs are the [role="tab"] buttons inside.
 */
export function tablistKeys(e: KeyboardEvent<HTMLElement>): void {
  if (!(e.target as HTMLElement).matches('[role="tab"]')) return;
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not([disabled])')];
  if (moveFocus(tabs, e.key, false)) {
    e.preventDefault();
    (document.activeElement as HTMLElement).click();
  }
}

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
}

/**
 * A strip of tabs over one panel. Only the selected tab is in the Tab order
 * (roving tabindex); arrows move between tabs. The caller renders the panel
 * with panelProps(value) so tab and panel point at each other.
 */
export function Tabs<T extends string>({
  label,
  items,
  value,
  onChange,
  idPrefix,
  className = "",
}: {
  label: string;
  items: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  /** Unique per page: ids are `${idPrefix}-tab-${id}` and `${idPrefix}-panel`. */
  idPrefix: string;
  className?: string;
}) {
  return (
    <div className={`tabs ${className}`.trim()} role="tablist" aria-label={label} onKeyDown={tablistKeys}>
      {items.map((t) => (
        <div key={t.id} className={`tab ${t.id === value ? "active" : ""}`}>
          <button
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${t.id}`}
            aria-selected={t.id === value}
            aria-controls={`${idPrefix}-panel`}
            tabIndex={t.id === value ? 0 : -1}
            className="tab-label"
            onClick={() => onChange(t.id)}
          >
            {t.label}
          </button>
        </div>
      ))}
    </div>
  );
}

/** Props for the panel under <Tabs>. */
export function panelProps(idPrefix: string, value: string) {
  return { role: "tabpanel" as const, id: `${idPrefix}-panel`, "aria-labelledby": `${idPrefix}-tab-${value}`, tabIndex: 0 };
}
