package main

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/tifuck/one.gy/client/e2ee"
	"github.com/tifuck/one.gy/client/internal/api"
	"github.com/tifuck/one.gy/client/internal/config"
	"github.com/tifuck/one.gy/client/internal/resumable"
)

// ─── Upload ─────────────────────────────────────────────────────────────────

type uploadResponse struct {
	DownloadURL string `json:"download_url"`
	FileID      string `json:"file_id"`
	MgmtToken   string `json:"management_token"`
	Error       string `json:"error"`

	BackupStatus string `json:"backup_status"`
}

type uploadStreamResult struct {
	err   error
	local bool
}

func validateUploadResponse(result uploadResponse) (string, error) {
	if result.DownloadURL == "" || result.MgmtToken == "" {
		return "", fmt.Errorf("response is missing download_url or management_token")
	}
	parsed, err := url.Parse(result.DownloadURL)
	if err != nil {
		return "", fmt.Errorf("invalid download_url: %w", err)
	}
	if parsed.Scheme != "https" || parsed.Host != serverDomain || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("download_url is not a canonical URL for %s", baseURL())
	}
	parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
	if len(parts) < 2 || parts[0] != "f" || parts[1] == "" || parts[1] == "." || parts[1] == ".." {
		return "", fmt.Errorf("download_url has an invalid file path")
	}
	if result.FileID != "" && result.FileID != parts[1] {
		return "", fmt.Errorf("download_url file ID does not match file_id")
	}
	return baseURL() + parsed.EscapedPath(), nil
}

// uploadCrypto is the per-upload key material. It is generated once so a
// retried attempt reuses the same idempotency key and crypto metadata.
type uploadCrypto struct {
	fileKey         []byte
	passphrase      string
	salt            []byte
	wrappedKey      []byte
	keyNonce        []byte
	encryptedName   []byte
	nameNonce       []byte
	storedExtension string
	uploadID        string
}

const uploadUsage = `Usage: onegy upload [--guest | --account] [--to /Folder] <file>...
  Signed in (onegy login), files go end-to-end encrypted into your account,
  into the folder /CLI uploads or the one named with --to (/ = the top level;
  missing folders are created). Signed out, each file becomes a public link
  that expires after 24 hours.
  --guest      Make a temporary public link, also when signed in
  --account    Upload into the account or fail
  --discard    Drop the interrupted uploads of these files instead of uploading`

// errStopped: the user interrupted the upload; it can be continued.
var errStopped = errors.New("stopped; run the same command again to continue where it left off")

// On Unix the kernel follows a directory symlink before stepping through ..;
// filepath.Abs alone would erase both. Keep the final component's own name.
func uploadPath(arg string) (string, error) {
	dir, name := filepath.Split(arg)
	if os.PathSeparator == '/' && slices.Contains(strings.Split(dir, "/"), "..") {
		if !filepath.IsAbs(dir) {
			cwd, err := os.Getwd()
			if err != nil {
				return "", err
			}
			dir = cwd + "/" + dir // Join would clean before resolving symlinks
		}
		parent, err := filepath.EvalSymlinks(dir)
		if err != nil {
			return "", err
		}
		return filepath.Join(parent, name), nil
	}
	return filepath.Abs(arg)
}

func cmdUpload(args []string, insecure bool) error {
	a, err := parseArgs(args, []string{"to"}, []string{"guest", "account", "discard"})
	if err != nil {
		return fmt.Errorf("%w\n%s", err, uploadUsage)
	}
	guest := a.flags["guest"] != ""
	to, hasTo := a.flags["to"]
	switch {
	case len(a.pos) == 0:
		return fmt.Errorf("missing file path\n%s", uploadUsage)
	case guest && (a.flags["account"] != "" || hasTo):
		return fmt.Errorf("--guest cannot be combined with --account or --to\n%s", uploadUsage)
	case hasTo && !strings.HasPrefix(to, "/"):
		return errors.New("--to needs a one.gy folder that starts with /, for example --to /Documents")
	}
	sigs := slices.DeleteFunc([]os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP}, signal.Ignored) // nohup
	ctx, stop := signal.NotifyContext(context.Background(), sigs...)
	defer stop()
	context.AfterFunc(ctx, stop) // a second Ctrl-C ends the process at once

	if a.flags["discard"] != "" {
		return discardUploads(ctx, a, guest, insecure)
	}
	for _, f := range a.pos { // before anything is decided or sent
		info, err := os.Stat(f)
		if err != nil {
			return fmt.Errorf("could not stat file: %w", err)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("not a regular file: %s", f)
		}
	}
	if !guest {
		signedIn, err := signedInUpload(a)
		if err != nil {
			return err
		}
		if signedIn {
			return uploadToAccount(ctx, a, a.pos)
		}
	}
	u, err := newGuestUploader(a, insecure)
	if err != nil {
		return err
	}
	return u.upload(ctx, a.pos)
}

