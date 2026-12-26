package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tifuck/one.gy/client/e2ee"
	"github.com/tifuck/one.gy/client/internal/api"
	"github.com/tifuck/one.gy/client/internal/resumable"
)

// guestServer is the guest side of the website: /upload/limits, /upload and
// /upload/sessions.
type guestServer struct {
	*httptest.Server
	t  *testing.T
	mu sync.Mutex

	max       int64
	preflight string // "" = ok, else the refusal
	fault     func(method, path string) int
	polls     int      // finalizing answers before the file is there
	finishErr []string // codes finishing fails with first, one per complete

	sessions map[string]*guestSess // by token + upload_id
	parts    int                   // PUTs accepted
	oneShots int
	files    map[string][]byte // file id -> container
	fields   map[string]map[string]string
	seen     []string // everything the server was told, for the secrets check
}

type guestSess struct {
	id, token string
	body      map[string]any
	parts     map[int][]byte
	state     string
	polls     int
	file      string
	err       string
}

func newGuestServer(t *testing.T) (*guestServer, *guestUploader) {
	g := &guestServer{t: t, max: 100 << 30, sessions: map[string]*guestSess{}, files: map[string][]byte{}, fields: map[string]map[string]string{}}
	g.Server = httptest.NewTLSServer(http.HandlerFunc(g.handle))
	t.Cleanup(g.Close)
	u, _ := url.Parse(g.URL)
	oldDomain, oldPoll, oldRetry := serverDomain, resumable.PollEvery, oneShotRetryWait
	serverDomain, resumable.PollEvery, oneShotRetryWait = u.Host, 10*time.Millisecond, time.Millisecond
	t.Cleanup(func() { serverDomain, resumable.PollEvery, oneShotRetryWait = oldDomain, oldPoll, oldRetry })
	c, err := api.New(g.URL, api.Options{Version: "0.1.0", Transport: g.Client().Transport})
	if err != nil {
		t.Fatal(err)
	}
	return g, &guestUploader{http: g.Client(), api: c, stateDir: t.TempDir()}
}

func (g *guestServer) fail(w http.ResponseWriter, status int, code string, extra map[string]any) {
	b := map[string]any{"error": "refused: " + code, "code": code}
	for k, v := range extra {
		b[k] = v
	}
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(b)
}

func (g *guestServer) result(id string) map[string]any {
	return map[string]any{"file_id": id, "download_url": g.URL + "/f/" + id + "/encrypted", "management_token": "m", "expires_at": "2026-12-25T09:12:00Z", "backup_status": "guest"}
}

func (g *guestServer) answer(w http.ResponseWriter, status int, s *guestSess) {
	got := []int{}
	for i := range s.parts {
		got = append(got, i)
	}
	b := map[string]any{"session_id": s.id, "state": s.state, "parts_received": got, "error": nil, "result": nil}
	if s.err != "" {
		b["error"] = map[string]any{"code": s.err, "error": "refused: " + s.err}
	}
	if s.state == "committed" {
		b["result"] = g.result(s.file)
	}
	if status == 202 {
		w.Header().Set("Retry-After", "60") // the rate limiter's; means nothing here
	}
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(b)
}

func (g *guestServer) commit(s *guestSess) {
	header, _ := base64.StdEncoding.DecodeString(s.body["header_b64"].(string))
	blob := append([]byte(nil), header...)
	for i := 0; i < len(s.parts); i++ {
		blob = append(blob, s.parts[i]...)
	}
	s.state, s.file = "committed", "file-"+s.id
	g.files[s.file] = blob
	f := map[string]string{}
	for k, v := range s.body {
		if v, ok := v.(string); ok {
			f[k] = v
		}
	}
	g.fields[s.file] = f
}

