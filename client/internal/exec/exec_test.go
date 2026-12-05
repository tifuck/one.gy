package exec

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/e2ee"
	"github.com/tifuck/one.gy/client/internal/account"
	"github.com/tifuck/one.gy/client/internal/api"
	"github.com/tifuck/one.gy/client/internal/fakeserver"
	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/logx"
	"github.com/tifuck/one.gy/client/internal/reconcile"
	"github.com/tifuck/one.gy/client/internal/remote"
	"github.com/tifuck/one.gy/client/internal/state"
)

type acct struct {
	c  *api.Client
	mk []byte
}

func (a *acct) Client() (*api.Client, error) { return a.c, nil }
func (a *acct) MasterKey() ([]byte, error)   { return append([]byte(nil), a.mk...), nil }

func (a *acct) TreeKey(int64) ([]byte, bool) { return nil, false }
func (a *acct) NewKey(context.Context) (*account.NewKey, error) {
	k, _ := e2ee.RandomBytes(e2ee.KeySize)
	w, n, err := e2ee.WrapKey(k, a.mk)
	return &account.NewKey{Key: k, Wrap: e2ee.EncodeBase64(w), Nonce: e2ee.EncodeBase64(n)}, err
}

type fixture struct {
	t      *testing.T
	srv    *fakeserver.Server
	db     *state.DB
	env    *Env
	root   string
	rootID int64
}

