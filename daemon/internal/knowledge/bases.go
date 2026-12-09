package knowledge

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// avenFolder holds the files Aven writes besides notes.
const avenFolder = "Aven"

// knowledgeBasePath is the Bases file add_aven_views writes.
const knowledgeBasePath = avenFolder + "/Knowledge.base"

// knowledgeBase is Aven/Knowledge.base: Obsidian Bases views of the notes
// distill wrote (they carry source and kind properties). It follows the
// obsidian-bases skill: note properties prefixed with note. in
// properties:, uppercase sort directions, every formula.X defined, formulas
// with double quotes inside single quotes. TestKnowledgeBase checks it.
const knowledgeBase = `# Written by Aven (Settings → Knowledge → Add Aven views).
# Notes Aven distilled carry the source and kind properties.
filters:
  and:
    - 'file.ext == "md"'
    - 'file.hasProperty("source")'
    - 'file.hasProperty("kind")'

formulas:
  outgoing_links: 'file.links.length'

properties:
  file.name:
    displayName: Note
  note.title:
    displayName: Title
  note.kind:
    displayName: Kind
  note.project:
    displayName: Project
  note.created:
    displayName: Created
  note.source:
    displayName: Source
  note.reason:
    displayName: Why
  formula.outgoing_links:
    displayName: "Outgoing links"

views:
  - type: table
    name: "All Aven notes"
    order:
      - file.name
      - note.title
      - note.kind
      - note.project
      - note.created
      - note.source
    sort:
      - property: note.created
        direction: DESC
      - property: file.name
        direction: ASC

  - type: cards
    name: "By kind"
    groupBy:
      property: note.kind
      direction: ASC
    order:
      - file.name
      - note.kind
      - note.project
      - note.reason
    sort:
      - property: note.created
        direction: DESC

  - type: table
    name: "Recent"
    limit: 50
    order:
      - file.name
      - note.kind
      - note.project
      - note.created
    sort:
      - property: note.created
        direction: DESC

  - type: table
    name: "Needs links"
    filters:
      and:
        - 'file.links.length == 0'
    order:
      - file.name
      - note.kind
      - note.project
      - note.created
      - formula.outgoing_links
    sort:
      - property: note.created
        direction: DESC
`

// AddAvenViews writes Aven/Knowledge.base and commits it like a note.
func (s *Service) AddAvenViews(ctx context.Context, req *avenv1.AddAvenViewsRequest) (*avenv1.SaveNotesResult, error) {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return nil, err
	}
	unlock := s.lock(v.Id)
	defer unlock()
	abs := filepath.Join(v.Path, filepath.FromSlash(knowledgeBasePath))
	if old, err := os.ReadFile(abs); err == nil {
		if string(old) == knowledgeBase {
			return nil, rpc.AlreadyExists("%s is already up to date", knowledgeBasePath)
		}
		if !req.GetReplace() {
			return nil, rpc.AlreadyExists("%s already exists; replace it to write Aven's views again", knowledgeBasePath)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(abs, []byte(knowledgeBase), 0o644); err != nil {
		return nil, err
	}
	return s.commitPaths(ctx, v, []string{knowledgeBasePath}, "aven: add Knowledge.base views", req.GetPush())
}