func (g *guestServer) handle(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.Header.Get("Authorization") != "" {
		g.t.Error("guest request with an Authorization header")
	}
	if g.fault != nil {
		if st := g.fault(r.Method, r.URL.Path); st != 0 {
			io.Copy(io.Discard, r.Body)
			g.fail(w, st, "server_error", nil)
			return
		}
	}
	g.seen = append(g.seen, r.URL.String(), fmt.Sprint(r.Header))
	p := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	switch {
	case r.URL.Path == "/upload/limits":
		pf := map[string]any{"ok": g.preflight == ""}
		if g.preflight != "" {
			pf["code"], pf["error"] = g.preflight, "refused: "+g.preflight
		}
		json.NewEncoder(w).Encode(map[string]any{"chunk_size": e2ee.ChunkSize, "oneshot_max_bytes": 10 << 30,
			"guest": map[string]any{"enabled": true, "max_bytes": g.max}, "preflight": pf})
	case r.URL.Path == "/upload":
		r.ParseMultipartForm(100 << 20)
		f := map[string]string{}
		for k, v := range r.MultipartForm.Value {
			f[k] = v[0]
		}
		g.seen = append(g.seen, fmt.Sprint(f))
		rd, _ := r.MultipartForm.File["file"][0].Open()
		g.oneShots++
		id := "one-" + strconv.Itoa(g.oneShots)
		g.files[id], _ = io.ReadAll(rd)
		g.fields[id] = f
		json.NewEncoder(w).Encode(g.result(id))
	case r.URL.Path == "/upload/sessions":
		raw, _ := io.ReadAll(r.Body)
		g.seen = append(g.seen, string(raw))
		var body map[string]any
		json.Unmarshal(raw, &body)
		token := r.Header.Get("X-Upload-Token")
		if len(token) < 43 || body["is_temp"] != true {
			g.fail(w, 400, "bad_request", nil)
			return
		}
		key := token + body["upload_id"].(string)
		if s := g.sessions[key]; s != nil {
			if s.body["header_b64"] != body["header_b64"] || s.body["encrypted_file_key"] != body["encrypted_file_key"] {
				g.fail(w, 409, "session_mismatch", nil)
				return
			}
			g.answer(w, 200, s)
			return
		}
		s := &guestSess{id: "s" + strconv.Itoa(len(g.sessions)+1), token: token, body: body, parts: map[int][]byte{}, state: "open"}
		g.sessions[key] = s
		g.answer(w, 201, s)
	case len(p) >= 3 && p[1] == "sessions":
		var s *guestSess
		for _, x := range g.sessions {
			if x.id == p[2] && x.token == r.Header.Get("X-Upload-Token") {
				s = x
			}
		}
		if s == nil {
			io.Copy(io.Discard, r.Body)
			g.fail(w, 404, "not_found", nil)
			return
		}
		switch {
		case r.Method == "PUT":
			i, _ := strconv.Atoi(p[4])
			b, _ := io.ReadAll(r.Body)
			sum := sha256.Sum256(b)
			if hex.EncodeToString(sum[:]) != r.Header.Get("X-Content-SHA256") {
				g.fail(w, 400, "bad_request", nil)
				return
			}
			if old, ok := s.parts[i]; ok && !bytes.Equal(old, b) {
				g.t.Error("another part sent under a used index")
				g.fail(w, 409, "conflict", nil)
				return
			}
			s.parts[i] = b
			g.parts++
			w.Write([]byte("{}"))
		case r.Method == "DELETE":
			if s.state == "finalizing" {
				g.fail(w, 409, "finalizing", nil)
				return
			}
			for k, x := range g.sessions {
				if x == s {
					delete(g.sessions, k)
				}
			}
			w.WriteHeader(204)
		case r.Method == "POST":
			var in map[string]any
			json.NewDecoder(r.Body).Decode(&in)
			if d, ok := in["cipher_sha256"]; ok && len(d.(string)) != 64 {
				g.fail(w, 400, "bad_request", map[string]any{"field": "cipher_sha256", "state": "open"})
				return
			}
			s.err = ""
			if n := int(s.body["chunk_count"].(float64)); len(s.parts) < n {
				g.fail(w, 400, "parts_missing", map[string]any{"missing": []int{n - 1}, "state": "open"})
				return
			}
			if s.state == "open" && g.polls > 0 {
				s.state, s.polls = "finalizing", g.polls
				g.answer(w, 202, s)
				return
			}
			if s.state == "open" {
				g.commit(s)
			}
			g.answer(w, 200, s)
		default:
			if s.state == "finalizing" {
				if s.polls--; s.polls <= 0 {
					if len(g.finishErr) > 0 {
						s.state, s.err, g.finishErr = "open", g.finishErr[0], g.finishErr[1:]
					} else {
						g.commit(s)
					}
				}
			}
			g.answer(w, 200, s)
		}
	default:
		g.fail(w, 404, "not_found", nil)
	}
}

