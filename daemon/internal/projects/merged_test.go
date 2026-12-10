package projects

import (
	"context"
	"path/filepath"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestBranchMerged(t *testing.T) {
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	p := f.add(t, repo)
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "feature"})
	ctx := context.Background()
	merged, base, err := f.svc.BranchMerged(ctx, wt.Id)
	if err != nil || !merged || base != "main" {
		t.Fatalf("fresh worktree: merged=%v base=%q err=%v", merged, base, err)
	}
	write(t, filepath.Join(wt.Path, "f.txt"), "x\n")
	run(t, wt.Path, "add", ".")
	run(t, wt.Path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "work")
	if merged, _, err := f.svc.BranchMerged(ctx, wt.Id); err != nil || merged {
		t.Fatalf("ahead of main: merged=%v err=%v", merged, err)
	}
	run(t, repo, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--ff-only", "feature")
	if merged, _, err := f.svc.BranchMerged(ctx, wt.Id); err != nil || !merged {
		t.Fatalf("after merge: merged=%v err=%v", merged, err)
	}
	if _, _, err := f.svc.BranchMerged(ctx, "wt_missing"); err == nil {
		t.Fatal("unknown worktree accepted")
	}
}