func discardUploads(ctx context.Context, a cliArgs, guestOnly, insecure bool) error {
	u, err := newGuestUploader(a, insecure)
	if err != nil {
		return err
	}
	res := u.discard(ctx, a.pos)
	var accountErr error
	if !guestOnly {
		var more discardResult
		more, accountErr = discardAccountUploads(a, a.pos)
		res.Discarded += more.Discarded
		res.Uploaded = append(res.Uploaded, more.Uploaded...)
		res.Failed = append(res.Failed, more.Failed...)
	}
	fmt.Printf("%d interrupted upload(s) discarded.\n", res.Discarded)
	for _, p := range res.Uploaded {
		fmt.Fprintf(os.Stderr, "%s was already uploaded completely, nothing to discard; run the upload again to see where it is.\n", sanitizeTerminalText(p))
	}
	for _, f := range res.Failed {
		fmt.Fprintf(os.Stderr, "Error: %s was not discarded and can still be continued: %s\n", sanitizeTerminalText(f.Path), sanitizeTerminalText(f.Message))
	}
	if accountErr != nil {
		return accountErr
	}
	if len(res.Failed) > 0 {
		return errUploadReported
	}
	return nil
}

// discardResult is what became of the uploads --discard was asked about
// (manual.discard).
type discardResult struct {
	Discarded int           `json:"discarded"`
	Uploaded  []string      `json:"uploaded"`
	Failed    []discardFail `json:"failed"`
}

type discardFail struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// ─── Guest upload ───────────────────────────────────────────────────────────

const (
	guestSlot     = "guest"
	guestShotSlot = "guest-shot"
)

// guestUploader makes temporary public links without any account.
type guestUploader struct {
	http     *http.Client // one request (files of one chunk)
	api      *api.Client  // resumable sessions (larger files)
	stateDir string       // "" = interrupted uploads are not remembered
}

func newGuestUploader(a cliArgs, insecure bool) (*guestUploader, error) {
	c, err := api.New(baseURL(), api.Options{Version: config.Version, InsecureTLS: insecure})
	if err != nil {
		return nil, err
	}
	u := &guestUploader{http: httpClient(insecure), api: c}
	dir, err := stateDir(a)
	if err == nil {
		dir, err = filepath.Abs(dir)
	}
	if err == nil {
		err = config.EnsureStateDir(dir)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Warning: interrupted uploads cannot be continued: %v\n", err)
		return u, nil
	}
	u.stateDir = dir
	return u, nil
}

// guestFile is one file argument.
type guestFile struct {
	path string // absolute
	name string
	info os.FileInfo
	slot *resumable.Slot // kept until the link has been printed
}

// guestLink is a finished guest upload.
type guestLink struct{ url, expires, backup string }

