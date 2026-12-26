package localfs

import (
	"os"
	"path/filepath"
	"testing"
)

func TestWindowsHandleChangeTime(t *testing.T) {
	p := filepath.Join(t.TempDir(), "doc")
	if err := os.WriteFile(p, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	in, err := Lstat(p)
	if err != nil || in.CtimeNs == 0 {
		t.Fatalf("missing change time: %+v %v", in, err)
	}
	f, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if opened, err := Fstat(f); err != nil || opened.CtimeNs != in.CtimeNs {
		t.Fatalf("open handle and path disagree: %+v %v", opened, err)
	}
}
