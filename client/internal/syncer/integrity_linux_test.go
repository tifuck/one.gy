package syncer

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/internal/fakeserver"
	"github.com/tifuck/one.gy/client/internal/reconcile"
)

func TestReviewedConflictCannotFollowPath(t *testing.T) {
	ctx := context.Background()
	srv := fakeserver.New(t, "u", "pw")
	root := srv.AddFolder(nil, "Root")
	d := newDevice(t, srv, "D", root, map[string]any{"conflict_policy": "ask"})
	id := srv.AddFile(&root, "doc", []byte("remote"))
	write := func(text string) {
		if err := os.WriteFile(filepath.Join(d.root, "doc"), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pass := func() {
		if err := d.pass(); err != nil {
			t.Fatal(err)
		}
	}
	write("local")
	pass()
	for _, verb := range []string{"keep_remote", "keep_local", "keep_both"} {
		open, _ := d.db.OpenIssues(ctx, d.syncID)
		if len(open) != 1 || open[0].Kind != "conflict" {
			t.Fatalf("expected conflict: %+v", open)
		}
		if err := d.run.Resolve(ctx, open[0], verb, ""); err != nil {
			t.Fatal(err)
		}
		if verb == "keep_local" {
			srv.EditFile(id, []byte("edited"))
		} else {
			write(verb)
		}
		pass()
	}
	open, _ := d.db.OpenIssues(ctx, d.syncID)
	if len(open) != 1 || readTree(d.root)["doc"] != "keep_both" {
		t.Fatal("stale decision applied")
	}
	write("final")
	pass()
	next, _ := d.db.OpenIssues(ctx, d.syncID)
	if len(next) != 1 || open[0].ID == next[0].ID {
		t.Fatal("new contents reused a reviewed issue ID")
	}
	if err := d.run.Resolve(ctx, next[0], "keep_remote", ""); err != nil {
		t.Fatal(err)
	}
	pass()
	if readTree(d.root)["doc"] != "edited" {
		t.Fatal("current decision did not apply")
	}
}

func TestReplacementTrashWaitsForUpload(t *testing.T) {
	srv := fakeserver.New(t, "u", "pw")
	root := srv.AddFolder(nil, "Root")
	d := newDevice(t, srv, "D", root, map[string]any{"initial": "local_source"})
	id := srv.AddFile(&root, "doc", []byte("remote"))
	p := filepath.Join(d.root, "doc")
	if err := os.WriteFile(p, []byte("local"), 0o644); err != nil {
		t.Fatal(err)
	}
	check := func() {
		if err := d.pass(); err != nil {
			t.Fatal(err)
		}
		if files := srv.Snapshot(&root); len(files) != 1 || files[0].ID != id || files[0].Trashed {
			t.Fatalf("trashed before replacement: %+v", files)
		}
	}
	d.run.QuietPeriod = func(int64) time.Duration { return time.Hour }
	check()
	d.run.QuietPeriod = func(int64) time.Duration { return 0 }
	d.run.retries["upload|doc"] = &retry{until: time.Now().Add(time.Hour)}
	check()
	delete(d.run.retries, "upload|doc")
	d.run.Crash = func(point string, kind reconcile.OpKind) bool {
		if kind == reconcile.Upload && point == "planned" {
			if err := os.WriteFile(p, []byte("changed"), 0o644); err != nil {
				t.Error(err)
			}
			d.run.QuietPeriod = func(int64) time.Duration { return time.Hour }
		}
		return false
	}
	check()
	d.run.Crash = nil
	d.run.QuietPeriod = func(int64) time.Duration { return 0 }
	if err := d.pass(); err != nil {
		t.Fatal(err)
	}
	files := srv.Snapshot(&root)
	if len(files) != 2 || files[0].Trashed == files[1].Trashed || (files[0].ID == id) != files[0].Trashed {
		t.Fatalf("replacement failed: %+v", files)
	}
}