func (u *guestUploader) upload(ctx context.Context, args []string) error {
	files := make([]*guestFile, len(args))
	defer func() {
		for _, f := range files {
			if f != nil && f.slot != nil {
				f.slot.Close()
			}
		}
	}()
	// Every file is checked before the first one is sent.
	for i, arg := range args {
		p, err := uploadPath(arg)
		if err != nil {
			return err
		}
		info, err := os.Stat(p)
		if err != nil {
			return fmt.Errorf("could not stat file: %w", err)
		}
		f := &guestFile{path: p, name: filepath.Base(p), info: info}
		files[i] = f
		if info.Size() > e2ee.ChunkSize {
			if err := u.openSlot(f); err != nil {
				return fmt.Errorf("%s: %w", f.name, err)
			}
		}
		if err := u.preflight(ctx, f); err != nil {
			return fmt.Errorf("%s: %w", f.name, err)
		}
	}
	fmt.Fprintln(os.Stderr, "Guest upload: anyone with the link can open the file. It is deleted after 24 hours and has no backup copy.")
	failed := 0
	for _, f := range files {
		bar := newProgress(f.name, f.info.Size())
		fctx := api.WithObserver(ctx, &api.Observer{Retry: func(why string, wait time.Duration) {
			if why != "" {
				why = fmt.Sprintf("%s; trying again in %s", why, wait.Round(time.Second))
			}
			bar.wait(why)
		}})
		var link *guestLink
		var err error
		if f.slot != nil {
			link, err = u.session(fctx, f, bar)
		} else {
			link, err = u.oneShot(fctx, f, bar)
		}
		bar.end()
		if ctx.Err() != nil && err != nil {
			if f.slot == nil {
				return errors.New("stopped")
			}
			return errStopped
		}
		if err != nil {
			failed++
			fmt.Fprintf(os.Stderr, "Error: %s: %s\n", sanitizeTerminalText(f.name), sanitizeTerminalText(err.Error()))
			if f.slot != nil && f.slot.Rec != nil && u.stateDir != "" {
				fmt.Fprintln(os.Stderr, "Run the same command again to continue where it stopped.")
			}
			continue
		}
		if len(files) > 1 {
			fmt.Fprintf(os.Stderr, "%s\n", sanitizeTerminalText(f.name))
		}
		if _, err := fmt.Printf("SHARE URL (EXPIRES IN 24H):\n%s\n\n", link.url); err != nil {
			return fmt.Errorf("could not print the share link: %w; run the same command again", err)
		}
		if link.expires != "" {
			fmt.Fprintf(os.Stderr, "Expires: %s\n", sanitizeTerminalText(link.expires))
		}
		if s := backupText(link.backup); s != "" {
			fmt.Fprintf(os.Stderr, "Backup:  %s\n", s)
		}
		if f.slot != nil {
			f.slot.Drop() // only now: until the link is shown, a repeat shows it again
		}
	}
	if failed == len(files) && failed == 1 {
		return errUploadReported
	}
	if failed > 0 {
		return fmt.Errorf("%d of %d upload(s) failed", failed, len(files))
	}
	fmt.Fprintf(os.Stderr, "The server never sees your encryption key.\n")
	return nil
}

// backupText words a backup_status; "" = nothing to say.
func backupText(status string) string {
	switch status {
	case "pending":
		return "pending (the server copies the file to its remote backup storage in the background)"
	case "backed_up":
		return "done (a remote backup copy exists)"
	case "size":
		return "none, stored on the server only (the file is over the backup size limit)"
	case "failed":
		return "failed so far (the server tries again)"
	case "unavailable":
		return "none (the server has no remote backup storage available)"
	case "guest":
		return "none (temporary file)"
	}
	return ""
}

// errUploadReported: the upload failed and the reason is already on stderr.
var errUploadReported = errors.New("upload failed")

// preflight asks the server for its limits. A file with an interrupted upload
// already has its place, so only the size counts for it.
func (u *guestUploader) preflight(ctx context.Context, f *guestFile) error {
	l, err := u.api.UploadLimits(ctx, f.info.Size())
	if api.IsCode(err, "http_404") || api.IsCode(err, "not_found") { // a server without upload sessions
		if f.slot != nil {
			f.slot.Close()
			f.slot = nil
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("could not check the upload limits: %w", err)
	}
	if !l.Guest.Enabled {
		return errors.New("this server takes no guest uploads; sign in with `onegy login`")
	}
	if l.Guest.MaxBytes > 0 && f.info.Size() > l.Guest.MaxBytes {
		return fmt.Errorf("the file is too large (%s): guest uploads are limited to %s", formatSize(f.info.Size()), formatSize(l.Guest.MaxBytes))
	}
	if f.slot == nil && l.OneshotMaxBytes > 0 && e2ee.ContainerSize(f.info.Size()) > l.OneshotMaxBytes {
		if err := u.openSlot(f); err != nil {
			return err
		}
	}
	if p := l.Preflight; p != nil && !p.OK && (f.slot == nil || f.slot.Rec == nil) {
		return errors.New(p.Message)
	}
	return nil
}

func (u *guestUploader) openSlot(f *guestFile) (err error) {
	if u.stateDir == "" {
		f.slot = resumable.Memory()
		return nil
	}
	if f.slot, err = resumable.Open(u.stateDir, guestSlot, baseURL(), f.path); err != nil {
		return err
	}
	if f.slot.Rec != nil && !f.slot.Rec.Fits(baseURL(), f.path, f.info.Size(), f.info.ModTime().UnixNano()) {
		u.drop(f.slot) // the file changed since: never continue under its old key
	}
	return nil
}

// drop forgets an upload here and (best effort) on the server.
func (u *guestUploader) drop(s *resumable.Slot) {
	if s.Rec != nil && s.Rec.SessionID != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		u.api.GuestDelete(ctx, s.Rec.Secrets["token"], s.Rec.SessionID)
	}
	s.Drop()
}

