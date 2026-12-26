package exec

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tifuck/one.gy/client/e2ee"
	"github.com/tifuck/one.gy/client/internal/api"
	"github.com/tifuck/one.gy/client/internal/localfs"
	"github.com/tifuck/one.gy/client/internal/logx"
	"github.com/tifuck/one.gy/client/internal/resumable"
	"github.com/tifuck/one.gy/client/internal/state"
)

// Manual transfers (manual.upload / manual.download): one-off uploads and
// downloads outside any sync, in the same pool. The state of an upload is kept
// in <state dir>/uploads (internal/resumable) until its caller knows it is
// done, so uploading the same unchanged file into the same folder again
// continues it, or finds the file it already made. Files larger than one
// request are streamed. A download is simply started again.

const slotKind = "account"

// UploadSource is a local file (absolute path) and the name it gets on one.gy.
type UploadSource struct{ Path, Name string }

// UploadResult is what a manual upload created (Transfer.result).
type UploadResult struct {
	FileID       string `json:"file_id"`
	FolderID     *int64 `json:"folder_id"`
	Path         string `json:"path"` // on one.gy, with the name it got
	BackupStatus string `json:"backup_status"`
}

// Manual runs the manual uploads of the engine.
type Manual struct {
	x *Executor

	mu     sync.Mutex
	active map[string]*manualUpload // slot key -> the upload under way
	names  map[string]bool          // folder + one.gy name taken by an upload under way
	settle sync.Mutex               // one name check after a commit at a time
}

func NewManual(env *Env, stateDir string) *Manual {
	return &Manual{x: New(env, Sync{Root: stateDir, Encryption: "e2ee", Thumbnails: true, KeepExecBit: true}),
		active: map[string]*manualUpload{}, names: map[string]bool{}}
}

// Upload starts uploading srcs as new E2EE files into folder (nil = drive
// root; folderPath is how it is shown) and returns the transfer ids. A file
// already on its way there keeps its transfer. Every source is checked first:
// one that is not a file starts nothing. With hold a finished upload is
// remembered until Ack: a caller that died before it saw the result gets the
// same file when it asks again. ctx must outlive the IPC call.
func (m *Manual) Upload(ctx context.Context, srcs []UploadSource, folder *int64, folderPath string, hold bool) ([]string, error) {
	sizes := make([]int64, len(srcs))
	for i, src := range srcs {
		in, err := localfs.Lstat(src.Path)
		if err != nil {
			return nil, err
		}
		if in.Kind != localfs.KindFile {
			return nil, fmt.Errorf("%s is not a file", filepath.Base(src.Path))
		}
		sizes[i] = in.Size
	}
	ids := []string{}
	for i, src := range srcs {
		ids = append(ids, m.start(ctx, &manualUpload{m: m, src: src, folder: folder, folderPath: folderPath, hold: hold}, sizes[i]))
	}
	return ids, nil
}

// heldUpload is where a finished, unacknowledged upload is remembered.
type heldUpload struct {
	key      []string
	uploadID string
}

func (m *Manual) start(ctx context.Context, u *manualUpload, size int64) string {
	key := strings.Join(u.slotKey(""), "\x00")
	m.mu.Lock()
	defer m.mu.Unlock()
	var before chan struct{}
	if old := m.active[key]; old != nil {
		if !old.t.stopping() {
			old.hold = old.hold || u.hold
			return old.t.ID()
		}
		before = old.ended // cancelled a moment ago: go on where it stops
	}
	t, tctx := m.x.env.Pool.Begin(ctx, "", Up, u.src.Name, size, true, nil)
	u.t, u.activeKey, u.ended = t, key, make(chan struct{})
	m.active[key] = u
	go func() {
		var err error
		defer func() {
			m.mu.Lock()
			m.inactive(u)
			delete(m.names, u.reserved)
			if u.hold && err != nil {
				t.pool.mu.Lock()
				t.pending = &heldUpload{}
				t.pool.mu.Unlock()
			}
			m.mu.Unlock()
			t.Finish(err)
			close(u.ended)
		}()
		defer logx.Recover(&err, "manual upload")
		if before != nil {
			select {
			case <-before:
			case <-tctx.Done():
				<-before // keep the order for whoever waits for this one
				err = tctx.Err()
				return
			}
		}
		if err = t.Start(tctx); err == nil {
			err = u.run(t.Observe(tctx))
		}
	}()
	return t.ID()
}