func setup(t *testing.T, enc string) *fixture {
	t.Helper()
	if fi, err := os.Stat("/dev/shm"); err == nil && fi.IsDir() { // fsync is slow on some test disks
		d, _ := os.MkdirTemp("/dev/shm", "onegy-exec-")
		t.Cleanup(func() { os.RemoveAll(d) })
		t.Setenv("TMPDIR", d)
	}
	srv := fakeserver.New(t, "u", "pw")
	dir := t.TempDir()
	db, err := state.Open(filepath.Join(dir, "engine.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	ctx := context.Background()
	db.PutAccount(ctx, &state.Account{ServerURL: srv.URL, Username: "u", SignedIn: true})
	c, _ := api.New(srv.URL, api.Options{Version: "0.1.0", Transport: srv.Client().Transport, MaxRetries: -1})
	c.SetToken(srv.DeviceToken())
	a := &acct{c: c, mk: srv.MasterKey()}
	f := &fixture{t: t, srv: srv, db: db, root: filepath.Join(dir, "root")}
	os.MkdirAll(filepath.Join(f.root, ".onegy"), 0o700)
	f.rootID = srv.AddFolder(nil, "Root")
	f.env = &Env{DB: db, Tree: remote.New(db, a), Acct: a, Pool: NewPool(),
		Caps: func(ctx context.Context) (*api.Capabilities, error) { return c.Capabilities(ctx) }}
	db.PutSync(ctx, &state.SyncRow{ID: "s1", Name: "s", LocalRoot: f.root, RemoteRootID: &f.rootID, Type: "two_way", Encryption: enc,
		Config: "{}", FSKind: "ext4", CaseSensitive: true, CreatedAt: "x"})
	f.sync()
	return f
}

func (f *fixture) sync() {
	if _, err := f.env.Tree.Sync(context.Background()); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) exec(enc string) *Executor {
	return New(f.env, Sync{ID: "s1", Root: f.root, RootID: &f.rootID, Encryption: enc, FSKind: "ext4", KeepExecBit: true})
}

func (f *fixture) write(rel string, data []byte) *reconcile.Expect {
	p := filepath.Join(f.root, rel)
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, data, 0o644); err != nil {
		f.t.Fatal(err)
	}
	in, _ := localfs.Lstat(p)
	return &reconcile.Expect{Kind: localfs.KindFile, ID: in.ID, Size: in.Size, MtimeNs: in.MtimeNs}
}

func sum(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

func (f *fixture) uploadOp(rel string, data []byte) reconcile.Op {
	e := f.write(rel, data)
	return reconcile.Op{Kind: reconcile.Upload, Path: rel, EntryKind: localfs.KindFile, RemoteName: filepath.Base(rel), Size: e.Size,
		SHA256: sum(data), Local: e}
}

// remoteFile returns the live remote file at name (decrypted).
func (f *fixture) remoteFile(name string) []byte {
	for _, e := range f.srv.Snapshot(&f.rootID) {
		if e.Path == name && !e.Trashed && e.Kind == "file" {
			return e.Plain
		}
	}
	return nil
}

func (f *fixture) row(rel string) *state.SyncedRow {
	var r *state.SyncedRow
	f.db.Tx(context.Background(), func(tx *sql.Tx) (err error) {
		r, err = state.SyncedAt(tx, "s1", rel)
		return err
	})
	return r
}

func TestUploadSessionResumesFromSpool(t *testing.T) {
	f := setup(t, "standard")
	f.srv.SmallUploadMax, f.srv.ChunkSize = 1000, 1000 // 5 parts of plaintext
	data := bytes.Repeat([]byte("0123456789"), 450)
	op := f.uploadOp("big.bin", data)
	x := f.exec("standard")
	var mu sync.Mutex
	f.srv.Fault = func(method, path string) (int, bool) {
		mu.Lock()
		defer mu.Unlock()
		if method == "PUT" && strings.HasSuffix(path, "/parts/2") && f.srv.Requests[method+" "+path] == 1 {
			return -1, false // network drops while part 2 is sent
		}
		return 0, false
	}
	err := x.Execute(context.Background(), op)
	if !errors.Is(err, api.ErrOffline) {
		t.Fatalf("want offline, got %v", err)
	}
	f.srv.Fault = nil
	if err := x.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := f.remoteFile("big.bin"); !bytes.Equal(got, data) {
		t.Fatalf("remote content %d bytes", len(got))
	}
	for i, want := range []int{1, 1, 2, 1, 1} { // parts 0,1 were not resent
		if n := f.srv.Requests["PUT /apiv1/sync/uploads/sess-1/parts/"+string(rune('0'+i))]; n != want {
			t.Fatalf("part %d sent %d times, want %d", i, n, want)
		}
	}
	if r := f.row("big.bin"); r == nil || r.PlainSHA256 != sum(data) {
		t.Fatalf("synced row %+v", r)
	}
	if _, err := os.Stat(x.spoolDir(1)); !os.IsNotExist(err) {
		t.Fatal("spool left behind")
	}
}

func TestNonceRuleLostSpoolRestarts(t *testing.T) {
	f := setup(t, "e2ee")
	f.srv.SmallUploadMax = 100
	data := bytes.Repeat([]byte("x"), 5000)
	op := f.uploadOp("a.bin", data)
	x := f.exec("e2ee")
	f.srv.Fault = func(method, path string) (int, bool) {
		if strings.HasSuffix(path, "/complete") {
			return -1, false
		}
		return 0, false
	}
	if err := x.Execute(context.Background(), op); !errors.Is(err, api.ErrOffline) {
		t.Fatalf("want offline, got %v", err)
	}
	f.srv.Fault = nil
	os.Remove(filepath.Join(x.spoolDir(1), "0")) // the spool lost its only part
	if err := x.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := f.remoteFile("a.bin"); !bytes.Equal(got, data) {
		t.Fatalf("remote content %d bytes", len(got))
	}
	if f.srv.Requests["DELETE /apiv1/sync/uploads/sess-1"] != 1 {
		t.Fatalf("old session not aborted: %v", f.srv.Requests)
	}
	if v := f.srv.NonceViolations(); len(v) > 0 {
		t.Fatal(v)
	}
}

func TestUploadRefusesChangedFile(t *testing.T) {
	f := setup(t, "e2ee")
	op := f.uploadOp("a.txt", []byte("one"))
	time.Sleep(10 * time.Millisecond)
	f.write("a.txt", []byte("two!")) // changed after the scan
	err := f.exec("e2ee").Execute(context.Background(), op)
	if !errors.Is(err, ErrSuperseded) || f.remoteFile("a.txt") != nil {
		t.Fatalf("err %v", err)
	}
}

func TestDownloadReplacesIntoDebrisAndRecovers(t *testing.T) {
	f := setup(t, "e2ee")
	id := f.srv.AddFile(&f.rootID, "doc.txt", []byte("remote version"))
	f.sync()
	n, _ := f.db.GetNode(context.Background(), "file", id)
	local := f.write("doc.txt", []byte("old local"))
	op := reconcile.Op{Kind: reconcile.Download, Path: "doc.txt", EntryKind: localfs.KindFile, RemoteID: id, RemoteName: "doc.txt",
		ContentVersion: n.ContentVersion, PayloadChecksum: n.PayloadChecksum, Local: local}
	x := f.exec("e2ee")
	x.Crash = func(point string, _ reconcile.OpKind) bool { return point == "pre-local_done" } // renamed, not journaled
	if err := x.Execute(context.Background(), op); !errors.Is(err, ErrCrashed) {
		t.Fatalf("want crash, got %v", err)
	}
	x.Crash = nil
	if err := x.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.root, "doc.txt")); string(b) != "remote version" {
		t.Fatalf("target %q", b)
	}
	debris, _ := filepath.Glob(filepath.Join(f.root, ".onegy", "debris", "*", "doc.txt"))
	if len(debris) != 1 {
		t.Fatalf("debris %v", debris)
	}
	if b, _ := os.ReadFile(debris[0]); string(b) != "old local" {
		t.Fatalf("debris holds %q", b)
	}
	if r := f.row("doc.txt"); r == nil || r.RemoteID != id {
		t.Fatalf("row %+v", r)
	}
}

