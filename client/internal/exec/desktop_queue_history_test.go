package exec

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDesktopPausedWaiterResumesInQueue(t *testing.T) {
	p := NewPool()
	var event TransferView
	p.Notify = func(v TransferView) { event = v }
	tr, ctx := p.Begin(context.Background(), "", Down, "a", 10, true, nil)
	p.SetPaused(tr.ID(), "", true)
	if event.State != TPaused || len(p.List(TPaused)) != 1 || len(p.List(TActive)) != 1 || len(p.List(TQueued)) != 0 {
		t.Fatalf("paused waiter not resumable: %+v", event)
	}
	p.SetPaused(tr.ID(), "", false)
	if event.State != TQueued || len(p.List(TQueued)) != 1 || len(p.List(TActive)) != 0 {
		t.Fatalf("resumed without a slot: %+v", event)
	}
	if err := tr.Start(ctx); err != nil || event.State != TActive {
		t.Fatalf("start: %+v, %v", event, err)
	}
	tr.Finish(nil)
}

func TestDesktopManualDownloadCollisionHistory(t *testing.T) {
	f := setup(t, "e2ee")
	id := f.srv.AddFile(&f.rootID, "a.txt", []byte("new"))
	f.sync()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	finished := make(chan TransferView, 1)
	f.env.Pool.Finished = func(v TransferView) { finished <- v }
	if _, err := ManualDownload(context.Background(), f.env, []string{id}, dir); err != nil {
		t.Fatal(err)
	}
	select {
	case v := <-finished:
		if v.State != TDone || v.Path != "a (2).txt" || f.env.Pool.List(TDone)[0].Path != v.Path {
			t.Fatalf("history: %+v", v)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("download did not finish")
	}
	for name, want := range map[string]string{"a.txt": "old", "a (2).txt": "new"} {
		if got, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(got) != want {
			t.Fatalf("%s: %q, %v", name, got, err)
		}
	}
}
