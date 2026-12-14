package store

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMigrateIsIncremental(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.db")
	ctx := context.Background()
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	steps := []string{`CREATE TABLE t (a TEXT)`}
	if err := db.Migrate(ctx, "m", steps); err != nil {
		t.Fatal(err)
	}
	db.Close()

	db, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	steps = append(steps, `ALTER TABLE t ADD COLUMN b TEXT`)
	if err := db.Migrate(ctx, "m", steps); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO t(a, b) VALUES('x', 'y')`); err != nil {
		t.Fatal(err)
	}
	if err := db.Migrate(ctx, "m", steps[:1]); err == nil {
		t.Fatal("older daemon should refuse a newer schema")
	}
}

// Transactions that read, then write, while other connections write:
// each waits its turn (busy_timeout) instead of failing with SQLITE_BUSY.
// Deferred transactions failed here within a few iterations.
func TestTransactionsWaitForWriters(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := context.Background()
	if _, err := db.Exec(`CREATE TABLE w (n INTEGER)`); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				// The writers only make the database busy; what is under
				// test is Migrate below. On Windows CI they can starve
				// each other past busy_timeout (SQLITE_BUSY on a plain
				// INSERT), which says nothing about the migrations, so a
				// busy writer just tries again. Any other error fails.
				if _, err := db.Exec(`INSERT INTO w(n) VALUES(1)`); err != nil && !strings.Contains(err.Error(), "SQLITE_BUSY") {
					t.Error(err)
					return
				}
				time.Sleep(time.Millisecond)
			}
		}()
	}
	defer func() { close(stop); wg.Wait() }()
	for i := 0; i < 200; i++ {
		if err := db.Migrate(ctx, fmt.Sprint("m", i), []string{fmt.Sprintf(`CREATE TABLE t%d (a TEXT)`, i)}); err != nil {
			t.Fatalf("migrate %d: %v", i, err)
		}
		// Unchanged: the version check reads, the upsert writes.
		if err := db.Migrate(ctx, fmt.Sprint("m", i), []string{fmt.Sprintf(`CREATE TABLE t%d (a TEXT)`, i)}); err != nil {
			t.Fatalf("migrate %d again: %v", i, err)
		}
	}
}
