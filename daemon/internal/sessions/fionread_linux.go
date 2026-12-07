package sessions

import "golang.org/x/sys/unix"

// fionread asks how many bytes a PTY master has ready to read.
const fionread = unix.TIOCINQ
