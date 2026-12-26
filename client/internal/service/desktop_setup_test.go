//go:build !windows

package service

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/tifuck/one.gy/client/internal/exec"
	"github.com/tifuck/one.gy/client/internal/fakeserver"
	"github.com/tifuck/one.gy/client/internal/ignore"
	"github.com/zalando/go-keyring"
)

func TestDesktopWizardRulesAndFailedBackup(t *testing.T) {
	keyring.MockInit()
	srv := fakeserver.New(t, "carol", "pw")
	var reject atomic.Bool
	srv.Fault = func(method, path string) (int, bool) {
		if strings.HasSuffix(path, "/backup") && reject.Swap(false) {
			return 403, false
		}
		return 0, false
	}
	rc, _ := engineOn(t, srv, t.TempDir())
	rc.ok("account.authorize", map[string]any{"server": srv.URL, "username": "carol", "password": "pw", "device_name": "PC"})
	for i, original := range []string{"# handwritten\r\n-:*.private\r\n", "", ignore.DefaultRules()} {
		local := t.TempDir()
		rules := filepath.Join(local, ignore.FileName)
		absent := i == 2
		if !absent {
			if err := os.WriteFile(rules, []byte(original), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		v := rc.ok("syncs.validate", map[string]any{"local_path": local, "include_ignore_rules": true})
		if v["ignore_rules"] != original {
			t.Fatalf("rules for wizard: %v", v)
		}
		cfg := map[string]any{"local_path": local, "remote_folder_id": srv.AddFolder(nil, filepath.Base(local)), "type": "backup", "ignore_rules": original + "-:*.log\n", "original_ignore_rules": original}
		params := map[string]any{"config": cfg}
		reject.Store(true)
		if _, e := rc.call("syncs.create", params); e == nil || reject.Load() {
			t.Fatalf("expected backup mark failure, got %v", e)
		}
		if b, err := os.ReadFile(rules); (absent && !os.IsNotExist(err)) || (!absent && (err != nil || string(b) != original)) {
			t.Fatalf("rules after failed creation: %q, %v", b, err)
		}
		if _, err := os.Stat(filepath.Join(local, ".onegy", "sync.json")); !os.IsNotExist(err) {
			t.Fatalf("marker after failed creation: %v", err)
		}
		if i == 0 {
			cfg["original_ignore_rules"] = "stale"
			if _, e := rc.call("syncs.create", params); e == nil {
				t.Fatal("stale edit overwrote rules")
			}
			delete(cfg, "ignore_rules")
			delete(cfg, "original_ignore_rules")
		} else {
			original = cfg["ignore_rules"].(string)
		}
		rc.ok("syncs.create", params)
		if b, err := os.ReadFile(rules); err != nil || string(b) != original {
			t.Fatalf("created with rules %q, %v", b, err)
		}
	}
}

func TestDesktopConcurrentSettings(t *testing.T) {
	ctx := context.Background()
	s, err := New(ctx, Options{StateDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer s.db.Close()
	patches := []string{`{"parallel_up":3}`, `{"parallel_down":4}`, `{"defaults":{"debris_days":7}}`, `{"defaults":{"thumbnails":false}}`}
	start := make(chan struct{})
	done := make(chan error, len(patches))
	for _, patch := range patches {
		go func() {
			<-start
			_, err := s.settingsSet(ctx, json.RawMessage(`{"patch":`+patch+`}`))
			done <- err
		}()
	}
	close(start)
	for range patches {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	st, err := s.loadSettings(ctx)
	if err != nil || st != s.settings() || st.ParallelUp != 3 || st.ParallelDown != 4 || st.Defaults.DebrisDays != 7 || st.Defaults.Thumbnails {
		t.Fatalf("lost patch: %+v, %v", st, err)
	}
}

func TestDesktopBusyIndependentOfStatusLabel(t *testing.T) {
	ctx := context.Background()
	s, err := New(ctx, Options{StateDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer s.db.Close()
	tr, transferCtx := s.pool.Begin(ctx, "", exec.Down, "manual", 10, true, nil)
	if err := tr.Start(transferCtx); err != nil {
		t.Fatal(err)
	}
	if st := s.status(ctx); st["state"] == "syncing" || st["busy"] != true {
		t.Fatalf("busy transfer masked by status: %v", st)
	}
	tr.Finish(nil)
	if st := s.status(ctx); st["busy"] != false {
		t.Fatalf("still busy: %v", st)
	}
}
