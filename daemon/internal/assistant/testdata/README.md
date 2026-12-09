Sample CLI streams for the parser contract tests (`stream_test.go`).

- `claude-2.1.335.jsonl`: a real `claude -p --output-format stream-json --verbose
  --include-partial-messages` run (Claude Code 2.1.335) answering "which projects do I
  have?" with one `list_projects` call, recorded with `real_test.go` (`AVEN_RECORD`).
  Scrubbed: ids, session ids, paths, thinking signatures, the recording user's hook
  events and personal fields of the init event.
- `codex-docs.jsonl`: NOT a recording. Put together from the Codex docs (`codex exec
  --json`) because no `codex` binary was available; replace it with a real recording
  when one is.