// open decrypts the file behind a share URL like a visitor would.
func (g *guestServer) open(share string) (name string, plain []byte) {
	g.t.Helper()
	u, err := url.Parse(strings.TrimSpace(share))
	if err != nil {
		g.t.Fatal(err)
	}
	pass, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(u.Fragment, "passphrase="))
	if err != nil {
		g.t.Fatal(err)
	}
	id := strings.Split(u.Path, "/")[2]
	f := g.fields[id]
	salt, _ := base64.StdEncoding.DecodeString(f["file_key_salt"])
	key, err := e2ee.UnwrapKeyB64(f["encrypted_file_key"], f["file_key_nonce"], e2ee.DerivePassphraseKey(string(pass), salt))
	if err != nil {
		g.t.Fatal(err)
	}
	name, err = e2ee.DecryptName(f["encrypted_name"], f["name_nonce"], key)
	if err != nil {
		g.t.Fatal(err)
	}
	if plain, err = e2ee.DecryptData(g.files[id], key); err != nil {
		g.t.Fatal(err)
	}
	for _, s := range g.seen {
		if strings.Contains(s, string(pass)) || strings.Contains(s, base64.StdEncoding.EncodeToString(key)) {
			g.t.Fatal("key material sent to the server")
		}
	}
	return name, plain
}

func shareLinks(out string) []string {
	var links []string
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(l, "https://") {
			links = append(links, l)
		}
	}
	return links
}

func quiet(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	done := make(chan string)
	go func() { b, _ := io.ReadAll(r); done <- string(b) }()
	err = fn()
	os.Stdout = old
	w.Close()
	return <-done, err
}

func TestGuestUpload(t *testing.T) {
	g, u := newGuestServer(t)
	g.polls = 2
	dir := t.TempDir()
	small, big := filepath.Join(dir, "small.txt"), filepath.Join(dir, "big.bin")
	data := bytes.Repeat([]byte("guest"), e2ee.ChunkSize/5+100)
	os.WriteFile(small, []byte("hi"), 0o644)
	os.WriteFile(big, data, 0o644)
	busy := 0
	g.fault = func(_, path string) int {
		if path == "/upload" && busy < 2 { // a busy server is asked again
			busy++
			return 503
		}
		return 0
	}
	oldErr := os.Stderr
	er, ew, _ := os.Pipe()
	os.Stderr = ew
	out, err := quiet(t, func() error { return u.upload(context.Background(), []string{small, big}) })
	os.Stderr = oldErr
	ew.Close()
	notes, _ := io.ReadAll(er)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(notes), "Backup:  none (temporary file)") != 2 {
		t.Fatalf("backup status missing:\n%s", notes)
	}
	links := shareLinks(out)
	if len(links) != 2 || g.oneShots != 1 || g.parts != 2 {
		t.Fatalf("links %v, one-shot %d, parts %d", links, g.oneShots, g.parts)
	}
	if name, plain := g.open(links[0]); name != "small.txt" || string(plain) != "hi" {
		t.Fatalf("%s %q", name, plain)
	}
	if name, plain := g.open(links[1]); name != "big.bin" || !bytes.Equal(plain, data) {
		t.Fatalf("%s, %d bytes", name, len(plain))
	}
	if left, _ := filepath.Glob(filepath.Join(u.stateDir, "uploads", "*")); len(left) != 0 {
		t.Fatalf("state left behind: %v", left)
	}
}