func (u *guestUploader) discard(ctx context.Context, args []string) (res discardResult) {
	if u.stateDir == "" {
		return res
	}
	want := make(map[string]bool)
	for _, arg := range args {
		p, err := uploadPath(arg)
		if err != nil {
			res.Failed = append(res.Failed, discardFail{arg, err.Error()})
			continue
		}
		want[p] = true
		there, had, err := u.forget(ctx, p)
		switch {
		case err != nil:
			res.Failed = append(res.Failed, discardFail{p, err.Error()})
		case there:
			res.Uploaded = append(res.Uploaded, p)
		case had:
			res.Discarded++
		}
	}
	// One-shot retries have no remote session. Find every saved version of
	// the requested paths, even after a file was modified or removed.
	shots, _ := resumable.Find(u.stateDir, guestShotSlot, func(r *resumable.Record) bool {
		return r.Owner == baseURL() && want[r.Path]
	})
	for _, s := range shots {
		s.Drop()
		s.Close()
		res.Discarded++
	}
	if len(shots) > 0 {
		fmt.Fprintln(os.Stderr, "Forgot local guest upload retries; any completed temporary files still expire after 24 hours.")
	}
	return res
}

// forget drops the remembered upload of p once the server has confirmed that
// nothing of it remains there. The record holds the only copy of the link's
// passphrase: it stays when the file is there (true) or on any doubt (err).
func (u *guestUploader) forget(ctx context.Context, p string) (there, had bool, err error) {
	s, err := resumable.Open(u.stateDir, guestSlot, baseURL(), p)
	if err != nil {
		return false, false, err
	}
	defer s.Close()
	if s.Rec == nil {
		return false, false, nil
	}
	if s.Rec.SessionID != "" {
		token := s.Rec.Secrets["token"]
		st, err := u.api.GuestStatus(ctx, token, s.Rec.SessionID)
		if err == nil {
			switch st.State {
			case api.SessionCommitted:
				return true, true, nil
			case api.SessionFinalizing:
				return false, true, errors.New("the server is just finishing this upload; try again in a moment")
			}
			err = u.api.GuestDelete(ctx, token, s.Rec.SessionID)
		}
		if err != nil && !api.IsCode(err, "not_found") && !api.IsCode(err, "file_gone") {
			var e *api.Error
			if errors.As(err, &e) && e.Message != "" {
				err = errors.New(e.Message)
			}
			return false, true, err
		}
	}
	s.Drop()
	return false, true, nil
}

// session uploads a file of more than one chunk through a resumable session.
func (u *guestUploader) session(ctx context.Context, f *guestFile, bar *progress) (*guestLink, error) {
	for attempt := 0; ; attempt++ {
		link, err := u.trySession(ctx, f, bar)
		switch {
		case errors.Is(err, resumable.ErrRestart) && attempt == 0:
			u.drop(f.slot)
			continue
		case errors.Is(err, resumable.ErrRestart), errors.Is(err, resumable.ErrChanged):
			u.drop(f.slot)
		case errors.As(err, new(*api.Error)) && f.slot.Rec.SessionID == "" && len(f.slot.Rec.Digests) == 0:
			f.slot.Drop() // refused before anything was sent
		}
		var e *api.Error
		if errors.As(err, &e) && e.Message != "" {
			err = errors.New(e.Message)
		}
		return link, err
	}
}

func guestRecord(f *guestFile) ([]byte, error) {
	s := f.slot
	if s.Rec == nil {
		crypt, err := newUploadCrypto(f.name)
		if err != nil {
			return nil, err
		}
		token, err := e2ee.RandomBytes(32)
		if err != nil {
			return nil, err
		}
		rec, err := resumable.NewRecord(baseURL(), f.path, f.info.Size(), f.info.ModTime().UnixNano(), crypt.uploadID)
		if err != nil {
			return nil, err
		}
		rec.Fields = crypt.fields()
		rec.Secrets = map[string]string{"token": base64.RawURLEncoding.EncodeToString(token), "passphrase": crypt.passphrase}
		s.Rec = rec
		return crypt.fileKey, nil
	}
	key, err := guestKey(s.Rec)
	if err != nil {
		return nil, resumable.ErrRestart
	}
	return key, nil
}

