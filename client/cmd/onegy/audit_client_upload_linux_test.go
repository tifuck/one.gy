package main

import (
	"archive/zip"
	"context"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestClientAuditDiagnosticsPreservesPart(t *testing.T) {
	r := newUploadRig(t)
	e, err := openEngine(cliArgs{flags: map[string]string{"state-dir": r.state}})
	if err != nil {
		t.Fatal(err)
	}
	part := r.file("report.zip.part", []byte("unrelated"))
	path := filepath.Join(r.filesHome, "report.zip")
	if err := e.call("diagnostics.export", map[string]any{"path": path}, nil); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(part); err != nil || string(b) != "unrelated" {
		t.Fatalf("unrelated file changed: %q, %v", b, err)
	}
	z, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	z.Close()
}

func TestClientAuditUploadParentAfterSymlink(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "real", "sub"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real/sub", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	for p, text := range map[string]string{"file": "wrong", "real/file": "right"} {
		if err := os.WriteFile(filepath.Join(dir, p), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(dir)
	arg := "link/../file"
	paths, names, err := uploadPaths([]string{arg})
	if err != nil || paths[0] != filepath.Join(dir, "real", "file") || names[0] != "file" {
		t.Fatalf("account paths: %v %v %v", paths, names, err)
	}
	g, u := newGuestServer(t)
	out, err := quiet(t, func() error { return u.upload(t.Context(), []string{arg}) })
	if err != nil {
		t.Fatal(err)
	}
	if name, b := g.open(shareLinks(out)[0]); name != "file" || string(b) != "right" {
		t.Fatalf("guest sent %q: %q", name, b)
	}
}

func failedOutput(t *testing.T, fn func() error) {
	t.Helper()
	ro, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = ro
	defer func() { os.Stdout = old; ro.Close() }()
	if err := fn(); err == nil {
		t.Fatal("reported success with unwritable stdout")
	}
}

func TestClientAuditAccountAckAfterOutput(t *testing.T) {
	r := newUploadRig(t)
	path := r.file("test.txt", []byte("once"))
	failedOutput(t, func() error { return cmdUpload([]string{"--state-dir", r.state, path}, false) })
	r.must(path)
	r.oneFile("CLI uploads/test.txt")
	r.clean()
}

func TestClientAuditGuestShotRecovery(t *testing.T) {
	g, u := newGuestServer(t)
	// An aborted stream need not have a complete multipart form.
	g.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upload" && r.ParseMultipartForm(1<<20) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		g.handle(w, r)
	})
	p := filepath.Join(t.TempDir(), "guest.txt")
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(p, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("old")
	st, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	upload := func() error { return u.upload(context.Background(), []string{p}) }
	failedOutput(t, upload)
	failedOutput(t, upload)
	id := g.fields["one-1"]["upload_id"]
	if id == "" || g.fields["one-2"]["upload_id"] != id {
		t.Fatal("lost retry identity before printing the link")
	}
	write("new")
	if err := os.Chtimes(p, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
	out, err := quiet(t, upload)
	if err != nil {
		t.Fatal(err)
	}
	if _, plain := g.open(shareLinks(out)[0]); string(plain) != "new" || g.fields["one-3"]["upload_id"] == id || g.fields["one-3"]["encrypted_file_key"] == g.fields["one-1"]["encrypted_file_key"] {
		t.Fatal("changed contents not uploaded with a fresh identity and key")
	}
	failedOutput(t, upload)
	write("different size")
	if r := u.discard(t.Context(), []string{p}); r.Discarded != 1 || len(r.Failed) != 0 {
		t.Fatalf("discard: %+v", r)
	}
	if r := u.discard(t.Context(), []string{p}); r.Discarded != 0 {
		t.Fatalf("record remained after discard: %+v", r)
	}
}
