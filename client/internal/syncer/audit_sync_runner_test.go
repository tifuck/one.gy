package syncer

import (
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/internal/ignore"
	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/reconcile"
	"github.com/tifuck/one.gy/client/internal/scan"
)

func TestAuditReviewedMassDelete(t *testing.T) {
	in := &reconcile.Input{
		Config: reconcile.Config{Type: "two_way", Initial: "local_source", PropagateDeletes: true},
		Local:  &scan.Tree{Entries: map[string]*scan.Entry{}, Rules: ignore.NewSet()},
		Remote: reconcile.Remote{Nodes: []reconcile.RemoteNode{
			{ID: "1", Kind: localfs.KindDir, Name: "docs", NameOK: true},
			{ID: "a", ParentID: "1", Name: "x", NameOK: true, Kind: localfs.KindFile, Seq: 4},
		}},
	}
	review := reviewedPlan(in).Issues[0].Review
	in.Config.MassDeleteLocal = "apply:" + review
	if review == "" || len(reviewedPlan(in).Ops) != 1 {
		t.Fatal("matching approval not applied")
	}
	original := in.Remote.Nodes[1]
	for _, field := range []string{"path", "id", "seq", "version"} {
		child := original
		switch field {
		case "path":
			child.Name = "y"
		case "id":
			child.ID = "b"
		case "seq":
			child.Seq++
		case "version":
			child.ContentVersion++
		}
		in.Remote.Nodes[1] = child
		if p := reviewedPlan(in); len(p.Ops) != 0 || len(p.Issues) != 1 || p.Issues[0].Review == review {
			t.Fatalf("decision followed changed %s: %+v", field, p)
		}
	}
	in.Config.Type = "mirror"
	in.Remote.Nodes = nil
	in.Local.Entries["x"] = &scan.Entry{Kind: localfs.KindFile, ID: "id", SHA256: "old"}
	in.Config.MassDeleteRemote = "apply:" + reviewedPlan(in).Issues[0].Review
	in.Local.Entries["x"].SHA256 = "new"
	if len(reviewedPlan(in).Ops) != 0 {
		t.Fatal("decision followed changed local contents")
	}
}

func TestAuditManualContinuation(t *testing.T) {
	r := NewRunner(&Env{Settings: func() Settings { return Settings{} }}, "s")
	cfg := Config{}
	cfg.Schedule.Mode = "manual"
	now := time.Now()
	r.Wake()
	if run, _ := r.due(now, cfg, now); run {
		t.Fatal("ordinary change started manual sync")
	}
	r.nextRun = now.Add(time.Second)
	if run, wait := r.due(now, cfg, now); run || wait > time.Second {
		t.Fatalf("wrong continuation deadline: %v %v", run, wait)
	}
	if run, _ := r.due(r.nextRun, cfg, now); !run {
		t.Fatal("manual run stopped before deferred work")
	}
}