func (m *Manual) inactive(u *manualUpload) {
	if m.active[u.activeKey] == u {
		delete(m.active, u.activeKey)
	}
}

// done ends a successful upload: its record goes, unless the caller still has
// to hear of it (hold) or believes it cancelled the upload.
func (m *Manual) done(u *manualUpload, slot *resumable.Slot) {
	m.mu.Lock()
	m.inactive(u) // from here on the same file is a new upload
	hold := u.hold
	if hold {
		u.t.pool.mu.Lock()
		u.t.pending = &heldUpload{key: u.slotKey(slot.Rec.Owner), uploadID: slot.Rec.UploadID}
		u.t.pool.mu.Unlock()
	}
	m.mu.Unlock()
	if !hold && !u.t.stopping() {
		slot.Drop()
	}
}

// Ack: the caller has seen the results of these finished transfers.
func (m *Manual) Ack(ids []string) {
	p := m.x.env.Pool
	for _, id := range ids {
		var h *heldUpload
		p.mu.Lock()
		if t := p.all[id]; t != nil && !t.finished.IsZero() {
			h, t.pending = t.pending, nil
		}
		p.mu.Unlock()
		if h == nil || h.uploadID == "" {
			continue
		}
		if s, err := resumable.Open(m.x.s.Root, slotKind, h.key...); err == nil { // else someone asks for it again
			if s.Rec != nil && s.Rec.UploadID == h.uploadID {
				s.Drop()
			}
			s.Close()
		}
	}
}

// Continues reports whether uploading src into folder would take up an upload
// one.gy already has room for, or already has: the same account, folder, name
// and unchanged file.
func (m *Manual) Continues(ctx context.Context, src UploadSource, folder *int64) bool {
	owner, err := m.owner(ctx)
	if err != nil {
		return false
	}
	st, err := os.Stat(src.Path)
	if err != nil {
		return false
	}
	u := &manualUpload{src: src, folder: folder}
	rec := resumable.Peek(m.x.s.Root, slotKind, u.slotKey(owner)...)
	return rec != nil && len(rec.Digests) > 0 && rec.Fits(owner, src.Path, st.Size(), st.ModTime().UnixNano())
}

// owner names the server and account uploads belong to.
func (m *Manual) owner(ctx context.Context) (string, error) {
	a, err := m.x.env.DB.GetAccount(ctx)
	if err != nil || a == nil || !a.SignedIn {
		return "", errors.Join(errors.New("not signed in"), err)
	}
	return a.ServerURL + "|" + strconv.FormatInt(a.UserID, 10), nil
}

// Discarded is what became of the uploads Discard was asked about.
type Discarded struct {
	Discarded int           `json:"discarded"`
	Uploaded  []string      `json:"uploaded"` // local paths: one.gy has the file, nothing to discard
	Failed    []DiscardFail `json:"failed"`   // still remembered
}

