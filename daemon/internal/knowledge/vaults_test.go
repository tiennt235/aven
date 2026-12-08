package knowledge

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestConnectRemoteSaveSyncAndPushConflict(t *testing.T) {
	f := newFixture(t, "")
	bare := newRemote(t, map[string]string{
		"Inbox/.keep":           "",
		"Topics/Retry.md":       "---\ntitle: Retry budgets\ntags: [reliability]\n---\nBody\n",
		".obsidian/app.json":    "{}",
		"Projects/aven/Plan.md": "# Aven plan\n",
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := f.bus.Subscribe(ctx)

	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_RemoteUrl{RemoteUrl: bare}})
	if v.Name != "brain" || v.Path != filepath.Join(f.root, "brain") || v.InboxFolder != "Inbox" || v.RemoteUrl != bare || v.NoteCount != 2 || !v.Managed {
		t.Fatalf("vault: %v", v)
	}
	if e := <-evs; e.GetVaultUpserted().GetId() != v.Id {
		t.Fatalf("event: %v", e)
	}
	// Same name again: refused, nothing overwritten.
	r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ConnectVault{ConnectVault: &avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_RemoteUrl{RemoteUrl: bare}}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("second clone: %v", r)
	}

	// Save a new note and an append, and push.
	res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Push: true, Notes: []*avenv1.DraftNote{
		{Path: "Inbox/Idempotency keys.md", Markdown: "---\ntitle: Idempotency keys\ntags: [api]\n---\nUse them.\n"},
		{Path: "Topics/Retry.md", Markdown: "---\ntitle: ignored\n---\nNew section.", AppendToExisting: true},
	}})
	if !res.Pushed || res.Error != "" || len(res.CommitSha) != 40 {
		t.Fatalf("save: %v", res)
	}
	if got := run(t, bare, "log", "-1", "--format=%H %s", "main"); got != res.CommitSha+" distill: Idempotency keys (+1 more)" {
		t.Fatalf("remote head: %s", got)
	}
	if got := read(t, filepath.Join(v.Path, "Topics/Retry.md")); got != "---\ntitle: Retry budgets\ntags: [reliability]\n---\nBody\n\n---\n\nNew section.\n" {
		t.Fatalf("appended note: %q", got)
	}
	// Only the notes were committed, not other changes in the vault.
	write(t, filepath.Join(v.Path, "scratch.md"), "unrelated")
	run(t, v.Path, "add", "scratch.md")
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, CommitMessage: "one note", Notes: []*avenv1.DraftNote{{Path: "Inbox/B.md", Markdown: "b"}}})
	if files := run(t, v.Path, "show", "--name-only", "--format=", "HEAD"); files != "Inbox/B.md" || res.Pushed {
		t.Fatalf("committed %q, result %v", files, res)
	}
	run(t, v.Path, "reset", "-q", "scratch.md")
	os.Remove(filepath.Join(v.Path, "scratch.md"))

	// Someone else pushed meanwhile: push is rejected, rebased, retried.
	otherClone(t, bare, "Topics/Other.md", "# Other\n")
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Push: true, Notes: []*avenv1.DraftNote{{Path: "Inbox/C.md", Markdown: "# C\n"}}})
	if !res.Pushed || res.Error != "" {
		t.Fatalf("save after remote moved: %v", res)
	}
	if log := run(t, bare, "log", "--format=%s", "main"); !strings.Contains(log, "other: Topics/Other.md") || !strings.HasPrefix(log, "distill: C") {
		t.Fatalf("remote log:\n%s", log)
	}

	// Sync pulls what others pushed.
	otherClone(t, bare, "Topics/Third.md", "# Third\n")
	sv := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SyncVault{SyncVault: &avenv1.SyncVaultRequest{VaultId: v.Id}}}).GetVault()
	if sv.Error != "" || sv.LastSyncedAtUnixMs == 0 || sv.NoteCount != 7 {
		t.Fatalf("sync: %v", sv)
	}
	if _, err := os.Stat(filepath.Join(v.Path, "Topics/Third.md")); err != nil {
		t.Fatal("sync did not pull")
	}
	// .obsidian was never touched.
	if got := read(t, filepath.Join(v.Path, ".obsidian/app.json")); got != "{}" {
		t.Fatalf(".obsidian changed: %q", got)
	}

	if list := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListVaults{ListVaults: &avenv1.ListVaultsRequest{}}}).GetVaultList(); !list.Vaults[0].Managed {
		t.Fatal("list_vaults lost managed")
	}
	// Remove with delete_clone deletes the clone Aven made.
	f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveVault{RemoveVault: &avenv1.RemoveVaultRequest{VaultId: v.Id, DeleteClone: true}}})
	if _, err := os.Stat(v.Path); !os.IsNotExist(err) {
		t.Fatal("clone not deleted")
	}
	if list := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListVaults{ListVaults: &avenv1.ListVaultsRequest{}}}).GetVaultList(); len(list.Vaults) != 0 {
		t.Fatalf("vaults left: %v", list)
	}
}

