//go:build unix

package stats

import (
	"strconv"

	"golang.org/x/sys/unix"
)

// statfsDisk measures the filesystem holding path; used counts blocks
// reserved for root, as df does.
func statfsDisk(path string) (used, total uint64, fs string, err error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return 0, 0, "", err
	}
	var s unix.Stat_t
	if err := unix.Stat(path, &s); err != nil {
		return 0, 0, "", err
	}
	bsize := uint64(st.Bsize)
	total = uint64(st.Blocks) * bsize
	used = total - uint64(st.Bfree)*bsize
	return used, total, strconv.FormatUint(uint64(s.Dev), 10), nil
}
