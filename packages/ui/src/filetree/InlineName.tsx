import { useState } from "react";

/** A name typed in place (rename, new file or folder): Enter keeps it, Escape cancels; a "/" is refused. */
export function InlineName({ initial, label, onDone, onCancel }: { initial: string; label: string; onDone: (name: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form
      className="inline-name"
      onSubmit={(e) => {
        e.preventDefault();
        const name = v.trim();
        if (name && !name.includes("/")) onDone(name);
      }}
    >
      <input
        className="input mono"
        aria-label={label}
        value={v}
        autoFocus
        onFocus={(e) => {
          // Select the name without its extension, like file managers do.
          const dot = initial.lastIndexOf(".");
          e.target.setSelectionRange(0, dot > 0 ? dot : initial.length);
        }}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onCancel()}
      />
    </form>
  );
}