func TestGuestRetryBeforeCookies(t *testing.T) {
	g, u := newGuestServer(t)
	p := filepath.Join(t.TempDir(), "guest.txt")
	if err := os.WriteFile(p, []byte("same upload"), 0600); err != nil {
		t.Fatal(err)
	}
	var first []byte
	var token, id string
	var responseLost bool
	g.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/upload" {
			g.handle(w, r)
			return
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			t.Error(err)
			return
		}
		defer f.Close()
		data, err := io.ReadAll(f)
		if err != nil {
			t.Error(err)
			return
		}
		if first == nil {
			first, token, id = data, r.Header.Get("X-Upload-Token"), r.FormValue("upload_id")
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if len(token) < 43 || token != r.Header.Get("X-Upload-Token") || id == "" || id != r.FormValue("upload_id") || !bytes.Equal(first, data) {
			t.Error("guest retry did not preserve owner, upload ID and encrypted payload")
		}
		if !responseLost {
			responseLost = true
			w.WriteHeader(http.StatusOK)
			return
		}
		json.NewEncoder(w).Encode(g.result("one-1"))
	})
	if _, err := quiet(t, func() error { return u.upload(context.Background(), []string{p}) }); err == nil {
		t.Fatal("reported success without a link")
	}
	restarted := &guestUploader{http: g.Client(), api: u.api, stateDir: u.stateDir}
	if _, err := quiet(t, func() error { return restarted.upload(context.Background(), []string{p}) }); err != nil {
		t.Fatal(err)
	}
}

func TestGuestResume(t *testing.T) {
	oldWait, oldFor := api.PatientWait, api.PatientFor
	api.PatientWait, api.PatientFor = time.Millisecond, 0
	defer func() { api.PatientWait, api.PatientFor = oldWait, oldFor }()
	g, u := newGuestServer(t)
	p := filepath.Join(t.TempDir(), "big.bin")
	data := bytes.Repeat([]byte("part "), e2ee.ChunkSize/5+100)
	os.WriteFile(p, data, 0o644)
	run := func() (string, error) {
		return quiet(t, func() error { return u.upload(context.Background(), []string{p}) })
	}
	cut := func() {
		t.Helper()
		g.fault = func(m, path string) int {
			if m == "PUT" && strings.HasSuffix(path, "/1") {
				return 500
			}
			return 0
		}
		if _, err := run(); err == nil {
			t.Fatal("upload succeeded without its last part")
		}
		g.fault = nil
	}
	cut()
	recs, _ := filepath.Glob(filepath.Join(u.stateDir, "uploads", "guest-*.json"))
	if len(recs) != 1 {
		t.Fatalf("records %v", recs)
	}
	if fi, _ := os.Stat(recs[0]); fi.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/' {
		t.Fatalf("record mode %v", fi.Mode())
	}
	// A server that is full for new uploads still lets this one go on.
	g.preflight = "guest_storage_full"
	before := g.parts
	out, err := run()
	if err != nil || g.parts-before != 1 {
		t.Fatalf("resume: %v, %d parts", err, g.parts-before)
	}
	if _, plain := g.open(shareLinks(out)[0]); !bytes.Equal(plain, data) {
		t.Fatal("resumed file differs")
	}
	if _, err := run(); err == nil || !strings.Contains(err.Error(), "guest_storage_full") {
		t.Fatalf("a new upload ignored the preflight: %v", err)
	}
	g.preflight = ""

	// Other bytes behind the same size and time never go out under the old key.
	cut()
	fi, _ := os.Stat(p)
	other := bytes.Repeat([]byte("PART "), e2ee.ChunkSize/5+100)
	os.WriteFile(p, other, 0o644)
	os.Chtimes(p, fi.ModTime(), fi.ModTime())
	if out, err = run(); err != nil {
		t.Fatal(err)
	}
	if _, plain := g.open(shareLinks(out)[0]); !bytes.Equal(plain, other) {
		t.Fatal("changed file differs")
	}

	// In use by another process, and discarded.
	cut()
	s, _ := resumable.Find(u.stateDir, guestSlot, func(*resumable.Record) bool { return true })
	if len(s) != 1 {
		t.Fatal("no record to hold")
	}
	if _, err := run(); err == nil || !strings.Contains(err.Error(), "already being uploaded") {
		t.Fatalf("two uploads of one file at once: %v", err)
	}
	s[0].Close()
	open := func() (n int) {
		for _, x := range g.sessions {
			if x.state == "open" {
				n++
			}
		}
		return n
	}
	if open() != 1 || u.discard(context.Background(), []string{p}).Discarded != 1 || open() != 0 {
		t.Fatal("not discarded")
	}
}

