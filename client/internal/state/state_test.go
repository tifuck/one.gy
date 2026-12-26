package state

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestSyncControlAndRunnerDoNotOverwriteEachOther(t *testing.T) {
	ctx := context.Background()
	db, err := Open(filepath.Join(t.TempDir(), "engine.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r := &SyncRow{ID: "s", Name: "A", LocalRoot: "/x", Type: "two_way", Encryption: "e2ee", Config: "{}", State: "paused", Paused: true}
	if err := db.PutSync(ctx, r); err != nil {
		t.Fatal(err)
	}
	if err := db.SetSyncPaused(ctx, r.ID, false); err != nil {
		t.Fatal(err)
	}
	if ok, err := db.SetSyncStatus(ctx, r.ID, "up_to_date", "now"); !ok || err != nil {
		t.Fatalf("status: %v %v", ok, err)
	}
	r.Name = "renamed"
	if err := db.SetSyncConfig(ctx, r); err != nil {
		t.Fatal(err)
	}
	got, err := db.GetSync(ctx, r.ID)
	if err != nil || got == nil || got.Paused || got.LastSyncedAt != "now" || got.Name != r.Name {
		t.Fatalf("lost concurrent update: %+v %v", got, err)
	}
	if err := db.DeleteSync(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	if ok, err := db.SetSyncStatus(ctx, r.ID, "paused", ""); ok || err != nil {
		t.Fatalf("removed sync: %v %v", ok, err)
	}
}

func TestMigrateReopenAndSyncUpsertKeepsChildren(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "engine.db")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	var mode string
	db.QueryRow(`PRAGMA journal_mode`).Scan(&mode)
	var fk, syncMode int
	db.QueryRow(`PRAGMA foreign_keys`).Scan(&fk)
	db.QueryRow(`PRAGMA synchronous`).Scan(&syncMode)
	if mode != "wal" || fk != 1 || syncMode != 2 {
		t.Fatalf("pragmas: journal=%s fk=%d synchronous=%d", mode, fk, syncMode)
	}
	r := &SyncRow{ID: "s_1", Name: "A", LocalRoot: "/x", Type: "two_way", Encryption: "e2ee", Config: "{}", State: "scanning", CreatedAt: "t"}
	if err := db.PutSync(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO synced (sync_id, rel_path, kind) VALUES ('s_1', 'a.txt', 'file')`); err != nil {
		t.Fatal(err)
	}
	r.Paused = true
	if err := db.PutSync(ctx, r); err != nil {
		t.Fatal(err)
	}
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM synced`).Scan(&n)
	if n != 1 {
		t.Fatal("updating a sync wiped its base state")
	}
	db.Close()

	db, err = Open(path) // migrations are idempotent
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	got, _ := db.GetSync(ctx, "s_1")
	if got == nil || !got.Paused {
		t.Fatalf("sync after reopen %+v", got)
	}
	if err := db.DeleteSync(ctx, "s_1"); err != nil {
		t.Fatal(err)
	}
	db.QueryRow(`SELECT COUNT(*) FROM synced`).Scan(&n)
	if n != 0 {
		t.Fatal("delete did not cascade")
	}
}

// IPC reads do not wait for a running write transaction, and cannot write.
func TestReadersBesideAWrite(t *testing.T) {
	ctx := context.Background()
	db, err := Open(filepath.Join(t.TempDir(), "engine.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.PutSync(ctx, &SyncRow{ID: "s", Name: "S", LocalRoot: "/x", Type: "two_way", Encryption: "e2ee", Config: "{}", State: "scanning", CreatedAt: "t"})
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`UPDATE sync SET name = 'T'`); err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	rows, err := db.Read().ListSyncs(short)
	if err != nil || len(rows) != 1 || rows[0].Name != "S" {
		t.Fatalf("read beside a write: %v %v", rows, err)
	}
	tx.Commit()
	if rows, _ = db.Read().ListSyncs(ctx); rows[0].Name != "T" {
		t.Fatal("reader did not see the commit")
	}
	if err := db.Read().PutSync(ctx, rows[0]); err == nil {
		t.Fatal("a reader wrote")
	}
}
