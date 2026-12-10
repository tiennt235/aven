import { useEffect, useState } from "react";

type Render = (md: string) => string;
let renderer: Promise<Render> | null = null;

/**
 * Rendered markdown, sanitized by the shared renderer (marked + DOMPurify,
 * loaded lazily). Frontmatter is shown as a code block, as Obsidian's
 * source view would, rather than as a stray horizontal rule.
 */
export function MarkdownPreview({ markdown }: { markdown: string }) {
  const [render, setRender] = useState<Render | null>(null);
  useEffect(() => {
    renderer ??= import("../editor/markdown.js").then((m) => m.renderMarkdown);
    let live = true;
    renderer.then(
      (r) => live && setRender(() => r),
      () => live && setRender(null),
    );
    return () => {
      live = false;
    };
  }, []);
  if (!render) return <pre className="kn-pre">{markdown}</pre>;
  const md = markdown.replace(/^---\n([\s\S]*?)\n---\n?/, (_, fm: string) => "```yaml\n" + fm + "\n```\n\n");
  return <div className="kn-preview markdown-body" dangerouslySetInnerHTML={{ __html: render(md) }} />;
}

/** The markdown without its YAML frontmatter. */
export function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\n[\s\S]*?\n---\n?/, "");
}
