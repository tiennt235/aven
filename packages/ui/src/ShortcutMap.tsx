import { isMac } from "./nav.js";
import { formatKeys, shortcutGroups, shortcuts } from "./shortcuts.js";

/** Settings › Keyboard shortcuts: the shortcut table, read-only, with this platform's keys. */
export function ShortcutMap() {
  const mac = isMac();
  return (
    <div className="shortcut-map">
      {shortcutGroups.map((g) => (
        <section key={g} aria-label={g} className="shortcut-group">
          <h3>{g}</h3>
          <dl>
            {shortcuts
              .filter((s) => s.group === g)
              .map((s) => (
                <div key={s.keys.join()} className="shortcut-row">
                  <dt>
                    {s.keys.map((k, i) => (
                      <span key={k}>
                        {i > 0 ? <span className="muted"> / </span> : null}
                        <kbd>{formatKeys(k, mac)}</kbd>
                      </span>
                    ))}
                  </dt>
                  <dd>
                    {s.action}
                    {s.note ? <span className="shortcut-note">{s.note.replace(/Mod\+/g, mac ? "⌘" : "Ctrl+")}</span> : null}
                  </dd>
                </div>
              ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