func (u *guestUploader) trySession(ctx context.Context, f *guestFile, bar *progress) (*guestLink, error) {
	s := f.slot
	key, err := guestRecord(f)
	if err != nil {
		return nil, err
	}
	in, err := os.Open(f.path)
	if err != nil {
		return nil, fmt.Errorf("could not open file: %w", err)
	}
	defer in.Close()
	passphrase := s.Rec.Secrets["passphrase"]
	p := &barProgress{bar: bar}
	if obs := api.ObserverOf(ctx); obs != nil {
		obs.Sent = p.part
	}
	sess, _, err := s.Upload(ctx, in, key, &guestSessions{u.api, s.Rec.Secrets["token"]}, p)
	if err != nil {
		return nil, err
	}
	if sess.Result == nil {
		return nil, errors.New("the server finished the upload without a link")
	}
	r := sess.Result
	return newGuestLink(uploadResponse{DownloadURL: r.DownloadURL, FileID: r.FileID, MgmtToken: r.ManagementToken, BackupStatus: r.BackupStatus}, passphrase, r.ExpiresAt)
}

// guestKey unwraps the file key of a guest record with its passphrase.
func guestKey(rec *resumable.Record) ([]byte, error) {
	salt, err := e2ee.DecodeBase64(rec.Fields["file_key_salt"])
	if err != nil || rec.Secrets["passphrase"] == "" || rec.Secrets["token"] == "" {
		return nil, errors.New("incomplete upload state")
	}
	return e2ee.UnwrapKeyB64(rec.Fields["encrypted_file_key"], rec.Fields["file_key_nonce"], e2ee.DerivePassphraseKey(rec.Secrets["passphrase"], salt))
}

func newGuestLink(result uploadResponse, passphrase, expires string) (*guestLink, error) {
	downloadURL, err := validateUploadResponse(result)
	if err != nil {
		return nil, fmt.Errorf("the upload finished but the server's answer is invalid: %w", err)
	}
	// The passphrase travels in the fragment, base64 (ASCII-only by construction).
	return &guestLink{url: downloadURL + "#passphrase=" + e2ee.EncodeBase64([]byte(passphrase)), expires: expires,
		backup: cmp.Or(result.BackupStatus, "guest")}, nil // servers never back guest files up; older answers do not say so
}

// guestSessions is the /upload/sessions side of a streamed upload.
type guestSessions struct {
	c     *api.Client
	token string
}

func (g *guestSessions) Open(ctx context.Context, rec *resumable.Record) (*api.Session, error) {
	body := map[string]any{"upload_id": rec.UploadID, "mode": "e2ee", "is_temp": true, "folder_id": nil, "plain_size": rec.Size,
		"chunk_count": e2ee.ChunkCount(rec.Size), "cipher_size": e2ee.ContainerSize(rec.Size), "header_b64": e2ee.EncodeBase64(rec.Header)}
	for k, v := range rec.Fields {
		body[k] = v
	}
	return g.c.GuestCreate(ctx, g.token, body)
}

func (g *guestSessions) Put(ctx context.Context, sessionID string, i int, part []byte, sum string) error {
	return g.c.GuestPutPart(ctx, g.token, sessionID, i, part, sum)
}

func (g *guestSessions) Complete(ctx context.Context, sessionID, cipherSHA256 string) (*api.Session, error) {
	return g.c.GuestComplete(ctx, g.token, sessionID, cipherSHA256)
}

func (g *guestSessions) Status(ctx context.Context, sessionID string) (*api.Session, error) {
	return g.c.GuestStatus(ctx, g.token, sessionID)
}

// barProgress shows a streamed upload on the progress line.
type barProgress struct {
	bar     *progress
	checked int64
	pos, n  int64 // the part being sent
}

func (p *barProgress) Checked(n int64) {
	p.checked += n
	p.bar.set("Checking", p.checked)
}

func (p *barProgress) Sending(_ context.Context, pos int64, part int) error {
	p.pos, p.n = pos, int64(part)
	p.bar.set("Uploading", pos)
	return nil
}

