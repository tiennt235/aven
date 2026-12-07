// Package ids makes short random identifiers like "prj_3k9x2m7q1v4b".
package ids

import (
	"crypto/rand"
	"strings"
)

const alphabet = "0123456789abcdefghjkmnpqrstvwxyz" // Crockford base32, lower case

// New returns prefix + "_" + 12 random base32 characters (60 bits).
func New(prefix string) string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	var sb strings.Builder
	sb.WriteString(prefix)
	sb.WriteByte('_')
	for _, c := range b {
		sb.WriteByte(alphabet[c&31])
	}
	return sb.String()
}