// Finishing that fails for a passing reason is asked for again; a full
// account is not, and either way the sent parts are kept.
func TestGuestFinishRetries(t *testing.T) {
	old := resumable.CompletePause
	resumable.CompletePause = time.Millisecond
	defer func() { resumable.CompletePause = old }()
	g, u := newGuestServer(t)
	g.polls = 1
	g.finishErr = []string{"busy", "server_error", "storage_full"}
	p := filepath.Join(t.TempDir(), "big.bin")
	data := bytes.Repeat([]byte("part "), e2ee.ChunkSize/5+100)
	os.WriteFile(p, data, 0o644)
	run := func() (string, error) {
		return quiet(t, func() error { return u.upload(context.Background(), []string{p}) })
	}
	out, err := run()
	if err != nil || g.parts != 2 {
		t.Fatalf("passing errors: %v, %d parts", err, g.parts)
	}
	if _, plain := g.open(shareLinks(out)[0]); !bytes.Equal(plain, data) {
		t.Fatal("file differs")
	}
	g.finishErr = []string{"quota_exceeded", "not asked again"}
	if _, err := run(); err == nil || len(g.finishErr) != 1 {
		t.Fatalf("quota_exceeded: %v, left %v", err, g.finishErr)
	}
	// Taken up while the server finishes, and that attempt fails: complete
	// goes out without a digest, nothing is sent again.
	g.finishErr = []string{"server_error"}
	for _, s := range g.sessions {
		if s.state == "open" {
			s.state, s.polls = "finalizing", 1
		}
	}
	if out, err = run(); err != nil || g.parts != 4 {
		t.Fatalf("taken up while finishing: %v, %d parts", err, g.parts)
	}
	if _, plain := g.open(shareLinks(out)[0]); !bytes.Equal(plain, data) {
		t.Fatal("file differs")
	}
}