func (p *barProgress) part(sent, total int64) { p.bar.set("Uploading", p.pos+p.n*sent/max(total, 1)) }
func (p *barProgress) Sent(pos int64)         { p.bar.set("Uploading", pos) }
func (p *barProgress) Finishing()             { p.bar.set("Finishing", p.bar.size) }
func (p *barProgress) Alive()                 { p.bar.set("Finishing", p.bar.size) }

// countReader counts the request body as it goes out.
type countReader struct {
	r    io.Reader
	n    int64
	sent func(int64)
}

func (c *countReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	c.sent(c.n)
	return n, err
}

// oneShot sends a file of at most one chunk as a single POST /upload.
//
// The encrypted data is streamed into a multipart body. Transport and
// response-read ambiguity and a busy server are retried with the same
// idempotency key and crypto metadata; each attempt recreates its stream.
//
// A failure inside the encryption (e.g. the source file shrank or grew
// mid-read) must abort the whole upload, not finish a well-formed but short
// body. The error is therefore reported two ways: the pipe is closed WITH
// the error (so the transport tears the connection down instead of sending a
// valid terminating chunk) and the request context is cancelled. The real
// cause is handed back over streamDone so the user sees the truncation
// message rather than a generic transport error, and the share URL is
// only reached on an HTTP 200 with a clean stream.
//
// Server side: the file part is written FIRST, so an aborted body means its
// closing multipart boundary never arrives. Werkzeug only materialises a
// part once that boundary has been seen, so /upload observes zero files and
// returns 400 without writing a payload or committing a File row — no
// partial upload can be left behind.
func (u *guestUploader) oneShot(ctx context.Context, f *guestFile, bar *progress) (*guestLink, error) {
	bar.set("Uploading", 0)
	// A lost response can be the only reference to a committed guest file.
	// Preserve its passphrase, receipt identity and part bindings across restarts.
	f.slot = resumable.Memory()
	if u.stateDir != "" {
		s, err := resumable.Open(u.stateDir, guestShotSlot, baseURL(), f.path,
			strconv.FormatInt(f.info.Size(), 10), strconv.FormatInt(f.info.ModTime().UnixNano(), 10))
		if err != nil {
			return nil, err
		}
		f.slot = s
	}
	if r := f.slot.Rec; r != nil && !r.Fits(baseURL(), f.path, f.info.Size(), f.info.ModTime().UnixNano()) {
		f.slot.Drop()
	}
	link, err := u.tryOneShot(ctx, f, bar)
	if errors.Is(err, resumable.ErrRestart) {
		// Same size and mtime, different bytes: restart with fresh keys and ID.
		f.slot.Drop()
		return u.tryOneShot(ctx, f, bar)
	}
	return link, err
}

func (u *guestUploader) tryOneShot(ctx context.Context, f *guestFile, bar *progress) (*guestLink, error) {
	key, err := guestRecord(f)
	if err != nil {
		return nil, err
	}
	rec := f.slot.Rec
	client := *u.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if client.Jar, err = cookiejar.New(nil); err != nil {
		return nil, fmt.Errorf("could not create upload cookie jar: %w", err)
	}
	const maxUploadAttempts = 5
	for attempt := 1; ; attempt++ {
		sent := func(n int64) { bar.set("Uploading", min(n, f.info.Size())) }
		result, wait, retryErr, err := sendUploadAttempt(ctx, &client, f, attempt, key, sent)
		if err != nil {
			return nil, err
		}
		if retryErr == nil {
			return newGuestLink(result, rec.Secrets["passphrase"], time.Now().Add(24*time.Hour).UTC().Format(time.RFC3339))
		}
		if attempt == maxUploadAttempts || ctx.Err() != nil {
			return nil, retryErr
		}
		wait = min(max(wait, oneShotRetryWait<<(attempt-1)), 2*time.Minute)
		bar.wait(fmt.Sprintf("Connection problem or busy server; trying again in %s", wait.Round(time.Second)))
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}
		bar.wait("")
	}
}

// Shorter in tests.
var oneShotRetryWait = time.Second

