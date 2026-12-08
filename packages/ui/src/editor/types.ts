export interface CodeEditorProps {
  path: string;
  value: string;
  /** Monaco language id. */
  language: string;
  onChange: (text: string) => void;
  onSave: () => void;
}