// When the downloaded file cannot take the old one's place after that went
// to debris, the old file is moved back, or, when its path is taken by now,
// its debris entry is recorded and an issue says where it is.
func TestDownloadPlaceFailureKeepsOldFile(t *testing.T) {
	for _, taken := range []bool{false, true} {
		f := setup(t, "e2ee")
		id := f.srv.AddFile(&f.rootID, "doc.txt", []byte("remote version"))
		f.sync()
		n, _ := f.db.GetNode(context.Background(), "file", id)
		local := f.write("doc.txt", []byte("old local"))
		op := reconcile.Op{Kind: reconcile.Download, Path: "doc.txt", EntryKind: localfs.KindFile, RemoteID: id, RemoteName: "doc.txt",
			ContentVersion: n.ContentVersion, PayloadChecksum: n.PayloadChecksum, Local: local}
		x := f.exec("e2ee")
		staged := 0
		x.Crash = func(point string, _ reconcile.OpKind) bool {
			if point == "staged" {
				if staged++; staged == 2 { // the old file is in debris now
					if taken {
						os.WriteFile(filepath.Join(f.root, "doc.txt"), []byte("new here"), 0o644)
					} else {
						plain, _ := filepath.Glob(filepath.Join(f.root, ".onegy", "tmp", "*.plain"))
						os.Remove(plain[0])
					}
				}
			}
			return false
		}
		err := x.Execute(context.Background(), op)
		var ie *IssueError
		debris, _ := filepath.Glob(filepath.Join(f.root, ".onegy", "debris", "*", "doc.txt"))
		var recorded int
		f.db.QueryRow("SELECT COUNT(*) FROM debris").Scan(&recorded)
		b, _ := os.ReadFile(filepath.Join(f.root, "doc.txt"))
		if !taken {
			if err == nil || string(b) != "old local" || len(debris) != 0 || recorded != 0 {
				t.Fatalf("moved back: err %v, target %q, debris %v, recorded %d", err, b, debris, recorded)
			}
			continue
		}
		if !errors.As(err, &ie) || string(b) != "new here" || len(debris) != 1 || recorded != 1 {
			t.Fatalf("path taken: err %v, target %q, debris %v, recorded %d", err, b, debris, recorded)
		}
		if old, _ := os.ReadFile(debris[0]); string(old) != "old local" {
			t.Fatalf("debris holds %q", old)
		}
	}
}

// A folder delete Recover resumes after a crash keeps what was added inside
// the folder meanwhile (re-checked when staged, not only when planned).
func TestDeleteLocalRecoverKeepsNewFiles(t *testing.T) {
	f := setup(t, "standard")
	ctx := context.Background()
	e := f.write("d/a.txt", []byte("a"))
	din, _ := localfs.Lstat(filepath.Join(f.root, "d"))
	base := &state.SyncedRow{SyncID: "s1", RelPath: "d", Kind: "folder", RemoteID: "77", LocalFID: string(din.ID)}
	if err := f.db.Tx(ctx, func(tx *sql.Tx) error {
		if err := state.PutSynced(tx, base); err != nil {
			return err
		}
		return state.PutSynced(tx, &state.SyncedRow{SyncID: "s1", RelPath: "d/a.txt", Kind: "file", RemoteID: "u1", Size: e.Size, MtimeNs: e.MtimeNs})
	}); err != nil {
		t.Fatal(err)
	}
	op := reconcile.Op{Kind: reconcile.DeleteLocal, Path: "d", EntryKind: localfs.KindDir, RemoteID: "77",
		Local: &reconcile.Expect{Kind: localfs.KindDir, ID: din.ID}, Base: base}
	x := f.exec("standard")
	x.Crash = func(point string, _ reconcile.OpKind) bool { return point == "staged" }
	if err := x.Execute(ctx, op); !errors.Is(err, ErrCrashed) {
		t.Fatalf("want crash, got %v", err)
	}
	f.write("d/new.txt", []byte("added after the crash"))
	x.Crash = nil
	if err := x.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(f.root, "d", "new.txt")); err != nil {
		t.Fatalf("the new file went with the folder: %v", err)
	}
}

