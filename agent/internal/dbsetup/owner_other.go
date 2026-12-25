//go:build !unix

package dbsetup

import "os"

func owner(os.FileInfo) (uid, gid int, ok bool) { return 0, 0, false }
