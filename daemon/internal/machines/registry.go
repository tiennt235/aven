package machines

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

var schema = []string{
	// target: the SshTarget or CoderTarget, protobuf-encoded.
	// want_connected: reconnect at daemon start.
	`CREATE TABLE machines (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		kind INTEGER NOT NULL,
		target BLOB NOT NULL,
		want_connected INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	)`,
}

// record is the stored part of a Machine.
type record struct {
	id, name      string
	kind          avenv1.MachineKind
	ssh           *avenv1.SshTarget
	coder         *avenv1.CoderTarget
	wantConnected bool
	createdAt     int64
}

func (r *record) machine() *avenv1.Machine {
	m := &avenv1.Machine{Id: r.id, Name: r.name, Kind: r.kind, CreatedAtUnixMs: r.createdAt, State: avenv1.MachineState_MACHINE_STATE_DISCONNECTED}
	switch {
	case r.ssh != nil:
		m.Target = &avenv1.Machine_Ssh{Ssh: r.ssh}
	case r.coder != nil:
		m.Target = &avenv1.Machine_Coder{Coder: r.coder}
	}
	return m
}

const recordCols = `id, name, kind, target, want_connected, created_at`

func scanRecord(row interface{ Scan(...any) error }) (*record, error) {
	r := &record{}
	var blob []byte
	if err := row.Scan(&r.id, &r.name, &r.kind, &blob, &r.wantConnected, &r.createdAt); err != nil {
		return nil, err
	}
	switch r.kind {
	case avenv1.MachineKind_MACHINE_KIND_SSH:
		r.ssh = &avenv1.SshTarget{}
		if err := proto.Unmarshal(blob, r.ssh); err != nil {
			return nil, err
		}
	case avenv1.MachineKind_MACHINE_KIND_CODER:
		r.coder = &avenv1.CoderTarget{}
		if err := proto.Unmarshal(blob, r.coder); err != nil {
			return nil, err
		}
	}
	return r, nil
}

func (s *Service) records(ctx context.Context) ([]*record, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+recordCols+` FROM machines ORDER BY created_at, rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*record
	for rows.Next() {
		r, err := scanRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Service) record(ctx context.Context, id string) (*record, error) {
	r, err := scanRecord(s.db.QueryRowContext(ctx, `SELECT `+recordCols+` FROM machines WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("unknown machine %q", id)
	}
	return r, err
}

func (s *Service) insert(ctx context.Context, req *avenv1.AddMachineRequest) (*record, error) {
	r := &record{id: ids.New("mch"), name: strings.TrimSpace(req.GetName()), createdAt: time.Now().UnixMilli()}
	var target proto.Message
	switch {
	case req.GetSsh() != nil:
		t := proto.Clone(req.GetSsh()).(*avenv1.SshTarget)
		t.Host = strings.TrimSpace(t.Host)
		if t.Host == "" {
			return nil, rpc.InvalidArgument("ssh host is required")
		}
		if t.Port > 65535 {
			return nil, rpc.InvalidArgument("bad port %d", t.Port)
		}
		r.kind, r.ssh, target = avenv1.MachineKind_MACHINE_KIND_SSH, t, t
		if r.name == "" {
			r.name = t.Host
		}
	case req.GetCoder() != nil:
		t := proto.Clone(req.GetCoder()).(*avenv1.CoderTarget)
		r.kind, r.coder, target = avenv1.MachineKind_MACHINE_KIND_CODER, t, t
		if r.name == "" {
			r.name = t.Workspace
		}
	default:
		return nil, rpc.InvalidArgument("a target (ssh or coder) is required")
	}
	if r.name == "" {
		return nil, rpc.InvalidArgument("name is required")
	}
	blob, err := proto.Marshal(target)
	if err != nil {
		return nil, err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO machines(`+recordCols+`) VALUES(?, ?, ?, ?, 0, ?)`,
		r.id, r.name, int32(r.kind), blob, r.createdAt)
	if err != nil {
		return nil, err
	}
	return r, nil
}

func (s *Service) setWantConnected(ctx context.Context, id string, want bool) error {
	_, err := s.db.ExecContext(ctx, `UPDATE machines SET want_connected = ? WHERE id = ?`, want, id)
	return err
}

func (s *Service) deleteRecord(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM machines WHERE id = ?`, id)
	return err
}
