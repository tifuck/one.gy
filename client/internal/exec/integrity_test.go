package exec

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/reconcile"
	"github.com/tifuck/one.gy/client/internal/scan"
	"github.com/tifuck/one.gy/client/internal/state"
)

func TestHeldResultsSurviveClearAndEviction(t *testing.T) {
	p := NewPool()
	m := NewManual(&Env{Pool: p}, t.TempDir())
	finish := func(hold bool) *Transfer {
		tr, _ := p.Begin(context.Background(), "", Up, "doc", 1, true, nil)
		if hold {
			tr.pending = &heldUpload{}
		}
		tr.setResult(&UploadResult{FileID: "file"})
		tr.Finish(nil)
		return tr
	}
	first, second := finish(true), finish(true)
	for i := 0; i < keepFinished+100; i++ {
		finish(false)
	}
	p.ClearCompleted()
	if got := p.List(""); len(got) != 2 || got[0].Result == nil || got[0].Result.FileID != "file" {
		t.Fatalf("missing results: %+v", got)
	}
	m.Ack([]string{first.ID()})
	p.ClearCompleted()
	if got := p.List(""); len(got) != 1 || got[0].ID != second.ID() {
		t.Fatalf("unexpected after ack: %+v", got)
	}
	second.finished = time.Now().Add(-resultHold)
	p.ClearCompleted()
	if len(p.List("")) != 0 {
		t.Fatal("expired result still pinned")
	}
}

func TestFolderDeleteChecksEveryChild(t *testing.T) {
	for _, scenario := range []string{"ignored", "late", "unchanged"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			f := setup(t, "standard")
			x := f.exec("standard")
			var base []*state.SyncedRow
			if scenario == "ignored" {
				f.write(".onegyignore", []byte("-:private\n"))
				f.write("d/private/secret", []byte("never synced"))
				base = append(base, &state.SyncedRow{SyncID: "s1", RelPath: "d", Kind: "folder", RemoteID: "77"})
				if err := f.db.Tx(ctx, func(tx *sql.Tx) error { return state.PutSynced(tx, base[0]) }); err != nil {
					t.Fatal(err)
				}
			} else {
				f.write("d/a/b", []byte("planned"))
			}
			tree, err := scan.Run(ctx, scan.Options{Root: f.root, FSKind: "ext4"})
			if err != nil {
				t.Fatal(err)
			}
			x.Rules = tree.Rules
			plan := reconcile.Reconcile(&reconcile.Input{Config: reconcile.Config{Type: "mirror", PropagateDeletes: true, MassDeleteCount: 50}, Local: tree, Base: base})
			if len(plan.Ops) != 1 || plan.Ops[0].Kind != reconcile.DeleteLocal {
				t.Fatalf("plan: %+v", plan)
			}
			if scenario == "late" {
				f.write("d/a/late", []byte("not planned"))
			}
			err = x.Execute(ctx, plan.Ops[0])
			if scenario == "unchanged" {
				if err != nil {
					t.Fatal(err)
				}
			} else if !errors.Is(err, ErrSuperseded) {
				t.Fatalf("folder with unplanned contents not protected: %v", err)
			}
		})
	}
}

func TestRecoverRejectsCorruptPlaintext(t *testing.T) {
	for _, crashAt := range []int{1, 2} {
		ctx := context.Background()
		f := setup(t, "standard")
		id := f.srv.AddFile(&f.rootID, "doc", []byte("remote"))
		f.sync()
		n, _ := f.db.GetNode(ctx, "file", id)
		op := reconcile.Op{Kind: reconcile.Download, Path: "doc", EntryKind: localfs.KindFile, RemoteID: id, RemoteName: "doc",
			ContentVersion: n.ContentVersion, PayloadChecksum: n.PayloadChecksum, Local: f.write("doc", []byte("original"))}
		x := f.exec("standard")
		staged := 0
		x.Crash = func(point string, _ reconcile.OpKind) bool {
			if point == "staged" {
				staged++
			}
			return staged == crashAt
		}
		if err := x.Execute(ctx, op); !errors.Is(err, ErrCrashed) {
			t.Fatalf("wanted staged crash: %v", err)
		}
		plain, _ := filepath.Glob(filepath.Join(f.root, ".onegy", "tmp", "*.plain"))
		if len(plain) != 1 || os.WriteFile(plain[0], []byte("broken"), 0o600) != nil {
			t.Fatal("cannot alter staged plaintext")
		}
		x.Crash = nil
		if err := x.Recover(ctx); err != nil {
			t.Fatal(err)
		}
		if b, _ := os.ReadFile(filepath.Join(f.root, "doc")); string(b) != "original" || f.row("doc") != nil {
			t.Fatalf("recovery committed corrupt bytes or lost original: %q", b)
		}
	}
}
