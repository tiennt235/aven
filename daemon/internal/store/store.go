// Package store is the daemon's SQLite database. Each module owns its own
// tables and registers its schema steps with Migrate.
package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite" // pure Go driver: keeps CGO_ENABLED=0 cross builds
)

// DB wraps *sql.DB.
type DB struct {
	*sql.DB
}

// Open opens (creating if needed) the database at path. Use ":memory:" in tests.
func Open(path string) (*DB, error) {
	dsn := path
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		dsn = "file:" + path
	}
	// _txlock=immediate: BeginTx takes the write lock at BEGIN, where
	// busy_timeout waits for it. A deferred transaction that reads and then
	// writes fails at once with SQLITE_BUSY when another connection wrote
	// meanwhile (SQLite cannot wait there without risking a deadlock):
	// Migrate did, racing the first writes of a daemon that took over busy
	// terminals (upgrade_daemon), and the daemon exited. Every transaction
	// here writes.
	dsn += "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	if path == ":memory:" {
		// Each connection to :memory: is a separate database.
		db.SetMaxOpenConns(1)
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`); err != nil {
		db.Close()
		return nil, err
	}
	return &DB{db}, nil
}

// OpenTest opens an in-memory database closed at test end.
func OpenTest(t interface {
	Fatal(...any)
	Cleanup(func())
}) *DB {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

// Migrate applies steps[v:] for module, where v is the number of steps
// already applied. Never edit or reorder applied steps; append new ones.
func (db *DB) Migrate(ctx context.Context, module string, steps []string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var v int
	err = tx.QueryRowContext(ctx, `SELECT version FROM schema_migrations WHERE module = ?`, module).Scan(&v)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if v > len(steps) {
		return fmt.Errorf("store: %s schema is version %d, newer than this daemon (%d)", module, v, len(steps))
	}
	for i := v; i < len(steps); i++ {
		if _, err := tx.ExecContext(ctx, steps[i]); err != nil {
			return fmt.Errorf("store: %s migration %d: %w", module, i+1, err)
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO schema_migrations(module, version) VALUES(?, ?)
		ON CONFLICT(module) DO UPDATE SET version = excluded.version`, module, len(steps)); err != nil {
		return err
	}
	return tx.Commit()
}
