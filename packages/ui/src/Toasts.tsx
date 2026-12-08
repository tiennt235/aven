import { X } from "lucide-react";
import { Icon } from "./icons.js";
import { useEffect, useRef } from "react";
import { useOverlay } from "./overlay.js";

export interface Toast {
  id: number;
  text: string;
  bad?: boolean;
  action?: { label: string; run: () => void } | undefined;
}

/** Short notices in the corner; each goes away after a while or on ×. */
export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onDismiss={() => onDismiss(t.id)} />
      ))}
    </div>
  );
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  useOverlay(el);
  useEffect(() => {
    const t = setTimeout(onDismiss, 12_000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div ref={el} className={`toast ${toast.bad ? "bad" : ""}`} role={toast.bad ? "alert" : "status"}>
      <span className="toast-text">{toast.text}</span>
      {toast.action ? (
        <button
          type="button"
          className="btn small-btn"
          onClick={() => {
            toast.action!.run();
            onDismiss();
          }}
        >
          {toast.action.label}
        </button>
      ) : null}
      <button type="button" className="icon-btn" aria-label="Dismiss" onClick={onDismiss}>
        <Icon icon={X} />
      </button>
    </div>
  );
}
