package files

import (
	"bytes"
	"context"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const maxGitStatusEntries = 20000

var gitStatusTimeout = 10 * time.Second

// gitPathStatus lists the changed, untracked and ignored paths under root
// (`git status --porcelain --ignored=matching`), relative to root.
// Untracked or ignored directories come as one entry ending in "/".
func gitPathStatus(ctx context.Context, rootPath string) (*avenv1.GitPathStatusList, error) {
	root, err := searchRoot(rootPath)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, gitStatusTimeout)
	defer cancel()
	prefixOut, err := gitOutput(ctx, root, "rev-parse", "--show-prefix")
	if err != nil {
		return &avenv1.GitPathStatusList{}, nil // not a work tree
	}
	prefix := strings.TrimSpace(string(prefixOut))
	out, err := gitOutput(ctx, root, "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal", "--", ".")
	if err != nil {
		if ctx.Err() != nil {
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "git status timed out")
		}
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "git status: %v", err)
	}
	l := &avenv1.GitPathStatusList{IsRepo: true}
	recs := bytes.Split(out, []byte{0})
	for i := 0; i < len(recs); i++ {
		rec := string(recs[i])
		if len(rec) < 4 || rec[2] != ' ' {
			continue
		}
		code, p := rec[:2], rec[3:]
		// A rename or copy is followed by its original path.
		if code[0] == 'R' || code[0] == 'C' {
			i++
		}
		if !strings.HasPrefix(p, prefix) {
			continue
		}
		p = strings.TrimPrefix(p, prefix)
		dir := strings.HasSuffix(p, "/")
		rel, ok := cleanRel(strings.TrimSuffix(p, "/"))
		if !ok {
			continue
		}
		if dir {
			rel += "/"
		}
		if len(l.Entries) == maxGitStatusEntries {
			l.Truncated = true
			break
		}
		l.Entries = append(l.Entries, &avenv1.GitPathStatus{Path: rel, Code: code})
	}
	return l, nil
}
