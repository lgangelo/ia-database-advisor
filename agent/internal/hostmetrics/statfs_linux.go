package hostmetrics

import "golang.org/x/sys/unix"

// Supported diz se a coleta existe nesta plataforma.
const Supported = true

func systemStatfs(path string) (Usage, error) {
	var st unix.Statfs_t
	for {
		err := unix.Statfs(path, &st)
		if err == unix.EINTR {
			continue
		}
		if err != nil {
			return Usage{}, err
		}
		break
	}
	unit := uint64(st.Frsize)
	if unit == 0 {
		unit = uint64(st.Bsize)
	}
	return Usage{
		TotalBytes:     st.Blocks * unit,
		FreeBytes:      st.Bfree * unit,
		AvailableBytes: st.Bavail * unit,
		Inodes:         st.Files,
		InodesFree:     st.Ffree,
	}, nil
}