func newUploadCrypto(origName string) (*uploadCrypto, error) {
	// 1. Generate random file key (32 bytes)
	fileKey, err := e2ee.RandomBytes(e2ee.KeySize)
	if err != nil {
		return nil, fmt.Errorf("could not generate file key: %w", err)
	}

	// 2. Generate passphrase and derive wrapping key
	passphrase, err := e2ee.GeneratePassphrase()
	if err != nil {
		return nil, fmt.Errorf("could not generate passphrase: %w", err)
	}

	salt, err := e2ee.RandomBytes(e2ee.KeySize) // 32-byte PBKDF2 salt
	if err != nil {
		return nil, fmt.Errorf("could not generate salt: %w", err)
	}

	wrappingKey := e2ee.DerivePassphraseKey(passphrase, salt)

	// 3. Wrap file key with passphrase-derived key
	wrappedKey, keyNonce, err := e2ee.WrapKey(fileKey, wrappingKey)
	if err != nil {
		return nil, fmt.Errorf("could not wrap file key: %w", err)
	}

	encryptedName, nameNonce, err := e2ee.EncryptName(origName, fileKey)
	if err != nil {
		return nil, fmt.Errorf("could not encrypt filename: %w", err)
	}
	storedExtension := e2ee.ExtractExtension(origName)
	uploadIDBytes, err := e2ee.RandomBytes(32)
	if err != nil {
		return nil, fmt.Errorf("could not generate upload idempotency key: %w", err)
	}

	return &uploadCrypto{
		fileKey:         fileKey,
		passphrase:      passphrase,
		salt:            salt,
		wrappedKey:      wrappedKey,
		keyNonce:        keyNonce,
		encryptedName:   encryptedName,
		nameNonce:       nameNonce,
		storedExtension: storedExtension,
		uploadID:        hex.EncodeToString(uploadIDBytes),
	}, nil
}

// fields are the crypto fields a server request carries.
func (c *uploadCrypto) fields() map[string]string {
	return map[string]string{
		"encrypted_file_key": e2ee.EncodeBase64(c.wrappedKey),
		"file_key_nonce":     e2ee.EncodeBase64(c.keyNonce),
		"file_key_salt":      e2ee.EncodeBase64(c.salt),
		"encrypted_name":     e2ee.EncodeBase64(c.encryptedName),
		"name_nonce":         e2ee.EncodeBase64(c.nameNonce),
		"stored_extension":   c.storedExtension,
	}
}

