//go:build windows

package localfs

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// longPath adds the \\?\ prefix Go's os package adds internally, for the
// raw Win32 calls below.
func longPath(p string) string {
	if len(p) < 248 || strings.HasPrefix(p, `\\?\`) || !filepath.IsAbs(p) {
		return p
	}
	if strings.HasPrefix(p, `\\`) {
		return `\\?\UNC\` + p[2:]
	}
	return `\\?\` + p
}

func winPath(p string) (*uint16, error) { return windows.UTF16PtrFromString(longPath(p)) }

func infoOf(p string, fi fs.FileInfo) (Info, error) {
	in := Info{Kind: kindOf(fi.Mode()), Size: fi.Size(), MtimeNs: fi.ModTime().UnixNano()}
	var attrs uint32
	if d, ok := fi.Sys().(*syscall.Win32FileAttributeData); ok {
		in.MtimeNs = d.LastWriteTime.Nanoseconds()
		attrs = d.FileAttributes
	}
	if in.Kind == KindSymlink || in.Kind == KindSpecial && attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		return in, nil
	}
	name, err := winPath(p)
	if err != nil {
		return in, err
	}
	h, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		if in.Kind == KindSpecial {
			return in, nil
		}
		return in, &fs.PathError{Op: "open", Path: p, Err: err}
	}
	defer windows.CloseHandle(h)
	if in.Kind == KindSpecial && !cloudFile(&in, h) {
		return in, nil
	}
	return in, fillHandle(&in, h)
}

// cloudFile classifies a Special entry that is a Cloud Files placeholder
// (Go reports those as irregular) by what it holds, and reports whether it
// became a file or folder.
func cloudFile(in *Info, h windows.Handle) bool {
	attrs, tag, err := reparseTag(h)
	if err != nil || !IsCloudTag(tag) {
		return false
	}
	in.Kind = cloudKind(attrs)
	return in.Kind != KindSpecial
}

func fillHandle(in *Info, h windows.Handle) error {
	var d windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &d); err != nil {
		return err
	}
	in.ID = FileID(fmt.Sprintf("%x:%x%08x", d.VolumeSerialNumber, d.FileIndexHigh, d.FileIndexLow))
	in.Dev = uint64(d.VolumeSerialNumber)
	in.Size = int64(d.FileSizeHigh)<<32 | int64(d.FileSizeLow)
	in.MtimeNs = d.LastWriteTime.Nanoseconds()
	// FILE_BASIC_INFO.ChangeTime tracks writes even when LastWriteTime is restored.
	var basic struct {
		Creation, Access, Write, Change windows.Filetime
		Attributes, Padding             uint32
	}
	if windows.GetFileInformationByHandleEx(h, windows.FileBasicInfo, (*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic))) == nil && basic.Change != (windows.Filetime{}) {
		in.CtimeNs = basic.Change.Nanoseconds()
	}
	in.Hidden = d.FileAttributes&(windows.FILE_ATTRIBUTE_HIDDEN|windows.FILE_ATTRIBUTE_SYSTEM) != 0
	return nil
}

// Fstat returns Info of an open file (snapshot checks).
func Fstat(f *os.File) (Info, error) {
	fi, err := f.Stat()
	if err != nil {
		return Info{}, err
	}
	in := Info{Kind: kindOf(fi.Mode()), Size: fi.Size(), MtimeNs: fi.ModTime().UnixNano()}
	if in.Kind == KindSpecial {
		cloudFile(&in, windows.Handle(f.Fd()))
	}
	return in, fillHandle(&in, windows.Handle(f.Fd()))
}

func openShared(p string, share uint32) (*os.File, error) {
	name, err := winPath(p)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, share, nil, windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, &fs.PathError{Op: "open", Path: p, Err: err}
	}
	return os.NewFile(uintptr(h), p), nil
}

// Open opens a file for reading without following a reparse point; other
// processes may keep reading, writing and deleting.
func Open(p string) (*os.File, error) {
	return openShared(p, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE)
}

// OpenAttributes opens a file or folder for its attributes only, without
// following a reparse point. It never conflicts with other processes' share
// modes (Cloud Files placeholder calls need no more).
func OpenAttributes(p string) (*os.File, error) {
	name, err := winPath(p)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), p), nil
}

// ReparseTag returns the attributes of an open file and its reparse tag (0
// when it is no reparse point).
func ReparseTag(f *os.File) (attrs, tag uint32, err error) { return reparseTag(windows.Handle(f.Fd())) }

func reparseTag(h windows.Handle) (attrs, tag uint32, err error) {
	var ti struct{ FileAttributes, ReparseTag uint32 } // FILE_ATTRIBUTE_TAG_INFO
	err = windows.GetFileInformationByHandleEx(h, windows.FileAttributeTagInfo, (*byte)(unsafe.Pointer(&ti)), uint32(unsafe.Sizeof(ti)))
	if ti.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 {
		ti.ReparseTag = 0
	}
	return ti.FileAttributes, ti.ReparseTag, err
}

// OpenForSnapshot opens with share-read only, so writers are blocked while
// the file is read for upload. A locked file fails with IsLocked(err).
func OpenForSnapshot(p string) (*os.File, error) { return openShared(p, windows.FILE_SHARE_READ) }

// IsLocked reports a sharing or lock violation (Office, PST files).
func IsLocked(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}

func move(src, dst string, flags uint32) error {
	s, err := winPath(src)
	if err != nil {
		return err
	}
	d, err := winPath(dst)
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(s, d, flags|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		return &os.LinkError{Op: "rename", Old: src, New: dst, Err: err}
	}
	return nil
}

// RenameNoReplace renames src to dst, failing with fs.ErrExist when dst exists.
func RenameNoReplace(src, dst string) error { return move(src, dst, 0) }

// Replace atomically renames src over dst (dst may exist).
func Replace(src, dst string) error { return move(src, dst, windows.MOVEFILE_REPLACE_EXISTING) }

// SyncDir is a no-op: directories cannot be flushed on Windows, and
// MOVEFILE_WRITE_THROUGH already makes renames durable.
func SyncDir(string) error { return nil }

// Hide sets the hidden attribute (the .onegy folder).
func Hide(p string) error {
	name, err := winPath(p)
	if err != nil {
		return err
	}
	attrs, err := windows.GetFileAttributes(name)
	if err != nil {
		return err
	}
	return windows.SetFileAttributes(name, attrs|windows.FILE_ATTRIBUTE_HIDDEN)
}