// A record, with the link's passphrase in it, goes only when the server has
// confirmed that the upload is gone.
func TestGuestDiscardKeepsRecord(t *testing.T) {
	g, u := newGuestServer(t)
	p := filepath.Join(t.TempDir(), "big.bin")
	os.WriteFile(p, bytes.Repeat([]byte("part "), e2ee.ChunkSize/5+100), 0o644)
	old := oneUpload(t, g, u, p)
	kept := func(what string) {
		t.Helper()
		rec := resumable.Peek(u.stateDir, guestSlot, baseURL(), p)
		if rec == nil || rec.Secrets["passphrase"] != old {
			t.Fatalf("%s: record lost", what)
		}
	}
	discard := func() discardResult { return u.discard(context.Background(), []string{p}) }
	only := func() *guestSess {
		for _, s := range g.sessions {
			return s
		}
		return nil
	}
	only().state = "finalizing"
	only().polls = 1000
	if r := discard(); r.Discarded != 0 || len(r.Failed) != 1 {
		t.Fatalf("finalizing: %+v", r)
	}
	kept("finalizing")
	only().state = "open"
	g.fault = func(m, _ string) int {
		if m == "DELETE" {
			return 409
		}
		return 0
	}
	if r := discard(); r.Discarded != 0 || len(r.Failed) != 1 {
		t.Fatalf("refused: %+v", r)
	}
	kept("refused")
	g.fault = nil
	g.commit(only())
	if r := discard(); r.Discarded != 0 || len(r.Uploaded) != 1 || len(r.Failed) != 0 {
		t.Fatalf("committed: %+v", r)
	}
	kept("committed")
	c, _ := api.New("https://127.0.0.1:1", api.Options{Version: "0.1.0", MaxRetries: -1})
	online := u.api
	u.api = c
	if r := discard(); r.Discarded != 0 || len(r.Failed) != 1 {
		t.Fatalf("offline: %+v", r)
	}
	kept("offline")
	u.api = online
	delete(g.sessions, func() string {
		for k := range g.sessions {
			return k
		}
		return ""
	}())
	if r := discard(); r.Discarded != 1 {
		t.Fatalf("gone: %+v", r)
	}
	if resumable.Peek(u.stateDir, guestSlot, baseURL(), p) != nil {
		t.Fatal("record kept after a confirmed discard")
	}
}

// oneUpload leaves an upload of p with all parts sent but not finished and
// returns its passphrase.
func oneUpload(t *testing.T, g *guestServer, u *guestUploader, p string) string {
	t.Helper()
	g.fault = func(m, path string) int {
		if m == "POST" && strings.HasSuffix(path, "/complete") {
			return 413
		}
		return 0
	}
	if _, err := quiet(t, func() error { return u.upload(context.Background(), []string{p}) }); err == nil {
		t.Fatal("refused upload succeeded")
	}
	g.fault = nil
	rec := resumable.Peek(u.stateDir, guestSlot, baseURL(), p)
	if rec == nil || len(rec.Digests) != 2 {
		t.Fatalf("record %+v", rec)
	}
	return rec.Secrets["passphrase"]
}

// In a log a reason that only counts seconds is one line, not one a second.
func TestProgressInLog(t *testing.T) {
	old := os.Stderr
	r, w, _ := os.Pipe()
	os.Stderr = w
	p := newProgress("f", 100)
	p.set("Finishing", 100)
	for i := 10; i < 40; i++ {
		p.wait(fmt.Sprintf("Sent; one.gy has not confirmed for %ds", i))
	}
	p.wait("")
	os.Stderr = old
	w.Close()
	out, _ := io.ReadAll(r)
	if n := strings.Count(string(out), "\n"); n != 2 {
		t.Fatalf("%d lines:\n%s", n, out)
	}
}

func TestGuestLimits(t *testing.T) {
	g, u := newGuestServer(t)
	p := filepath.Join(t.TempDir(), "huge")
	os.WriteFile(p, nil, 0o644)
	if err := os.Truncate(p, 100<<30+1); err != nil {
		t.Skip("no sparse files here:", err)
	}
	if _, err := quiet(t, func() error { return u.upload(context.Background(), []string{p}) }); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatalf("100 GiB + 1 byte: %v", err)
	}
	if len(g.sessions) != 0 {
		t.Fatal("session opened for a refused file")
	}
	// Exactly 100 GiB passes the check.
	os.Truncate(p, 100<<30)
	fi, _ := os.Stat(p)
	if err := u.preflight(context.Background(), &guestFile{path: p, name: "huge", info: fi, slot: resumable.Memory()}); err != nil {
		t.Fatal(err)
	}
}
