package reconcile

import "testing"

func TestAuditPartialInitialAndReplacement(t *testing.T) {
	w := newWorld().bf("kept", "old", "L", "abc", 2).lf("kept", "L", "abc").rf("new", "root", "kept", "abc", 1, 4).
		rf("extra", "root", "extra", "def", 1, 5)
	w.cfg.Initial = "local_source"
	p := w.plan(t)
	eq(t, "partial initialization", summary(p), "link kept", "trash_remote extra")
	if o := opOf(t, p, Link); o.RemoteID != "new" || o.ContentVersion != 1 || o.SHA256 != "abc" {
		t.Fatalf("replacement link: %+v", o)
	}
	w.cfg.Initialized = true
	eq(t, "after convergence", summary(w.plan(t)), "link kept", "download extra")
}

func TestAuditAutomaticReplacementRequiresSnapshot(t *testing.T) {
	for _, typ := range []string{"two_way", "backup", "archive"} {
		w := newWorld().bf("f", "id", "L", "base", 1).lf("f", "L", "local").rf("id", "root", "f", "remote", 2, 7)
		w.cfg.Type, w.cfg.ConflictPolicy, w.cfg.Versioning = typ, "prefer_local", true
		if o := opOf(t, w.plan(t), Upload); !o.RequireSnapshot || o.ContentVersion != 2 {
			t.Fatalf("%s: %+v", typ, o)
		}
		w.base = nil
		w.cfg.Initial = "local_source"
		if !opOf(t, w.plan(t), Upload).RequireSnapshot {
			t.Fatalf("unguarded initial replacement: %s", typ)
		}
	}
}

func TestAuditFolderDeletionKeepsChildPreconditions(t *testing.T) {
	w := folderWorld().rd("f1", "root", "d", 1).rf("u1", "f1", "x.txt", "hx", 1, 0).rf("u2", "f1", "y.txt", "hy", 1, 7)
	o := opOf(t, w.plan(t), TrashRemote)
	if !o.RequireEmpty || len(o.RemoteDeletes) != 2 || o.RemoteDeletes[0].RemoteSeq != 0 || o.RemoteDeletes[1].RemoteSeq != 7 {
		t.Fatalf("subtree preconditions: %+v", o)
	}
	w.rules = "-:*.tmp\n"
	w.rf("u3", "f1", "private.tmp", "private", 1, 8)
	eq(t, "excluded child protects parent", summary(w.plan(t)), "trash_remote d/x.txt", "trash_remote d/y.txt")
	w.base = nil
	w.cfg.Initial = "local_source"
	eq(t, "excluded child on first sync", summary(w.plan(t)), "trash_remote d/x.txt", "trash_remote d/y.txt")
}