// A planned download Recover drops leaves its partial container for the next
// download of the same content, which resumes from it.
func TestRecoverKeepsPartialDownload(t *testing.T) {
	f := setup(t, "e2ee")
	ctx := context.Background()
	data := bytes.Repeat([]byte("x"), 100000)
	id := f.srv.AddFile(&f.rootID, "big.bin", data)
	f.sync()
	n, _ := f.db.GetNode(ctx, "file", id)
	op := reconcile.Op{Kind: reconcile.Download, Path: "big.bin", EntryKind: localfs.KindFile, RemoteID: id, RemoteName: "big.bin",
		ContentVersion: n.ContentVersion, PayloadChecksum: n.PayloadChecksum, Local: &reconcile.Expect{Absent: true}}
	c, _ := f.env.Acct.Client()
	var blob bytes.Buffer
	if _, err := c.Content(ctx, id, &blob, 0, n.CipherSize, n.PayloadChecksum); err != nil {
		t.Fatal(err)
	}
	pre, _ := json.Marshal(&record{Op: op})
	row := &state.OpRow{SyncID: "s1", Kind: string(op.Kind), RelPath: op.Path, RemoteID: id, Pre: string(pre)}
	if err := f.db.InsertOp(ctx, row); err != nil {
		t.Fatal(err)
	}
	x := f.exec("e2ee")
	os.MkdirAll(filepath.Dir(x.tmpPath(row.ID, ".enc")), 0o700)
	os.WriteFile(x.tmpPath(row.ID, ".enc"), blob.Bytes(), 0o600) // all of it: nothing is left to fetch
	if err := x.Recover(ctx); err != nil {
		t.Fatal(err)
	}
	gets := func() (k int) {
		for r, v := range f.srv.Requests {
			if strings.HasPrefix(r, "GET ") && strings.HasSuffix(r, "/content") {
				k += v
			}
		}
		return k
	}
	before := gets()
	if err := x.Execute(ctx, op); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.root, "big.bin")); !bytes.Equal(b, data) {
		t.Fatalf("target holds %d bytes", len(b))
	}
	if gets() != before {
		t.Fatal("the download started over")
	}
}

// An op with a missing or malformed one.gy id fails instead of addressing id
// 0 or "", whose "not found" would read as already gone and drop rows.
func TestRemoteOpsRefuseBadIDs(t *testing.T) {
	f := setup(t, "standard")
	x := f.exec("standard")
	for _, op := range []reconcile.Op{
		{Kind: reconcile.TrashRemote, Path: "a.txt", EntryKind: localfs.KindFile},
		{Kind: reconcile.TrashRemote, Path: "d", EntryKind: localfs.KindDir, RemoteID: "x1"},
		{Kind: reconcile.TrashRemote, Path: "d", EntryKind: localfs.KindDir},
	} {
		if err := x.Execute(context.Background(), op); err == nil || errors.Is(err, ErrSuperseded) {
			t.Fatalf("%s %q: %v", op.Path, op.RemoteID, err)
		}
	}
	for k, v := range f.srv.Requests {
		if strings.Contains(k, "/trash") && v > 0 {
			t.Fatalf("sent %s", k)
		}
	}
}

