export interface CodeEditorProps {
  path: string;
  value: string;
  /** Monaco language id. */
  language: string;
  onChange: (text: string) => void;
  onSave: () => void;
  /** Move the cursor to a line (and select a match there); a new seq reveals again. */
  reveal?: { line: number; column: number; length: number; seq: number; /** Tint the lines from line to this one until the next click or key. */ markTo?: number } | undefined;
  /** Take focus on mount (default true). */
  autoFocus?: boolean | undefined;
}
