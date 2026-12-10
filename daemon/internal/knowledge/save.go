package knowledge

import (
	"context"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// appendSeparator goes between a note and a section appended to it.
const appendSeparator = "\n\n---\n\n"

// SaveNotes writes reviewed notes, commits exactly those files and pushes
// when asked. A push failure is reported in the result; the commit stays.
func (s *Service) SaveNotes(ctx context.Context, req *avenv1.SaveNotesRequest) (*avenv1.SaveNotesResult, error) {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return nil, err
	}
	if len(req.GetNotes()) == 0 {
		return nil, rpc.InvalidArgument("no notes to save")
	}
	unlock := s.lock(v.Id)
	defer unlock()

	var paths []string
	// The distill's material goes to Sources/ in the same commit, and every
	// new note links it in a sources property.
	sourcePath, sourceName := "", ""
	keep := v.KeepSources
	if req.KeepSource != nil {
		keep = req.GetKeepSource()
	}
	if src := req.GetSource(); keep && src != nil && strings.TrimSpace(src.GetBody()) != "" {
		if sourcePath, err = writeSource(v.Path, src); err != nil {
			return nil, err
		}
		sourceName = strings.TrimSuffix(path.Base(sourcePath), ".md")
	}
	firstTitle := ""
	for _, n := range req.GetNotes() {
		rel := sanitizePath(v.InboxFolder, n.GetPath(), n.GetMarkdown())
		abs := filepath.Join(v.Path, filepath.FromSlash(rel))
		md := n.GetMarkdown()
		if sourceName != "" {
			if n.GetAppendToExisting() {
				// The existing note keeps its frontmatter; the appended
				// section names its source instead.
				md = addSourceLine(md, sourceName)
			} else {
				md = addSourcesProperty(md, sourceName)
			}
		}
		if err := writeNote(abs, md, n.GetAppendToExisting()); err != nil {
			return nil, err
		}
		paths = append(paths, rel)
		if firstTitle == "" {
			if firstTitle, _ = parseNote(n.GetMarkdown()); firstTitle == "" {
				firstTitle = strings.TrimSuffix(filepath.Base(rel), ".md")
			}
		}
	}
	msg := strings.TrimSpace(req.GetCommitMessage())
	if msg == "" {
		msg = "distill: " + firstTitle
		if len(paths) > 1 {
			msg += fmt.Sprintf(" (+%d more)", len(paths)-1)
		}
	}
	if sourcePath != "" {
		paths = append(paths, sourcePath)
	}
	res, err := s.commitPaths(ctx, v, paths, msg, req.GetPush())
	if res != nil {
		res.SourcePath = sourcePath
	}
	return res, err
}

// commitPaths commits exactly paths (vault-relative, already written),
// pushes when asked and publishes the vault. The caller holds the lock.
func (s *Service) commitPaths(ctx context.Context, v *vaultRow, paths []string, msg string, doPush bool) (*avenv1.SaveNotesResult, error) {
	if _, err := git(ctx, gitLocalTimeout, v.Path, append([]string{"add", "--"}, paths...)...); err != nil {
		return nil, err
	}
	// Commit only these paths, whatever else is staged in the vault.
	if _, err := git(ctx, gitLocalTimeout, v.Path, append([]string{"commit", "-q", "-m", msg, "--"}, paths...)...); err != nil {
		return nil, err
	}
	res := &avenv1.SaveNotesResult{Paths: paths}
	var err error
	if res.CommitSha, err = git(ctx, gitLocalTimeout, v.Path, "rev-parse", "HEAD"); err != nil {
		return nil, err
	}
	if doPush {
		if remote := originURL(ctx, v.Path); remote == "" {
			res.Error = "the vault has no origin remote; the commit is kept locally"
		} else if err := push(ctx, v.Path, remote); err != nil {
			res.Error = err.Error()
		} else {
			res.Pushed = true
		}
	}
	s.publish(withCount(v.Vault))
	return res, nil
}

// writeNote creates or replaces a note, or appends a section to it. The
// appended section loses its frontmatter: the note keeps its own.
func writeNote(abs, markdown string, appendMode bool) error {
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	if appendMode {
		if old, err := os.ReadFile(abs); err == nil {
			_, body := splitFrontmatter(strings.ReplaceAll(markdown, "\r\n", "\n"))
			content := strings.TrimRight(string(old), "\n") + appendSeparator + strings.TrimSpace(body) + "\n"
			return os.WriteFile(abs, []byte(content), 0o644)
		}
	}
	if !strings.HasSuffix(markdown, "\n") {
		markdown += "\n"
	}
	return os.WriteFile(abs, []byte(markdown), 0o644)
}
