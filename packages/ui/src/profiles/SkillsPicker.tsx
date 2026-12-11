import { useEffect, useState } from "react";
import { SkillSource, type SkillChoice, type SkillChoiceList } from "@aven/protocol";
import { ChevronRight, X } from "lucide-react";
import { describeError, isUnimplemented } from "../errors.js";
import { Icon, ICON } from "../icons.js";
import { IconButton } from "../primitives/IconButton.js";
import type { ProfilesClient } from "./ProfilesPanel.js";
import { Section } from "./Section.js";

/**
 * Skills: Aven's own and the ones in ~/.aven/skills as checkboxes (Claude Code gets them from a plugin made
 * for this agent at start); then, folded, the skills Claude Code loads by itself in every session
 * (~/.claude/skills) and per project (.claude/skills), which need no pick.
 */
export function SkillsSection({
  client,
  kind,
  value,
  projectPaths,
  onChange,
}: {
  client: Pick<ProfilesClient, "listSkillChoices">;
  kind: string;
  value: string[];
  projectPaths: string[] | undefined;
  onChange: (v: string[]) => void;
}) {
  const [list, setList] = useState<SkillChoiceList | null>(null);
  const [error, setError] = useState("");
  const paths = (projectPaths ?? []).join("\n");
  useEffect(() => {
    let live = true;
    client.listSkillChoices(paths ? paths.split("\n") : []).then(
      (l) => live && setList(l),
      (e: unknown) => live && setError(isUnimplemented(e) ? "This machine's avend is older and cannot list skills; update it to pick them." : describeError(e)),
    );
    return () => {
      live = false;
    };
  }, [client, paths]);

  const pickable = list?.skills.filter((s) => s.source === SkillSource.AVEN || s.source === SkillSource.LIBRARY) ?? [];
  const loaded = list?.skills.filter((s) => s.source === SkillSource.CLAUDE_USER || s.source === SkillSource.PROJECT) ?? [];
  const missing = list ? value.filter((v) => !pickable.some((s) => s.name === v)) : [];
  const toggle = (name: string, on: boolean) => onChange(on ? [...value, name] : value.filter((v) => v !== name));
  const claude = kind === "claude-code";

  return (
    <Section
      id="skills"
      title="Skills"
      hint={
        claude
          ? "Skills given to this agent only. Claude Code loads them for this agent at start."
          : "Only Claude Code takes skills for one agent. Picks stay saved and apply if the provider is Claude Code."
      }
    >
      {error ? <p className="form-error">{error}</p> : null}
      {!list && !error ? <p className="profile-hint">Loading skills…</p> : null}
      {list ? (
        <ul className="skill-list" aria-label="Skills to give">
          {pickable.map((s) => (
            <li key={`${s.source}:${s.name}`}>
              <label className={`skill-row${value.includes(s.name) ? " checked" : ""}`}>
                <input type="checkbox" checked={value.includes(s.name)} onChange={(e) => toggle(s.name, e.target.checked)} />
                <span className="skill-row-text">
                  <span className="skill-row-name">
                    <span className="mono">{s.name}</span>
                    <span className="tag">{s.source === SkillSource.AVEN ? "Aven" : "library"}</span>
                  </span>
                  {s.description ? <span className="skill-row-desc">{s.description}</span> : null}
                </span>
              </label>
            </li>
          ))}
          {missing.map((name) => (
            <li key={`missing:${name}`} className="skill-row missing">
              <span className="skill-row-text">
                <span className="skill-row-name mono">{name}</span>
                <span className="skill-row-desc warn-text">Not found on this machine: not one of Aven's skills or in {list.libraryDir}. It is left out at start.</span>
              </span>
              <IconButton icon={X} iconSize={ICON.sm} label={`Remove ${name}`} onClick={() => toggle(name, false)} />
            </li>
          ))}
        </ul>
      ) : null}
      {list ? (
        <p className="profile-hint">
          Add your own: a folder with a SKILL.md in <code>{list.libraryDir}</code>.
        </p>
      ) : null}
      {list && loaded.length > 0 && claude ? <LoadedByClaude skills={loaded} /> : null}
    </Section>
  );
}

function LoadedByClaude({ skills }: { skills: SkillChoice[] }) {
  return (
    <details className="skills-loaded">
      <summary>
        <span className="caret" aria-hidden="true">
          <Icon icon={ChevronRight} size={ICON.sm} />
        </span>
        Claude Code also loads {skills.length} {skills.length === 1 ? "skill" : "skills"} by itself
      </summary>
      <ul>
        {skills.map((s) => (
          <li key={`${s.source}:${s.projectPath}:${s.name}`}>
            <span className="mono">{s.name}</span>
            <span className="muted">{s.source === SkillSource.PROJECT ? ` · in ${s.projectPath.split("/").pop() ?? s.projectPath} only` : " · every session"}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
