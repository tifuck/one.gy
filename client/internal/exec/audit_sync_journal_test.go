package exec

import (
	"context"
	"errors"
	"strconv"
	"testing"

	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/reconcile"
	"github.com/tifuck/one.gy/client/internal/state"
)

func TestAuditRecoverAfterTombstone(t *testing.T) {
	f := setup(t, "standard")
	ctx := context.Background()
	x := f.exec("standard")
	x.Crash = func(point string, _ reconcile.OpKind) bool { return point == state.OpRemoteDone }
	if err := x.Execute(ctx, f.uploadOp("a", []byte("new"))); !errors.Is(err, ErrCrashed) {
		t.Fatalf("expected crash, got %v", err)
	}
	id := f.srv.Snapshot(&f.rootID)[0].ID
	f.srv.Delete("file", id)
	f.sync()
	x.Crash = nil
	if err := x.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	if n, err := f.db.GetNode(ctx, "file", id); err != nil || n != nil || f.row("a") != nil {
		t.Fatalf("replayed deleted node: %+v %v", n, err)
	}
}

func TestAuditGuardedReplaceRefusedByLegacyServer(t *testing.T) {
	f := setup(t, "e2ee")
	id := f.srv.AddFile(&f.rootID, "doc", []byte("old"))
	f.sync()
	op := f.uploadOp("doc", []byte("new"))
	op.RemoteID, op.ContentVersion, op.RequireSnapshot = id, 1, true
	if err := f.exec("e2ee").Execute(context.Background(), op); err == nil || string(f.remoteFile("doc")) != "old" {
		t.Fatalf("unguarded replace: %v", err)
	}
}

func TestAuditRemoteTrashRaces(t *testing.T) {
	ctx := context.Background()
	f := setup(t, "standard")
	dir := f.srv.AddFolder(&f.rootID, "dir")
	id := strconv.FormatInt(dir, 10)
	file := f.srv.AddFile(&dir, "a", []byte("old"))
	f.sync()
	n, _ := f.db.GetNode(ctx, "folder", id)
	old, _ := f.db.GetNode(ctx, "file", file)
	child := reconcile.Op{Kind: reconcile.TrashRemote, Path: "dir/a", EntryKind: localfs.KindFile, RemoteID: file, RemoteSeq: old.Seq}
	parent := reconcile.Op{Kind: reconcile.TrashRemote, Path: "dir", EntryKind: localfs.KindDir, RemoteID: id, RemoteSeq: n.Seq, RemoteDeletes: []reconcile.Op{child}}
	f.srv.EditFile(file, []byte("edited"))
	x := f.exec("standard")
	for _, op := range []reconcile.Op{parent,
		{Kind: reconcile.TrashRemote, Path: "dir/a", EntryKind: localfs.KindFile, RemoteID: file},
		{Kind: reconcile.MoveRemote, Path: "dir/b", EntryKind: localfs.KindFile, RemoteID: file, RemoteName: "b", ParentRemoteID: id},
		{Kind: reconcile.TrashRemote, Path: "dir", EntryKind: localfs.KindDir, RemoteID: id, RemoteSeq: n.Seq},
	} {
		if err := x.Execute(ctx, op); !errors.Is(err, ErrSuperseded) {
			t.Fatalf("%s should be superseded, got %v", op.Path, err)
		}
	}
	if string(f.remoteFile("dir/a")) != "edited" {
		t.Fatal("lost remote edit")
	}
}
