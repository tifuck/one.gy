package scan

import (
	"context"
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/state"
)

// A filesystem without a change time cannot vouch for a cached hash, even
// when the apparent mtime predates the cache by much more than racyWindow.
func TestMissingChangeTimeRequiresRead(t *testing.T) {
	old := time.Now().Add(-time.Hour).UnixNano()
	row := &state.LocalCacheRow{LocalFID: "id", Size: 3, MtimeNs: old, PlainSHA256: "stale", HashedAt: time.Now().UTC().Format(time.RFC3339)}
	s := scanner{Options: Options{Root: t.TempDir()}, ctx: context.Background(),
		t:     &Tree{Entries: map[string]*Entry{}, Stalled: map[string]string{}},
		cache: map[string]*state.LocalCacheRow{"same": row}, byFID: map[localfs.FileID]*state.LocalCacheRow{"id": row}}
	for _, name := range []string{"same", "moved"} {
		e := &Entry{Kind: localfs.KindFile, ID: "id", Size: 3, MtimeNs: old}
		// Simulate disappearance before open: the read must fail, not return stale bytes.
		if err := s.hash(name, e, localfs.Info{}); err != nil || !s.t.IsStalled(name) || e.SHA256 != "" {
			t.Fatalf("%s: stale cache accepted: %+v, %v", name, e, err)
		}
	}
}
