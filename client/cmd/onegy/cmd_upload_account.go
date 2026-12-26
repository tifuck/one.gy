//go:build !darwin

package main

// Uploads into the signed-in account: a front end to the engine's
// manual.check / manual.upload / transfers.list (desktop/docs/engine-ipc.md).
// The engine reads, encrypts and sends the files; this command waits for the
// result.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/tifuck/one.gy/client/internal/config"
	"github.com/tifuck/one.gy/client/internal/ipc"
	"github.com/tifuck/one.gy/client/internal/state"
)

const (
	defaultUploadFolder = "/CLI uploads"
	guestHint           = "or use --guest for a temporary public link"
)

// signedInUpload decides where an upload without --guest goes: true = the
// account, false = a guest link. A guest link only when this user is
// really signed out; anything unclear is an error, never a silent guest upload.
func signedInUpload(a cliArgs) (bool, error) {
	need := a.flags["account"] != "" || a.flags["to"] != ""
	signedOut := func(revoked bool) (bool, error) {
		switch {
		case revoked:
			return false, fmt.Errorf("this computer was removed from the account: run `onegy login` to sign in again, `onegy logout` to forget the account, %s", guestHint)
		case need:
			return false, errors.New("not signed in: run `onegy login` first")
		}
		return false, nil
	}
	e, err := openEngine(a)
	if err != nil {
		return false, err
	}
	var st accountStatus
	err = e.call("account.status", nil, &st)
	if err == nil {
		if !st.SignedIn {
			return signedOut(st.Revoked)
		}
		if st.Locked || st.LockEnabled && st.AppLocked {
			return false, fmt.Errorf("the account keys are locked: run `onegy unlock` first, %s", guestHint)
		}
		return true, nil
	}
	// No answer: the engine's database says whether anyone is signed in.
	dir, derr := stateDir(a)
	if derr != nil {
		return false, derr
	}
	signedIn, revoked, derr := state.SignedIn(context.Background(), config.DBPath(dir))
	switch {
	case derr != nil:
		return false, fmt.Errorf("could not tell whether this computer is signed in (%v); %w; %s", derr, err, guestHint)
	case !signedIn:
		return signedOut(revoked)
	case errCode(err) == "forbidden":
		return false, fmt.Errorf("ONE.GY Desktop is running and takes no uploads from the command line: upload in the app, %s", guestHint)
	}
	return false, fmt.Errorf("signed in, but %w, %s", err, guestHint)
}

// uploadPaths makes the file arguments absolute; a link is uploaded as the
// file it points to, under its own name.
func uploadPaths(files []string) (paths, names []string, err error) {
	for _, f := range files {
		p, err := uploadPath(f)
		if err != nil {
			return nil, nil, err
		}
		names = append(names, filepath.Base(p))
		if fi, err := os.Lstat(p); err != nil {
			return nil, nil, err
		} else if fi.Mode()&os.ModeSymlink != 0 {
			if p, err = filepath.EvalSymlinks(p); err != nil {
				return nil, nil, err
			}
		}
		paths = append(paths, p)
	}
	return paths, names, nil
}

type transferView struct {
	ID    string  `json:"id"`
	Path  string  `json:"path"`
	Size  int64   `json:"size"`
	Done  int64   `json:"done"`
	State string  `json:"state"`
	Phase string  `json:"phase"`
	Note  *string `json:"note"`
	Error *string `json:"error"`

	Result *struct {
		Path         string `json:"path"`
		BackupStatus string `json:"backup_status"`
	} `json:"result"`
}

func (t transferView) finished() bool {
	return t.State == "done" || t.State == "failed" || t.State == "cancelled"
}

func uploadToAccount(ctx context.Context, a cliArgs, files []string) error {
	paths, names, err := uploadPaths(files)
	if err != nil {
		return err
	}
	e, err := openEngine(a)
	if err != nil {
		return err
	}
	c, err := e.open()
	if err != nil {
		return err
	}
	defer c.close()
	folder := a.flags["to"]
	if folder == "" {
		folder = defaultUploadFolder
	}

	// hold: the engine remembers a finished upload until manual.ack, so if this
	// command is killed the next one gets the same file, not a second copy.
	p := map[string]any{"paths": paths, "names": names, "remote_path": folder}
	var check struct {
		Files []struct {
			Name      string `json:"name"`
			Size      int64  `json:"size"`
			LocalOnly bool   `json:"local_only"`
		} `json:"files"`
		RemoteBackupMaxBytes int64 `json:"remote_backup_max_bytes"`
	}
	if err := c.call("manual.check", p, &check); err != nil {
		var ee *engineError
		if errors.As(err, &ee) && ee.Code == ipc.CodeNoMethod {
			return errors.New("the running sync engine is older than this command: restart it (for example `sudo systemctl restart onegy`)")
		}
		return err
	}
	for _, f := range check.Files {
		switch {
		case f.LocalOnly && check.RemoteBackupMaxBytes == 0:
			fmt.Fprintf(os.Stderr, "Warning: remote backup copies are turned off on this server: %s is stored on one.gy's server only.\n", sanitizeTerminalText(f.Name))
		case f.LocalOnly:
			fmt.Fprintf(os.Stderr, "Warning: %s (%s) is larger than the %s backup limit: it is stored on one.gy's server only, without a remote backup copy.\n",
				sanitizeTerminalText(f.Name), formatSize(f.Size), formatSize(check.RemoteBackupMaxBytes))
		}
	}
	p["hold"] = true
	var started struct {
		TransferIDs []string `json:"transfer_ids"`
		Path        string   `json:"path"`
	}
	if ctx.Err() != nil {
		return errStopped
	}
	if err := c.call("manual.upload", p, &started); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Uploading to one.gy%s\n", sanitizeTerminalText(started.Path))
	return waitTransfers(ctx, c, started.TransferIDs)
}

