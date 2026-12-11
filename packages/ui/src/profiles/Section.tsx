import type { ReactNode } from "react";

export const sectionDomId = (id: string) => `agent-section-${id}`;

/** A section of the agent editor: its heading (a jump target for the section index), a hint, then its fields. */
export function Section({ id, title, hint, children }: { id: string; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="agent-section" id={sectionDomId(id)} tabIndex={-1} aria-labelledby={`${sectionDomId(id)}-h`}>
      <div className="agent-section-head">
        <h3 id={`${sectionDomId(id)}-h`}>{title}</h3>
        {hint ? <p>{hint}</p> : null}
      </div>
      <div className="agent-section-body">{children}</div>
    </section>
  );
}
