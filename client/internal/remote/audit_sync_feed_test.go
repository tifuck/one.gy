package remote

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/tifuck/one.gy/client/internal/api"
)

type feedClient struct {
	Keys
	client *api.Client
}

func (f feedClient) Client() (*api.Client, error) { return f.client, nil }

func TestAuditRunnerConsumesOversizedFeed(t *testing.T) {
	ctx := context.Background()
	tree, _, db := setup(t)
	if _, err := tree.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/apiv1/sync/tree":
			fmt.Fprint(w, `{"as_of_seq":100,"folders":[{"type":"folder","id":7,"seq":100}]}`)
		case "/apiv1/sync/changes":
			if r.URL.Query().Get("cursor") == "100" {
				fmt.Fprint(w, `{"next_cursor":100}`)
				return
			}
			w.Header().Set("Content-Length", "67108865")
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c, err := api.New(srv.URL, api.Options{Transport: srv.Client().Transport})
	if err != nil {
		t.Fatal(err)
	}
	c.SetToken("dev_test")
	tree.acct = feedClient{tree.acct, c}
	calls := 0
	poller := NewPoller(tree)
	poller.OnApplied = func() { calls++ }
	for _, want := range []bool{true, false} {
		if changed, err := tree.Sync(ctx); changed != want || err != nil {
			t.Fatalf("sync: changed=%v, err=%v", changed, err)
		}
	}
	if n, err := db.GetNode(ctx, "folder", "7"); err != nil || n == nil || calls != 1 {
		t.Fatalf("snapshot: node=%+v err=%v notifications=%d", n, err, calls)
	}
}
