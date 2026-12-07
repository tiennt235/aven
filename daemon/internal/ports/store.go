package ports

import (
	"context"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Schema of the "ports" module. User-started forwards and auto-forward
// flags survive restarts; auto forwards are recreated by polling.
var migrations = []string{
	`CREATE TABLE ports_forwards (
		id          TEXT PRIMARY KEY,
		machine_id  TEXT NOT NULL,
		remote_host TEXT NOT NULL,
		remote_port INTEGER NOT NULL,
		local_port  INTEGER NOT NULL,
		UNIQUE (machine_id, remote_host, remote_port)
	)`,
	`CREATE TABLE ports_auto_forward (machine_id TEXT PRIMARY KEY)`,
}

// restore loads saved forwards (WAITING until a probe reaches their
// machine) and auto-forward flags. Called from New.
func (s *Service) restore(ctx context.Context) error {
	db := s.opts.DB
	if err := db.Migrate(ctx, "ports", migrations); err != nil {
		return err
	}
	if s.opts.Dialer == nil {
		return nil // not the host: keep the rows for when it is
	}
	type row struct {
		id    string
		key   fwdKey
		local uint32
	}
	rows, err := db.QueryContext(ctx, `SELECT id, machine_id, remote_host, remote_port, local_port FROM ports_forwards`)
	if err != nil {
		return err
	}
	var saved []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.key.machine, &r.key.host, &r.key.port, &r.local); err != nil {
			rows.Close()
			return err
		}
		saved = append(saved, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	var machines []string
	rows, err = db.QueryContext(ctx, `SELECT machine_id FROM ports_auto_forward`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			rows.Close()
			return err
		}
		machines = append(machines, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range saved {
		// The same local port when it is still free, else any.
		ln, err := listenLocal(0, r.local)
		if err != nil {
			continue
		}
		f := s.addForwardLocked(r.id, r.key, ln, false, avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING)
		if f.pb.LocalPort != r.local {
			_ = s.saveForward(f.pb)
		}
	}
	if caller, ok := s.opts.Dialer.(Caller); ok {
		for _, m := range machines {
			s.startAutoLocked(caller, m)
		}
	}
	return nil
}

func (s *Service) saveForward(f *avenv1.PortForward) error {
	if s.opts.DB == nil {
		return nil
	}
	_, err := s.opts.DB.Exec(`INSERT INTO ports_forwards (id, machine_id, remote_host, remote_port, local_port) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET local_port = excluded.local_port`,
		f.Id, f.MachineId, f.RemoteHost, f.RemotePort, f.LocalPort)
	return err
}

func (s *Service) deleteForward(id string) error {
	if s.opts.DB == nil {
		return nil
	}
	_, err := s.opts.DB.Exec(`DELETE FROM ports_forwards WHERE id = ?`, id)
	return err
}

func (s *Service) saveAuto(machine string, on bool) error {
	if s.opts.DB == nil {
		return nil
	}
	var err error
	if on {
		_, err = s.opts.DB.Exec(`INSERT OR IGNORE INTO ports_auto_forward (machine_id) VALUES (?)`, machine)
	} else {
		_, err = s.opts.DB.Exec(`DELETE FROM ports_auto_forward WHERE machine_id = ?`, machine)
	}
	return err
}