func TestDownloadChecks(t *testing.T) {
	f := setup(t, "e2ee")
	f.srv.WithMeta = true
	id := f.srv.AddFile(&f.rootID, "a.txt", []byte("hello"))
	f.sync()
	n, _ := f.db.GetNode(context.Background(), "file", id)
	op := reconcile.Op{Kind: reconcile.Download, Path: "a.txt", EntryKind: localfs.KindFile, RemoteID: id, RemoteName: "a.txt",
		ContentVersion: n.ContentVersion, PayloadChecksum: n.PayloadChecksum, Local: &reconcile.Expect{Absent: true}}

	// Disk full: nothing is written.
	f.env.FreeSpace = func(string) (int64, error) { return 1 << 20, nil }
	var ie *IssueError
	if err := f.exec("e2ee").Execute(context.Background(), op); !errors.As(err, &ie) || ie.Kind != "disk_full" {
		t.Fatalf("want disk_full, got %v", err)
	}
	f.env.FreeSpace = nil

	// Meta naming another file: integrity issue, nothing applied.
	other := f.srv.AddFile(&f.rootID, "b.txt", []byte("other"))
	f.sync()
	o, _ := f.db.GetNode(context.Background(), "file", other)
	key, _ := e2ee.UnwrapKeyB64(n.EncryptedKey, n.KeyNonce, f.srv.MasterKey())
	meta, nonce, _ := e2ee.EncryptMeta(e2ee.Meta{FileID: other, ContentVersion: 1, PlainSize: 5, PlainSHA256: sum([]byte("hello"))}, key)
	n.EncryptedMeta, n.MetaNonce = meta, nonce
	f.db.Tx(context.Background(), func(tx *sql.Tx) error { return state.UpsertNode(tx, "remote_node", n) })
	if err := f.exec("e2ee").Execute(context.Background(), op); !errors.As(err, &ie) || ie.Kind != "integrity" {
		t.Fatalf("want integrity, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.root, "a.txt")); !os.IsNotExist(err) {
		t.Fatal("unverified content reached the target")
	}
	_ = o
}

func TestPool(t *testing.T) {
	p := NewPool()
	p.SetLimits(1, 1, 0, 0)
	ctx := context.Background()
	big, _ := p.Begin(ctx, "", Up, "big", 100, false, nil)
	small, _ := p.Begin(ctx, "", Up, "small", 1, true, nil)
	first, _ := p.Begin(ctx, "", Up, "first", 50, false, nil)
	if err := first.Start(ctx); err != nil {
		t.Fatal(err)
	}
	order := make(chan string, 2)
	for _, tr := range []*Transfer{big, small} {
		go func(tr *Transfer) {
			if tr.Start(ctx) == nil {
				order <- tr.path
				tr.Finish(nil)
			}
		}(tr)
	}
	time.Sleep(50 * time.Millisecond)
	if len(order) != 0 {
		t.Fatal("limit 1 exceeded")
	}
	first.Finish(nil)
	if a, b := <-order, <-order; a != "small" || b != "big" {
		t.Fatalf("order %s %s, want small first", a, b)
	}

	// Pause blocks Wait; cancel stops manual transfers only.
	tr, tctx := p.Begin(ctx, "", Down, "x", 10, true, nil)
	tr.Start(tctx)
	p.SetPaused("", Down, true)
	done := make(chan error, 1)
	go func() { done <- tr.Wait(tctx, 1) }()
	select {
	case <-done:
		t.Fatal("Wait returned while paused")
	case <-time.After(50 * time.Millisecond):
	}
	if p.Cancel(big.id) {
		t.Fatal("sync transfer cancelled")
	}
	if !p.Cancel(tr.id) || <-done == nil {
		t.Fatal("manual transfer not cancelled")
	}
	tr.Finish(tctx.Err())
	if v := p.List(TCancelled); len(v) != 1 {
		t.Fatalf("cancelled list %v", v)
	}

	// A paused direction outlives its transfers: a new queued one says why it
	// waits (and so does its sync), and a removed sync's transfers go.
	p.SetPaused("", Up, true)
	q, qctx := p.Begin(ctx, "s9", Up, "q", 1, false, nil)
	go q.Start(qctx)
	if up, _ := p.Paused(); !up {
		t.Fatal("up not reported paused")
	}
	if v := p.List(TQueued); len(v) != 1 || v[0].Note == nil || *v[0].Note != "Uploads are paused" {
		t.Fatalf("queued view %+v", v)
	}
	if _, note := p.Flow("s9"); !strings.Contains(note, "Uploads are paused") {
		t.Fatalf("flow note %q", note)
	}
	p.SetPaused("", "", false)
	for len(p.List(TQueued)) > 0 {
		time.Sleep(time.Millisecond)
	}
	q.Finish(context.Canceled)
	p.Forget("s9")
	for _, v := range p.List("") {
		if v.SyncID != nil && *v.SyncID == "s9" {
			t.Fatal("removed sync's transfer still listed")
		}
	}

	// Bucket: 10 KiB/s from empty, 20 KiB take about two seconds.
	b := NewBucket(10)
	start := time.Now()
	b.Wait(ctx, 10<<10)
	b.Wait(ctx, 10<<10)
	if d := time.Since(start); d < 1600*time.Millisecond || d > 3*time.Second {
		t.Fatalf("bucket took %v", d)
	}
}

// A transfer says what it is doing: its phase, why it waits, and that it
// stopped moving; a sync's moved bytes count while it is under way.
func TestTransferStatus(t *testing.T) {
	p := NewPool()
	ctx := context.Background()
	tr, _ := p.Begin(ctx, "s1", Up, "a.bin", 1000, false, nil)
	view := func() TransferView { return p.List("")[0] }
	tr.Start(ctx)
	tr.Phase(PPreparing)
	tr.Prep(1000)
	if last := view(); last.Phase != PPreparing || last.Done != 1000 {
		t.Fatalf("preparing: %+v", last)
	}
	if moved, _ := p.Flow("s1"); moved != 0 {
		t.Fatalf("preparing counted as moved: %d", moved)
	}
	tr.Span(0, 1000, true)
	tr.sent(0, 2000)
	tr.sent(500, 2000)
	if last := view(); last.Phase != PTransferring || last.Done != 250 {
		t.Fatalf("sending: %+v", last)
	}
	if moved, _ := p.Flow("s1"); moved != 250 {
		t.Fatalf("moved %d, want 250", moved)
	}
	tr.Retrying("one.gy is busy; trying again in 30s")
	p.Tick()
	if _, note := p.Flow("s1"); view().Note == nil || note != *view().Note || view().Phase != PRetrying {
		t.Fatalf("retrying: %+v, sync note %q", view(), note)
	}
	tr.Retrying("")
	tr.sent(2000, 2000)
	if last := view(); last.Phase != PFinishing || last.Note != nil || last.Done != 1000 {
		t.Fatalf("sent: %+v", last)
	}
	p.mu.Lock()
	tr.alive = time.Now().Add(-45 * time.Second)
	p.mu.Unlock()
	p.Tick()
	if last := view(); last.Note == nil || !last.Stalled || !strings.Contains(*last.Note, "has not confirmed for 45s") {
		t.Fatalf("stalled: %+v", last)
	}
	tr.Finish(nil)
	if last := view(); last.State != TDone || last.Note != nil || last.Stalled || last.Phase != "" {
		t.Fatalf("done: %+v", last)
	}

	// Finished transfers do not pile up without end.
	for i := 0; i < keepFinished+150; i++ {
		x, _ := p.Begin(ctx, "s1", Down, "f", 1, false, nil)
		x.Finish(nil)
	}
	if n := len(p.List(TDone)); n > keepFinished+100 {
		t.Fatalf("%d finished transfers kept", n)
	}
}

// A panic inside an op (a bug, unexpected server data) fails that op and
// closes its journal row instead of killing the engine.
func TestOpPanicFailsTheOp(t *testing.T) {
	f := setup(t, "e2ee")
	f.write("a.txt", []byte("hello"))
	in, _ := localfs.Lstat(filepath.Join(f.root, "a.txt"))
	op := reconcile.Op{Kind: reconcile.Upload, Path: "a.txt", EntryKind: localfs.KindFile, RemoteName: "a.txt", Size: in.Size,
		Local: &reconcile.Expect{Kind: localfs.KindFile, ID: in.ID, Size: in.Size, MtimeNs: in.MtimeNs}}
	x := f.exec("e2ee")
	x.Crash = func(point string, _ reconcile.OpKind) bool {
		if point == "staged" {
			panic("unexpected data")
		}
		return false
	}
	if err := x.Execute(context.Background(), op); !errors.Is(err, logx.ErrPanic) {
		t.Fatalf("want a recovered panic, got %v", err)
	}
	if ops, err := f.db.UnfinishedOps(context.Background(), ""); err != nil || len(ops) != 0 {
		t.Fatalf("journal left open: %v %v", ops, err)
	}
}