type DiscardFail struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Discard drops the interrupted uploads of the given local paths, wherever
// they were going, after cancelling those under way.
func (m *Manual) Discard(ctx context.Context, paths []string) (*Discarded, error) {
	want := map[string]bool{}
	for _, p := range paths {
		want[p] = true
	}
	out := &Discarded{Uploaded: []string{}, Failed: []DiscardFail{}}
	running := map[*manualUpload]bool{}
	m.mu.Lock()
	for _, u := range m.active {
		if want[u.src.Path] {
			m.x.env.Pool.Stop(u.t.ID())
			running[u] = true
		}
	}
	m.mu.Unlock()
	wait := time.After(15 * time.Second)
	for u := range running {
		select {
		case <-u.ended:
		case <-wait:
			return nil, fmt.Errorf("the running upload of %s did not stop; try again", u.src.Name)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	slots, _ := resumable.Find(m.x.s.Root, slotKind, func(r *resumable.Record) bool { return want[r.Path] })
	if len(slots) == 0 {
		return out, nil
	}
	_, syncErr := m.x.env.Tree.Sync(ctx)
	for _, s := range slots {
		p := s.Rec.Path
		there, err := false, syncErr
		if err == nil {
			there, err = m.forget(ctx, s)
		}
		switch {
		case err != nil:
			out.Failed = append(out.Failed, DiscardFail{p, (&manualUpload{}).explain(err).Error()})
		case there:
			out.Uploaded = append(out.Uploaded, p)
		default:
			out.Discarded++
		}
		s.Close()
	}
	return out, nil
}

// errFinishing: too late to discard, too early to say it is there.
var errFinishing = errors.New("one.gy is just finishing this upload; try again in a moment")

// forget drops a remembered upload once one.gy has confirmed that nothing of
// it remains there. there = the file exists: the record stays, so uploading it
// again finds it. The tree must be up to date.
func (m *Manual) forget(ctx context.Context, s *resumable.Slot) (there bool, err error) {
	n, err := m.x.env.DB.GetNode(ctx, "file", s.Rec.Fields["file_id"])
	if err != nil || n != nil && !n.IsTrashed {
		return err == nil, err
	}
	if s.Rec.SessionID != "" {
		c, err := m.x.client()
		if err != nil {
			return false, err
		}
		st, err := c.SessionStatus(ctx, s.Rec.SessionID)
		if err == nil {
			switch st.State {
			case api.SessionCommitted:
				if st.Node != nil && !st.Node.IsTrashed {
					return true, nil
				}
				s.Drop() // deleted since
				return false, nil
			case api.SessionFinalizing:
				return false, errFinishing
			}
			err = c.AbortSession(ctx, s.Rec.SessionID)
		}
		if err != nil && !api.IsCode(err, "not_found") {
			return false, err
		}
	}
	s.Drop()
	return false, nil
}

// drop ends a kept upload here and on one.gy (best effort there: the session
// also expires on its own).
func (m *Manual) drop(s *resumable.Slot) {
	if s.Rec != nil && s.Rec.SessionID != "" {
		if c, err := m.x.client(); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := c.AbortSession(ctx, s.Rec.SessionID); err != nil {
				slog.Debug("upload session not aborted", "err", err)
			}
		}
	}
	s.Drop()
}

// cancelled forgets an upload its user cancelled, but never one the server has
// or may have finished meanwhile: uploading the file again must then find it
// instead of making a second copy.
func (m *Manual) cancelled(s *resumable.Slot) {
	if s.Rec == nil || s.Rec.SessionID == "" {
		return // one request, or the session was just being made: unclear, so remembered
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if there, err := m.forget(ctx, s); there || err != nil {
		slog.Info("cancelled upload is remembered", "on_server", there, "err", err)
	}
}

func folderKeyOf(folder *int64) string {
	if folder == nil {
		return "0|"
	}
	return strconv.FormatInt(*folder, 10) + "|"
}

// manualUpload is one file on its way.
type manualUpload struct {
	m          *Manual
	t          *Transfer
	src        UploadSource
	folder     *int64
	folderPath string
	hold       bool          // under Manual.mu
	activeKey  string        // entry in Manual.active
	reserved   string        // entry in Manual.names
	ended      chan struct{} // closed when the upload is over

	f    *os.File
	size int64
	mt   int64
	mode uint32
}

func (u *manualUpload) run(ctx context.Context) error {
	x := u.m.x
	c, err := x.client()
	if err != nil {
		return err
	}
	caps, err := x.env.Caps(ctx)
	if err != nil {
		return err
	}
	if u.f, err = localfs.OpenForSnapshot(u.src.Path); err != nil {
		if localfs.IsLocked(err) {
			return errors.New("the file is open in another program; close it there and try again")
		}
		return err
	}
	defer u.f.Close()
	in, err := localfs.Fstat(u.f)
	if err != nil {
		return err
	}
	if in.Kind != localfs.KindFile {
		return fmt.Errorf("%s is not a file", u.src.Name)
	}
	u.size, u.mt, u.mode = in.Size, in.MtimeNs, in.Mode
	container := e2ee.ContainerSize(u.size)
	if caps.MaxUpload > 0 && container > caps.MaxUpload {
		return errors.New("this file is larger than one.gy accepts")
	}
	owner, err := u.m.owner(ctx)
	if err != nil {
		return err
	}
	slot, err := resumable.Open(x.s.Root, slotKind, u.slotKey(owner)...)
	if err != nil {
		return err
	}
	defer slot.Close()
	if slot.Rec != nil && (!slot.Rec.Fits(owner, u.src.Path, u.size, u.mt) || slot.Rec.Fields["folder_id"] != folderField(u.folder)) {
		u.m.drop(slot) // the file changed since: never continue under its old key
	}
	for attempt := 0; ; attempt++ {
		resumed := slot.Rec != nil
		node, key, err := u.send(ctx, slot, c, caps, owner, container <= caps.SmallUploadMax)
		if err == nil {
			if err := u.finish(ctx, node, key); err != nil {
				return err
			}
			u.m.done(u, slot)
			return nil
		}
		// not_found for a remembered upload: the file it made was deleted since.
		restart := errors.Is(err, resumable.ErrRestart) || resumed && api.IsCode(err, "not_found")
		switch {
		case restart && attempt == 0:
			slog.Info("interrupted upload cannot be continued; starting over")
			u.m.drop(slot)
			continue
		case restart, errors.Is(err, resumable.ErrChanged):
			u.m.drop(slot)
		case u.t.discarded():
			u.m.cancelled(slot)
		case errors.As(err, new(*api.Error)) && slot.Rec.SessionID == "" && len(slot.Rec.Digests) == 0:
			u.m.drop(slot) // refused before anything was sent
		}
		return u.explain(err)
	}
}

// slotKey names the upload's record: the same local file into the same folder
// (under a name of its own, if it was given one).
func (u *manualUpload) slotKey(owner string) []string {
	key := []string{owner, folderKeyOf(u.folder), u.src.Path}
	if u.src.Name != filepath.Base(u.src.Path) {
		key = append(key, u.src.Name)
	}
	return key
}

// send makes or takes up the upload's record and sends the file.
func (u *manualUpload) send(ctx context.Context, slot *resumable.Slot, c *api.Client, caps *api.Capabilities, owner string, small bool) (*api.Node, []byte, error) {
	var key []byte
	var err error
	if slot.Rec == nil {
		if slot.Rec, err = resumable.NewRecord(owner, u.src.Path, u.size, u.mt, "op-"+token()); err != nil {
			return nil, nil, err
		}
		if slot.Rec.Fields, key, err = u.fields(ctx); err != nil {
			slot.Drop()
			return nil, nil, err
		}
	} else {
		f := slot.Rec.Fields
		key, err = u.m.x.env.Tree.Key(&state.RemoteNode{Kind: "file", IsE2E: true, EncryptedKey: f["encrypted_file_key"], KeyNonce: f["file_key_nonce"]})
		if err != nil {
			return nil, nil, err
		}
	}
	var node *api.Node
	if small {
		node, err = u.small(ctx, slot, c, key)
	} else {
		node, err = u.stream(ctx, slot, c, caps, key)
	}
	return node, key, err
}

// explain words server refusals for the user.
func (u *manualUpload) explain(err error) error {
	var e *api.Error
	if errors.As(err, &e) && e.Message != "" {
		switch e.Code {
		case "quota_exceeded":
			return errors.New("your one.gy storage is full")
		case "locked", "grant_required":
			return errors.New("the app was locked; unlock it and upload the file again to continue")
		case "not_found":
			return errors.New("the one.gy folder no longer exists")
		}
		return errors.New(e.Message)
	}
	if errors.Is(err, api.ErrOffline) {
		return errors.New("one.gy cannot be reached")
	}
	return err
}

// small sends a file that fits in one request from memory. Each attempt has
// its own base nonce; the part digest ties the upload_id to this content, so
// a repeat never takes the file of an earlier content for this one.
func (u *manualUpload) small(ctx context.Context, slot *resumable.Slot, c *api.Client, key []byte) (*api.Node, error) {
	plain, err := io.ReadAll(&ctxReader{ctx, io.NewSectionReader(u.f, 0, u.size+1), func(int) {}})
	if err != nil {
		return nil, err
	}
	if st, err := u.f.Stat(); err != nil || int64(len(plain)) != u.size || st.Size() != u.size || st.ModTime().UnixNano() != u.mt {
		return nil, resumable.ErrChanged
	}
	if err := slot.BindPart(key, 0, plain); err != nil {
		return nil, err
	}
	fields := api.UploadFields{"upload_id": slot.Rec.UploadID, "mode": "e2ee"}
	for k, v := range slot.Rec.Fields {
		fields[k] = v
	}
	sum := sha256.Sum256(plain)
	fields["encrypted_meta"], fields["meta_nonce"], err = e2ee.EncryptMeta(u.meta(fields["file_id"], 1, hex.EncodeToString(sum[:])), key)
	if err != nil {
		return nil, err
	}
	content, err := e2ee.EncryptData(plain, key)
	if err != nil {
		return nil, err
	}
	thumb, nonce := u.thumbnail(key)
	if thumb != nil {
		fields["thumbnail_nonce"] = nonce
	}
	if err := u.t.Wait(ctx, len(content)); err != nil {
		return nil, err
	}
	u.t.Span(0, u.size, true)
	var node *api.Node
	err = api.Patient(ctx, func() (err error) { node, _, err = c.UploadSmall(ctx, fields, content, thumb); return err })
	if api.IsCode(err, "conflict") { // its file was deleted since: the id is used up
		return nil, resumable.ErrRestart
	}
	return node, err
}

// stream sends a larger file through a resumable session.
func (u *manualUpload) stream(ctx context.Context, slot *resumable.Slot, c *api.Client, caps *api.Capabilities, key []byte) (*api.Node, error) {
	p := &poolProgress{t: u.t}
	if len(slot.Rec.Digests) > 0 || !caps.DeferredSHA256 {
		u.t.Phase(PPreparing) // what was sent before is read again and checked
	}
	if !caps.DeferredSHA256 && slot.Rec.CipherSHA256 == "" {
		// A server that wants the hash at create: read the file twice.
		sums, err := slot.Verify(ctx, u.f, key, p)
		if err != nil {
			return nil, err
		}
		slot.Rec.CipherSHA256 = sums.Cipher
		u.t.Phase(PPreparing)
	}
	srv := &deviceUploads{c: c}
	srv.thumb, srv.thumbNonce = u.thumbnail(key)
	sess, sums, err := slot.Upload(ctx, u.f, key, srv, p)
	if err != nil {
		return nil, err
	}
	node := sess.Node
	if node.IsTrashed { // done earlier and deleted since: the user wants it back
		return nil, resumable.ErrRestart
	}
	if node.EncryptedMeta == nil && node.ContentVersion == 1 {
		meta, nonce, err := e2ee.EncryptMeta(u.meta(node.IDString(), 1, sums.Plain), key)
		if err != nil {
			return nil, err
		}
		withMeta, err := c.SetMeta(ctx, node.IDString(), meta, nonce, 1)
		if err != nil { // the file is safe without it; its next download fills it in
			slog.Warn("file details not stored", "file", node.IDString(), "err", err)
		} else {
			withMeta.BackupStatus = node.BackupStatus
			node = withMeta
		}
	}
	return node, nil
}

func (u *manualUpload) meta(fileID string, version int64, sum string) e2ee.Meta {
	return e2ee.Meta{FileID: fileID, ContentVersion: version, PlainSize: u.size, PlainSHA256: sum, MtimeNs: u.mt, Mode: u.mode}
}

func (u *manualUpload) thumbnail(key []byte) ([]byte, string) {
	if !u.m.x.s.Thumbnails {
		return nil, ""
	}
	return sealThumbnail(u.src.Path, u.size, key)
}

func folderField(folder *int64) string {
	if folder == nil {
		return ""
	}
	return strconv.FormatInt(*folder, 10)
}

// fields are the create fields of a new file under a fresh key and a name
// that is free in the folder.
func (u *manualUpload) fields(ctx context.Context) (map[string]string, []byte, error) {
	name, err := u.m.reserveName(ctx, u)
	if err != nil {
		return nil, nil, err
	}
	f := map[string]string{"file_id": uuid4()}
	if u.folder != nil {
		f["folder_id"] = folderField(u.folder)
	}
	key, err := u.m.x.newFileFields(ctx, f, name)
	return f, key, err
}

// finish stores the new file in the cache, wraps its key for a link-shared
// folder, and gives it another name if someone else took it meanwhile.
func (u *manualUpload) finish(ctx context.Context, node *api.Node, key []byte) error {
	x := u.m.x
	status := node.BackupStatus
	ctx = context.WithoutCancel(ctx) // uploaded: too late to cancel
	if linked, err := x.linkNode(ctx, node); err != nil {
		slog.Warn("folder link key not stored", "file", node.IDString(), "err", err)
	} else {
		node = linked
	}
	if err := x.storeNodeNow(ctx, node); err != nil {
		return err
	}
	name, err := u.m.settleName(ctx, u, node, key)
	if err != nil {
		slog.Warn("name of the uploaded file not checked", "file", node.IDString(), "err", err)
	}
	u.t.setResult(&UploadResult{FileID: node.IDString(), FolderID: u.folder, Path: path.Join("/", u.folderPath, name), BackupStatus: status})
	return nil
}

// reserveName picks the first free one.gy name for the file ("a.txt",
// "a (2).txt", ...) and keeps other uploads of this engine off it.
func (m *Manual) reserveName(ctx context.Context, u *manualUpload) (string, error) {
	taken, err := m.taken(ctx, u.folder, "")
	if err != nil {
		return "", err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.names, u.reserved)
	name, err := freeName(u.src.Name, func(n string) bool { return taken[n] || m.names[folderKeyOf(u.folder)+n] })
	if err != nil {
		return "", err
	}
	u.reserved = folderKeyOf(u.folder) + name
	m.names[u.reserved] = true
	return name, nil
}

// settleName renames the committed file when its name was taken while it
// was uploading (another device, or a resumed upload) and returns its name.
func (m *Manual) settleName(ctx context.Context, u *manualUpload, node *api.Node, key []byte) (string, error) {
	m.settle.Lock()
	defer m.settle.Unlock()
	name, err := e2ee.DecryptName(node.EncryptedName, node.NameNonce, key)
	if err != nil {
		return u.src.Name, err
	}
	if _, err := m.x.env.Tree.Sync(ctx); err != nil {
		return name, err
	}
	taken, err := m.taken(ctx, u.folder, node.IDString())
	if err != nil || !taken[name] {
		return name, err
	}
	free, err := freeName(u.src.Name, func(n string) bool { return taken[n] })
	if err != nil {
		return name, err
	}
	enc, nonce, err := e2ee.EncryptName(free, key)
	if err != nil {
		return name, err
	}
	c, err := m.x.client()
	if err != nil {
		return name, err
	}
	ext := node.StoredExtension
	renamed, err := c.RenameFile(ctx, node.IDString(), api.RenameRequest{EncryptedName: e2ee.EncodeBase64(enc), NameNonce: e2ee.EncodeBase64(nonce), StoredExtension: &ext})
	if err != nil {
		return name, err
	}
	return free, m.x.storeNodeNow(ctx, renamed)
}

// taken lists the names in a folder but those of node except.
func (m *Manual) taken(ctx context.Context, folder *int64, except string) (map[string]bool, error) {
	kids, err := m.x.env.DB.Children(ctx, folder)
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, n := range kids {
		if name, ok := m.x.env.Tree.DisplayName(n); ok && (n.Kind != "file" || n.ID != except) {
			out[name] = true
		}
	}
	return out, nil
}

func freeName(name string, taken func(string) bool) (string, error) {
	for i := 1; i < 10000; i++ {
		cand := name
		if i > 1 {
			cand = localfs.InsertSuffix(name, " ("+strconv.Itoa(i)+")")
		}
		if !taken(cand) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("no free name for %s", name)
}

// poolProgress shows a streamed upload on its transfer.
type poolProgress struct{ t *Transfer }

func (p *poolProgress) Checked(n int64) { p.t.Prep(int(n)) }
func (p *poolProgress) Sending(ctx context.Context, pos int64, part int) error {
	if err := p.t.Wait(ctx, part); err != nil {
		return err
	}
	p.t.Span(pos, int64(part), false)
	return nil
}
func (p *poolProgress) Sent(pos int64) { p.t.At(pos) }
func (p *poolProgress) Finishing()     { p.t.Phase(PFinishing) }
func (p *poolProgress) Alive()         { p.t.Alive() }

// deviceUploads is the device-token side of a streamed upload, and what a
// sync upload completes with.
type deviceUploads struct {
	c          *api.Client
	thumb      []byte
	thumbNonce string
}

func (d *deviceUploads) Open(ctx context.Context, rec *resumable.Record) (*api.Session, error) {
	if rec.SessionID != "" {
		st, err := d.c.SessionStatus(ctx, rec.SessionID)
		if !api.IsCode(err, "not_found") {
			return st, err
		}
	}
	body := map[string]any{"upload_id": rec.UploadID, "mode": "e2ee", "chunk_count": e2ee.ChunkCount(rec.Size),
		"cipher_size": e2ee.ContainerSize(rec.Size), "header_b64": e2ee.EncodeBase64(rec.Header)}
	if rec.CipherSHA256 != "" {
		body["cipher_sha256"] = rec.CipherSHA256
	}
	for k, v := range rec.Fields {
		body[k] = v
	}
	s, node, err := d.c.CreateSession(ctx, body)
	if node != nil { // committed before (lost answer)
		return &api.Session{SessionID: rec.SessionID, State: api.SessionCommitted, Node: node}, nil
	}
	return s, err
}

func (d *deviceUploads) Put(ctx context.Context, sessionID string, i int, part []byte, sum string) error {
	return d.c.PutPartSum(ctx, sessionID, i, part, sum)
}

func (d *deviceUploads) Complete(ctx context.Context, sessionID, cipherSHA256 string) (*api.Session, error) {
	opt := map[string]any{}
	if cipherSHA256 != "" {
		opt["cipher_sha256"] = cipherSHA256
	}
	if d.thumb != nil {
		opt["encrypted_thumbnail_b64"], opt["thumbnail_nonce"] = e2ee.EncodeBase64(d.thumb), d.thumbNonce
	}
	return d.c.CompleteSession(ctx, sessionID, opt)
}

func (d *deviceUploads) Status(ctx context.Context, sessionID string) (*api.Session, error) {
	return d.c.SessionStatus(ctx, sessionID)
}

// ManualDownload starts downloading remote files fileIDs into localDir (a
// free name is picked; nothing is overwritten) and returns the transfer
// ids. Every file is checked first: one that cannot be found or named
// starts nothing.
func ManualDownload(ctx context.Context, env *Env, fileIDs []string, localDir string) ([]string, error) {
	nodes := make([]*state.RemoteNode, len(fileIDs))
	locals := make([]string, len(fileIDs))
	for i, fileID := range fileIDs {
		n, err := env.DB.GetNode(ctx, "file", fileID)
		if err != nil {
			return nil, err
		}
		if n == nil || n.IsTrashed {
			return nil, fmt.Errorf("one.gy file %s not found", fileID)
		}
		name, ok := env.Tree.DisplayName(n)
		if !ok {
			return nil, fmt.Errorf("the name of one.gy file %s cannot be decrypted", fileID)
		}
		nodes[i], locals[i] = n, localfs.NamesFor("").ToLocal(name)
	}
	x := New(env, Sync{Root: localDir, KeepExecBit: true})
	ids := []string{}
	for i, n := range nodes {
		ids = append(ids, x.startManualDownload(ctx, n, localDir, locals[i]))
	}
	return ids, nil
}

func (x *Executor) startManualDownload(ctx context.Context, n *state.RemoteNode, localDir, local string) string {
	t, tctx := x.env.Pool.Begin(ctx, "", Down, local, n.PlainSize, true, nil)
	go func() {
		var err error
		defer func() { t.Finish(err) }()
		defer logx.Recover(&err, "manual download")
		if err = t.Start(tctx); err == nil {
			tmp := filepath.Join(localDir, ".onegy-download-"+token())
			defer os.Remove(tmp + ".enc")
			defer os.Remove(tmp + ".plain")
			var got *fetched
			if got, err = x.fetch(t.Observe(tctx), n, tmp+".enc", tmp+".plain", t, true); err == nil {
				x.finishPlain(tmp+".plain", got.meta)
				var name string
				if name, err = placeFree(tmp+".plain", localDir, local); err == nil {
					t.pool.mu.Lock()
					t.path = name
					t.pool.mu.Unlock()
				}
			}
		}
	}()
	return t.ID()
}

// placeFree renames src to dir/name, or "name (2)", "name (3)", ... when taken.
func placeFree(src, dir, name string) (string, error) {
	for i := 1; i < 10000; i++ {
		cand := name
		if i > 1 {
			cand = localfs.InsertSuffix(name, " ("+strconv.Itoa(i)+")")
		}
		err := localfs.RenameNoReplace(src, filepath.Join(dir, cand))
		if !errors.Is(err, os.ErrExist) {
			return cand, err
		}
	}
	return "", fmt.Errorf("no free name for %s", name)
}