func TestSyncConflictIsRecorded(t *testing.T) {
	f := newFixture(t, "")
	bare := newRemote(t, map[string]string{"A.md": "one\n"})
	v := f.connect(&avenv1.ConnectVaultRequest{Name: "notes", Source: &avenv1.ConnectVaultRequest_RemoteUrl{RemoteUrl: bare}})
	write(t, filepath.Join(v.Path, "A.md"), "mine\n")
	run(t, v.Path, "commit", "-qam", "mine")
	otherClone(t, bare, "A.md", "theirs\n")
	sv := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SyncVault{SyncVault: &avenv1.SyncVaultRequest{VaultId: v.Id}}}).GetVault()
	if !strings.Contains(sv.Error, "git pull") || !strings.Contains(sv.Error, "onflict") {
		t.Fatalf("sync error: %q", sv.Error)
	}
	// The rebase was aborted: the vault is usable, our commit is intact.
	if got := read(t, filepath.Join(v.Path, "A.md")); got != "mine\n" {
		t.Fatalf("A.md = %q", got)
	}
	if _, err := os.Stat(filepath.Join(v.Path, ".git", "rebase-merge")); err == nil {
		t.Fatal("rebase left in progress")
	}
}

func TestConnectLocalPathUpdateRemove(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "My Notes")
	write(t, filepath.Join(dir, "Idea.md"), "# Idea\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	if v.Path != dir || v.Name != "My Notes" || v.InboxFolder != "" || v.RemoteUrl != "" || v.NoteCount != 1 || v.Managed {
		t.Fatalf("vault: %v", v)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		t.Fatal("plain folder was not made a git repo")
	}
	// Saving works without a remote; push reports that it cannot.
	res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Push: true, Notes: []*avenv1.DraftNote{{Markdown: "---\ntitle: First note\n---\nx"}}})
	if res.Pushed || !strings.Contains(res.Error, "no origin") || res.CommitSha == "" {
		t.Fatalf("save: %v", res)
	}
	if _, err := os.Stat(filepath.Join(dir, "First note.md")); err != nil {
		t.Fatal("note not at the vault root")
	}

	u := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateVault{UpdateVault: &avenv1.UpdateVaultRequest{
		VaultId: v.Id, Name: "Personal", InboxFolder: "Inbox/", DefaultForProjectIds: []string{"prj_1"},
	}}}).GetVault()
	if u.Name != "Personal" || u.InboxFolder != "Inbox" || len(u.DefaultForProjectIds) != 1 {
		t.Fatalf("update: %v", u)
	}
	for _, bad := range []string{"../x", ".obsidian", "/etc"} {
		r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateVault{UpdateVault: &avenv1.UpdateVaultRequest{VaultId: v.Id, InboxFolder: bad}}})
		if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("inbox %q: %v", bad, r)
		}
	}

	// delete_clone never deletes a local folder.
	r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveVault{RemoveVault: &avenv1.RemoveVaultRequest{VaultId: v.Id, DeleteClone: true}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("delete local: %v", r)
	}
	f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveVault{RemoveVault: &avenv1.RemoveVaultRequest{VaultId: v.Id}}})
	if _, err := os.Stat(filepath.Join(dir, "Idea.md")); err != nil {
		t.Fatal("local folder touched")
	}
	r = f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SyncVault{SyncVault: &avenv1.SyncVaultRequest{VaultId: v.Id}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("removed vault: %v", r)
	}
}

// fakeGitHub serves GET /user and repo creation; clone_url points at a
// local bare repo so the push lands somewhere real.
type fakeGitHub struct {
	mu      sync.Mutex
	paths   []string
	bodies  []map[string]any
	bare    string
	failing bool
}

