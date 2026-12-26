//go:build !unix

package backupjobs

import "os"

func openNoFollow(path string) (*os.File, error) { return os.Open(path) }

func ownedBy(os.FileInfo, int) bool { return true }

func chown(string, int, int) error { return nil }