// stopWait is how long a stopped command waits for its transfers to end: one
// that was just being finished is reported as uploaded.
const stopWait = 15 * time.Second

// waitTransfers shows the transfers until all are finished and reports each.
func waitTransfers(ctx context.Context, c *engineConn, ids []string) error {
	open := map[string]bool{}
	for _, id := range ids {
		open[id] = true
	}
	total := len(open)
	failed := 0
	interrupted := ctx.Done()
	var giveUp <-chan time.Time
	var bar *progress
	var finishedBytes int64
	for len(open) > 0 {
		left := []string{}
		for id := range open {
			left = append(left, id)
		}
		var list []transferView
		if err := c.call("transfers.list", map[string]any{"ids": left}, &list); err != nil {
			return fmt.Errorf("%w; run the same command again to continue", err)
		}
		seen := map[string]bool{}
		done, size := finishedBytes, finishedBytes
		name, phase, note := "", "", ""
		for _, t := range list {
			seen[t.ID] = true
			size += t.Size
			if !t.finished() {
				if t.Phase != "preparing" {
					done += t.Done
				}
				if t.State != "queued" && (name == "" || phase == "Checking") {
					name, phase = t.Path, map[string]string{"preparing": "Checking", "finishing": "Finishing"}[t.Phase]
					if phase == "Checking" && total == 1 {
						done = t.Done
					}
				}
				if t.Note != nil && note == "" {
					note = *t.Note
				}
				continue
			}
			delete(open, t.ID)
			done += t.Size
			finishedBytes += t.Size
			if bar != nil {
				bar.end()
			}
			if giveUp != nil && t.State == "cancelled" {
				failed++
				continue
			}
			if !reportTransfer(t) {
				failed++
				continue
			}
			c.call("manual.ack", map[string]any{"transfer_ids": []string{t.ID}}, nil)
		}
		for _, id := range left {
			if !seen[id] {
				delete(open, id)
				failed++
				fmt.Fprintln(os.Stderr, "Error: the sync engine lost track of an upload; check the folder on one.gy")
			}
		}
		if len(open) == 0 {
			break
		}
		if bar == nil {
			bar = newProgress("", size)
		}
		bar.mu.Lock()
		bar.size, bar.name = size, sanitizeTerminalText(name)
		if total > 1 {
			bar.name = fmt.Sprintf("%d of %d files", total-len(open), total)
		}
		bar.mu.Unlock()
		if phase == "" {
			phase = "Uploading"
		}
		bar.wait(note)
		if note == "" {
			bar.set(phase, done)
		}
		select {
		case <-interrupted:
			for id := range open {
				c.call("transfers.cancel", map[string]any{"id": id, "keep": true}, nil)
			}
			interrupted, giveUp = nil, time.After(stopWait)
		case <-giveUp:
			bar.end()
			return errStopped
		case <-time.After(300 * time.Millisecond):
		}
	}
	if failed > 0 && giveUp != nil {
		return errStopped
	}
	if failed > 0 {
		return fmt.Errorf("%d of %d upload(s) failed; run the same command again to continue interrupted ones", failed, total)
	}
	return nil
}

func reportTransfer(t transferView) bool {
	name := sanitizeTerminalText(t.Path)
	switch {
	case t.State == "done" && t.Result != nil:
		msg := fmt.Sprintf("Uploaded: %s\n", sanitizeTerminalText(t.Result.Path))
		if s := backupText(t.Result.BackupStatus); s != "" {
			msg += fmt.Sprintf("Backup:   %s\n", s)
		}
		if _, err := fmt.Print(msg); err != nil {
			fmt.Fprintf(os.Stderr, "Error: could not print upload result: %v\n", err)
			return false
		}
		return true
	case t.State == "cancelled":
		fmt.Fprintf(os.Stderr, "Error: the upload of %s was cancelled\n", name)
	case t.Error != nil:
		fmt.Fprintf(os.Stderr, "Error: %s: %s\n", name, sanitizeTerminalText(*t.Error))
	default:
		fmt.Fprintf(os.Stderr, "Error: the upload of %s did not finish\n", name)
	}
	return false
}

func discardAccountUploads(a cliArgs, files []string) (res discardResult, err error) {
	in, err := signedInUpload(a)
	if err != nil || !in {
		return res, err
	}
	paths, _, err := uploadPaths(files)
	if err != nil {
		return res, err
	}
	e, err := openEngine(a)
	if err != nil {
		return res, err
	}
	err = e.call("manual.discard", map[string]any{"paths": paths}, &res)
	return res, err
}