func (g *fakeGitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.Header.Get("Authorization") != "Bearer tok-env" {
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"message":"Bad credentials"}`))
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/user":
		w.Write([]byte(`{"login":"me"}`))
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/repos"):
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		g.paths, g.bodies = append(g.paths, r.URL.Path), append(g.bodies, body)
		if g.failing {
			w.WriteHeader(http.StatusUnprocessableEntity)
			w.Write([]byte(`{"message":"Repository creation failed.","errors":[{"message":"name already exists on this account"}]}`))
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"clone_url": g.bare})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func TestCreateGitHubRepo(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	g := &fakeGitHub{bare: newRemote(t, nil)}
	srv := httptest.NewServer(g)
	defer srv.Close()
	f := newFixture(t, srv.URL)

	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_CreateGithubRepo{CreateGithubRepo: "me/brain"}})
	if v.Name != "brain" || v.RemoteUrl != g.bare || v.InboxFolder != "Inbox" || v.NoteCount != 5 || !v.Managed {
		t.Fatalf("vault: %v", v)
	}
	if g.paths[0] != "/user/repos" || g.bodies[0]["private"] != true || g.bodies[0]["name"] != "brain" {
		t.Fatalf("request: %v %v", g.paths, g.bodies)
	}
	files := run(t, g.bare, "ls-tree", "-r", "--name-only", "main")
	if files != ".obsidian/app.json\nInbox/README.md\nProjects/README.md\nREADME.md\nSources/README.md\nTopics/README.md" {
		t.Fatalf("pushed files:\n%s", files)
	}
	if !hasUpstream(context.Background(), v.Path) {
		t.Fatal("no upstream after the first push")
	}

	// Another owner is an organization.
	g.bare = newRemote(t, nil)
	f.connect(&avenv1.ConnectVaultRequest{Name: "team-brain", Source: &avenv1.ConnectVaultRequest_CreateGithubRepo{CreateGithubRepo: "acme/team-brain"}})
	if g.paths[1] != "/orgs/acme/repos" {
		t.Fatalf("org path %s", g.paths[1])
	}

	g.failing = true
	r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ConnectVault{ConnectVault: &avenv1.ConnectVaultRequest{Name: "x", Source: &avenv1.ConnectVaultRequest_CreateGithubRepo{CreateGithubRepo: "me/x"}}}})
	if msg := r.GetError().GetMessage(); !strings.Contains(msg, "422") || !strings.Contains(msg, "already exists") {
		t.Fatalf("error: %v", r)
	}
	if _, err := os.Stat(filepath.Join(f.root, "x")); !os.IsNotExist(err) {
		t.Fatal("left a folder behind")
	}
}

func TestCredentialArgs(t *testing.T) {
	ctx := context.Background()
	if a := credentialArgs(ctx, "git@github.com:me/brain.git"); a != nil {
		t.Fatalf("ssh: %v", a)
	}
	if a := credentialArgs(ctx, "https://gitlab.com/me/brain.git"); a != nil {
		t.Fatalf("gitlab: %v", a)
	}
	t.Setenv("GITHUB_TOKEN", "secret-token")
	a := strings.Join(credentialArgs(ctx, "https://github.com/me/brain.git"), " ")
	if !strings.Contains(a, `$GITHUB_TOKEN`) || strings.Contains(a, "secret-token") {
		t.Fatalf("env helper: %s", a)
	}
	// gh account matching the owner.
	t.Setenv("GITHUB_TOKEN", "")
	dir := t.TempDir()
	writeScript(t, dir, "gh", `#!/bin/sh
case "$*" in
"auth status --json hosts --hostname github.com") echo '{"hosts":{"github.com":[{"state":"success","active":true,"login":"work"},{"state":"success","active":false,"login":"me"}]}}' ;;
*) exit 1 ;;
esac
`)
	onPath(t, dir)
	a = strings.Join(credentialArgs(ctx, "https://github.com/Me/brain.git"), " ")
	if !strings.Contains(a, "gh auth token --hostname github.com --user me") {
		t.Fatalf("gh helper: %s", a)
	}
	if a := credentialArgs(ctx, "https://github.com/stranger/brain.git"); a != nil {
		t.Fatalf("unknown owner should use git's own helpers: %v", a)
	}
}
