//go:build unix

package backupjobs

import (
	"os"
	"syscall"
)

// openNoFollow recusa link simbólico e não fica preso num FIFO.
func openNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

func ownedBy(fi os.FileInfo, uid int) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && (int(st.Uid) == uid || st.Uid == 0)
}

func chown(path string, uid, gid int) error { return os.Lchown(path, uid, gid) }