// sendUploadAttempt streams one upload attempt. err is final; retryErr is an
// ambiguous or passing failure the caller may retry after wait, worded for
// when no retry is left. sent hears the bytes of the body that went out.
func sendUploadAttempt(ctx context.Context, client *http.Client, f *guestFile, attempt int, key []byte, sent func(int64)) (result uploadResponse, wait time.Duration, retryErr error, err error) {
	uploadCtx, cancelUpload := context.WithCancel(ctx)
	pipeReader, pipeWriter := io.Pipe()
	writer := multipart.NewWriter(pipeWriter)
	streamDone := make(chan uploadStreamResult, 1)

	go func() {
		stream := uploadStreamResult{}
		defer func() {
			if stream.err != nil {
				cancelUpload()
				pipeWriter.CloseWithError(stream.err)
			} else {
				pipeWriter.Close()
			}
			streamDone <- stream
		}()
		stream = writeUploadBody(writer, f, attempt, key)
	}()

	req, err := http.NewRequestWithContext(uploadCtx, "POST", baseURL()+"/upload", &countReader{r: pipeReader, sent: sent})
	if err != nil {
		cancelUpload()
		pipeReader.Close()
		<-streamDone
		return result, 0, nil, fmt.Errorf("could not create upload request: %w", err)
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-Upload-Token", f.slot.Rec.Secrets["token"])
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	req.Header.Set("Referer", baseURL()+"/")

	resp, requestErr := client.Do(req)
	if requestErr != nil {
		cancelUpload()
		pipeReader.Close()
		streamResult := <-streamDone
		if streamResult.err != nil && streamResult.local {
			return result, 0, nil, streamResult.err
		}
		return result, 0, fmt.Errorf("upload request failed: %w; the server response was ambiguous and the upload may have completed (upload ID %s)", requestErr, f.slot.Rec.UploadID), nil
	}

	respBody, readErr := readBoundedResponse(resp.Body)
	resp.Body.Close()
	cancelUpload()
	pipeReader.Close()
	streamResult := <-streamDone
	if streamResult.err != nil && streamResult.local {
		return result, 0, nil, streamResult.err
	}

	if readErr != nil {
		if resp.StatusCode != http.StatusOK {
			return result, 0, nil, fmt.Errorf("could not read upload response: %w", readErr)
		}
		if strings.HasPrefix(readErr.Error(), "response exceeds ") {
			return result, 0, nil, fmt.Errorf("server returned HTTP 200 but its response was invalid: %w", readErr)
		}
		return result, 0, fmt.Errorf("server returned HTTP 200 but its response could not be read: %w; the upload may have completed (upload ID %s)", readErr, f.slot.Rec.UploadID), nil
	}

	if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusServiceUnavailable {
		if s, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && s > 0 {
			wait = time.Duration(s) * time.Second
		}
		return result, wait, fmt.Errorf("upload failed: the server is busy (HTTP %d); try again later", resp.StatusCode), nil
	}
	if resp.StatusCode != http.StatusOK {
		var errResp uploadResponse
		if json.Unmarshal(respBody, &errResp) == nil && errResp.Error != "" {
			return result, 0, nil, fmt.Errorf("upload failed: %s", sanitizeTerminalText(errResp.Error))
		}
		return result, 0, nil, fmt.Errorf("upload failed with HTTP %d: %s", resp.StatusCode, sanitizeTerminalText(string(respBody)))
	}

	if err := json.Unmarshal(respBody, &result); err != nil {
		return result, 0, nil, fmt.Errorf("server returned HTTP 200 but its response was invalid: %w; the upload may have completed (upload ID %s)", err, f.slot.Rec.UploadID)
	}
	return result, 0, nil, nil
}

// writeUploadBody encrypts the source into the multipart body (file part
// first, then the crypto metadata fields) for one attempt.
func writeUploadBody(writer *multipart.Writer, f *guestFile, attempt int, key []byte) uploadStreamResult {
	filePath, info, rec := f.path, f.info, f.slot.Rec
	in, err := os.Open(filePath)
	if err != nil {
		return uploadStreamResult{fmt.Errorf("could not open file: %w", err), true}
	}
	defer in.Close()

	// Bind the bytes before sealing, including retries with unchanged stat data.
	st, err := in.Stat()
	if err != nil {
		return uploadStreamResult{fmt.Errorf("could not stat open file: %w", err), true}
	}
	if !st.Mode().IsRegular() {
		return uploadStreamResult{fmt.Errorf("not a regular file: %s", filePath), true}
	}
	if !os.SameFile(info, st) || st.Size() != info.Size() || !st.ModTime().Equal(info.ModTime()) {
		return uploadStreamResult{fmt.Errorf("source file changed before upload attempt %d; upload aborted", attempt), true}
	}

	part, err := writer.CreateFormFile("file", "encrypted.bin")
	if err != nil {
		return uploadStreamResult{err: fmt.Errorf("could not create form file: %w", err)}
	}
	sealer, err := e2ee.NewSealer(key, rec.Header)
	if err != nil {
		return uploadStreamResult{err, true}
	}
	if _, err := part.Write(rec.Header); err != nil {
		return uploadStreamResult{err: err}
	}
	left := st.Size()
	buf := make([]byte, min(left, e2ee.ChunkSize)+e2ee.FrameOverhead)
	for i := 0; i < e2ee.ChunkCount(st.Size()); i++ {
		n := int(min(left, e2ee.ChunkSize))
		plain := buf[4 : 4+n]
		if _, err := io.ReadFull(in, plain); err != nil {
			return uploadStreamResult{err, true}
		}
		if err := f.slot.BindPart(key, i, plain); err != nil {
			return uploadStreamResult{err, true}
		}
		if _, err := part.Write(sealer.Seal(i, buf, n)); err != nil {
			return uploadStreamResult{err: err}
		}
		left -= int64(n)
	}
	if n, err := in.Read(buf[:1]); n != 0 || err != io.EOF {
		return uploadStreamResult{resumable.ErrChanged, true}
	}
	if end, err := os.Stat(filePath); err != nil || !os.SameFile(end, st) || end.Size() != st.Size() || !end.ModTime().Equal(st.ModTime()) {
		return uploadStreamResult{resumable.ErrChanged, true}
	}
	fields := map[string]string{"e2e": "true", "is_temp": "true", "upload_id": rec.UploadID}
	for name, value := range rec.Fields {
		fields[name] = value
	}
	for name, value := range fields {
		if err := writer.WriteField(name, value); err != nil {
			return uploadStreamResult{err: fmt.Errorf("could not write form field %s: %w", name, err)}
		}
	}

	if err := writer.Close(); err != nil {
		return uploadStreamResult{err: fmt.Errorf("could not finalize form: %w", err)}
	}
	return uploadStreamResult{}
}
