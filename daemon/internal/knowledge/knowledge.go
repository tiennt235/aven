// Package knowledge is the second brain: user-owned Obsidian vaults (each
// its own git repo, cloned by the host daemon), agent transcript reading
// (on every machine), distilling selections into notes by running the
// user's agent CLI headless (claude -p), and committing reviewed notes.
// It serves list/connect/update/remove/sync_vault, get_vault_index,
// get_vault_graph, list/get_transcript(s), distill, lint_notes, save_notes,
// add_aven_views and export_graph_canvas, and publishes vault events.
//
// Aven never calls a model API: distill runs the CLI the user already
// logged in to. Imported vaults keep their layout; Aven only adds and
// edits markdown notes, plus the Bases and Canvas files under Aven/ that
// the user asks for, and never touches .obsidian/ in them. The Obsidian
// syntax it writes follows the skills vendored in obsidianskills.
package knowledge

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Projects resolves project ids for note frontmatter (*projects.Service).
type Projects interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
}

// Options configures the service.
type Options struct {
	// VaultRoot is where vault clones go (<DataDir>/vaults).
	VaultRoot string
	// APIURL overrides https://api.github.com (tests point it at httptest).
	APIURL string
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	proj Projects
	opts Options

	distillTimeout time.Duration
	clipTimeout    time.Duration

	// gitMu serializes git work per vault id.
	gitMu sync.Map // vault id → *sync.Mutex

	transcripts transcriptCache
}

var schema = []string{
	`CREATE TABLE vaults (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		remote_url TEXT NOT NULL,
		path TEXT NOT NULL UNIQUE,
		inbox_folder TEXT NOT NULL,
		default_for_project_ids TEXT NOT NULL DEFAULT '[]',
		-- 1 when Aven made the folder (clone or new repo) under VaultRoot.
		managed INTEGER NOT NULL,
		last_synced_at INTEGER NOT NULL DEFAULT 0,
		error TEXT NOT NULL DEFAULT '',
		created_at INTEGER NOT NULL
	)`,
	// "Keep distill sources": 1 on, 0 off, NULL follows the layout (on when
	// the vault has a Sources/ folder).
	`ALTER TABLE vaults ADD COLUMN keep_sources INTEGER`,
}

// New migrates the knowledge schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, proj Projects, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "knowledge", schema); err != nil {
		return nil, err
	}
	return &Service{db: db, bus: bus, proj: proj, opts: opts, distillTimeout: 5 * time.Minute, clipTimeout: time.Minute}, nil
}

