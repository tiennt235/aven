// Package version holds build metadata for avend.
package version

// Version is set at build time with -ldflags "-X .../version.Version=v0.1.0".
var Version = "dev"

// Protocol is the wire protocol version. Bump it on any incompatible change
// to proto/aven/v1 so clients can refuse to talk to a mismatched daemon.
const Protocol uint32 = 1