// Register serves the knowledge calls on s.
func (s *Service) Register(srv *rpc.Server) {
	vault := func(v *avenv1.Vault, err error) (*avenv1.ServerFrame, error) {
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Vault{Vault: v}}, nil
	}
	srv.Unary("list_vaults", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListVaults(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_VaultList{VaultList: &avenv1.VaultList{Vaults: list}}}, nil
	})
	srv.Unary("connect_vault", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return vault(s.ConnectVault(ctx, f.GetConnectVault()))
	})
	srv.Unary("update_vault", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return vault(s.UpdateVault(ctx, f.GetUpdateVault()))
	})
	srv.Unary("remove_vault", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.RemoveVault(ctx, f.GetRemoveVault())
	})
	srv.Unary("sync_vault", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return vault(s.SyncVault(ctx, f.GetSyncVault().GetVaultId()))
	})
	srv.Unary("get_vault_index", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		v, err := s.vault(ctx, f.GetGetVaultIndex().GetVaultId())
		if err != nil {
			return nil, err
		}
		notes, err := vaultIndex(v.Path)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_VaultIndex{VaultIndex: &avenv1.VaultIndex{Notes: notes}}}, nil
	})
	srv.Unary("get_vault_graph", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		v, err := s.vault(ctx, f.GetGetVaultGraph().GetVaultId())
		if err != nil {
			return nil, err
		}
		notes, err := vaultGraph(v.Path)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_VaultGraph{VaultGraph: &avenv1.VaultGraph{Notes: notes}}}, nil
	})
	srv.Unary("list_transcripts", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListTranscripts(ctx, f.GetListTranscripts())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TranscriptList{TranscriptList: &avenv1.TranscriptList{Transcripts: list}}}, nil
	})
	srv.Unary("get_transcript", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		t, err := s.GetTranscript(ctx, f.GetGetTranscript().GetPath())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Transcript{Transcript: t}}, nil
	})
	// A stream with one frame: the client's cancel cancels ctx, which kills
	// the agent CLI (exec.CommandContext).
	srv.Stream("distill", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		d, err := s.Distill(ctx, f.GetDistill())
		if err != nil {
			return err
		}
		return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_DistillDraft{DistillDraft: d}})
	})
	srv.Unary("lint_notes", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r, err := s.LintNotes(ctx, f.GetLintNotes())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_LintNotesResult{LintNotesResult: r}}, nil
	})
	saved := func(r *avenv1.SaveNotesResult, err error) (*avenv1.ServerFrame, error) {
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SaveNotesResult{SaveNotesResult: r}}, nil
	}
	srv.Unary("add_aven_views", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return saved(s.AddAvenViews(ctx, f.GetAddAvenViews()))
	})
	srv.Unary("export_graph_canvas", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return saved(s.ExportGraphCanvas(ctx, f.GetExportGraphCanvas()))
	})
	srv.Unary("save_notes", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r, err := s.SaveNotes(ctx, f.GetSaveNotes())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SaveNotesResult{SaveNotesResult: r}}, nil
	})
}

// ---- vault rows ----

// vaultRow is a stored vault plus what only the daemon needs.
type vaultRow struct {
	*avenv1.Vault
	managed bool
}

const vaultCols = `id, name, remote_url, path, inbox_folder, default_for_project_ids, managed, last_synced_at, error, keep_sources`

func scanVault(sc interface{ Scan(...any) error }) (*vaultRow, error) {
	v := &vaultRow{Vault: &avenv1.Vault{}}
	var ids string
	var keep sql.NullBool
	if err := sc.Scan(&v.Id, &v.Name, &v.RemoteUrl, &v.Path, &v.InboxFolder, &ids, &v.managed, &v.LastSyncedAtUnixMs, &v.Error, &keep); err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(ids), &v.DefaultForProjectIds)
	v.Managed = v.managed
	if keep.Valid {
		v.KeepSources = keep.Bool
	} else {
		v.KeepSources = hasSourcesFolder(v.Path)
	}
	return v, nil
}

// sourcesFolder is where kept distill sources go.
const sourcesFolder = "Sources"

// hasSourcesFolder: the vault's layout has a Sources/ folder.
func hasSourcesFolder(root string) bool {
	fi, err := os.Stat(filepath.Join(root, sourcesFolder))
	return err == nil && fi.IsDir()
}

func (s *Service) vault(ctx context.Context, id string) (*vaultRow, error) {
	if id == "" {
		return nil, rpc.InvalidArgument("vault_id is required")
	}
	v, err := scanVault(s.db.QueryRowContext(ctx, `SELECT `+vaultCols+` FROM vaults WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("vault %q not found", id)
	}
	return v, err
}

// ListVaults returns every vault, oldest first, with note counts.
func (s *Service) ListVaults(ctx context.Context) ([]*avenv1.Vault, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+vaultCols+` FROM vaults ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []*avenv1.Vault
	for rows.Next() {
		v, err := scanVault(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, withCount(v.Vault))
	}
	return list, rows.Err()
}

// withCount fills note_count from the working copy.
func withCount(v *avenv1.Vault) *avenv1.Vault {
	if notes, err := vaultIndex(v.Path); err == nil {
		v.NoteCount = uint32(len(notes))
	}
	return v
}

func (s *Service) lock(id string) func() {
	m, _ := s.gitMu.LoadOrStore(id, &sync.Mutex{})
	mu := m.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func (s *Service) publish(v *avenv1.Vault) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_VaultUpserted{VaultUpserted: v}})
}
