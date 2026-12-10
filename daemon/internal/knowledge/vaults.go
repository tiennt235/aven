package knowledge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ghauth"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

var nameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

// canonical resolves symlinks so paths compare reliably (macOS /private).
func canonical(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if r, err := filepath.EvalSymlinks(abs); err == nil {
		return r, nil
	}
	return abs, nil
}

// ConnectVault registers a vault from a remote (cloned under VaultRoot), a
// local folder (used in place) or a new private GitHub repo.
func (s *Service) ConnectVault(ctx context.Context, req *avenv1.ConnectVaultRequest) (*avenv1.Vault, error) {
	var (
		dir, remote      string
		managed, created bool
		err              error
	)
	switch src := req.GetSource().(type) {
	case *avenv1.ConnectVaultRequest_RemoteUrl:
		remote = strings.TrimSpace(src.RemoteUrl)
		if remote == "" {
			return nil, rpc.InvalidArgument("remote_url is empty")
		}
		dir, err = s.newVaultDir(req.GetName(), repoBase(remote))
		if err != nil {
			return nil, err
		}
		if _, err := gitNet(ctx, filepath.Dir(dir), remote, "clone", "--", remote, dir); err != nil {
			os.RemoveAll(dir)
			return nil, err
		}
		managed = true
	case *avenv1.ConnectVaultRequest_LocalPath:
		dir, err = canonical(src.LocalPath)
		if err != nil {
			return nil, rpc.InvalidArgument("local_path: %v", err)
		}
		if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
			return nil, rpc.InvalidArgument("local_path %s is not an existing folder", dir)
		}
		// A vault must commit, so a plain folder becomes a git repo. Its
		// files stay as they are; nothing is committed until notes are saved.
		if !isRepo(ctx, dir) {
			if _, err := git(ctx, gitLocalTimeout, dir, "init", "-q"); err != nil {
				return nil, err
			}
		}
		remote = originURL(ctx, dir)
	case *avenv1.ConnectVaultRequest_CreateGithubRepo:
		dir, remote, err = s.createGitHubVault(ctx, req.GetName(), src.CreateGithubRepo)
		if err != nil {
			return nil, err
		}
		managed, created = true, true
	default:
		return nil, rpc.InvalidArgument("one of remote_url, local_path or create_github_repo is required")
	}

	name := req.GetName()
	if name == "" {
		name = filepath.Base(dir)
	}
	inbox, err := inboxFolder(dir, req.GetInboxFolder(), true)
	if err != nil {
		if managed {
			os.RemoveAll(dir)
		}
		return nil, err
	}
	v := &vaultRow{Vault: &avenv1.Vault{Id: ids.New("vlt"), Name: name, RemoteUrl: remote, Path: dir, InboxFolder: inbox, Managed: managed}, managed: managed}
	// A vault Aven created keeps sources; an imported one follows its
	// layout (on only when it has Sources/) until the user sets it.
	var keep any
	if created {
		keep = true
	}
	v.KeepSources = created || hasSourcesFolder(dir)
	_, err = s.db.ExecContext(ctx, `INSERT INTO vaults (id, name, remote_url, path, inbox_folder, managed, created_at, keep_sources) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		v.Id, v.Name, v.RemoteUrl, v.Path, v.InboxFolder, v.managed, time.Now().UnixMilli(), keep)
	if err != nil {
		if managed {
			os.RemoveAll(dir)
		}
		if strings.Contains(err.Error(), "UNIQUE") {
			return nil, rpc.InvalidArgument("%s is already a vault", dir)
		}
		return nil, err
	}
	out := withCount(v.Vault)
	s.publish(out)
	return out, nil
}

// repoBase is the last path element of a git URL without .git.
func repoBase(remote string) string {
	remote = strings.TrimSuffix(strings.TrimRight(remote, "/"), ".git")
	if i := strings.LastIndexAny(remote, "/:"); i >= 0 {
		remote = remote[i+1:]
	}
	return remote
}

// newVaultDir picks <VaultRoot>/<name>, which must not exist yet.
func (s *Service) newVaultDir(name, fallback string) (string, error) {
	if s.opts.VaultRoot == "" {
		return "", rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "this daemon has no vault root")
	}
	if name == "" {
		name = fallback
	}
	if !nameRe.MatchString(name) {
		return "", rpc.InvalidArgument("vault name %q: use letters, digits, '.', '_' or '-'", name)
	}
	if err := os.MkdirAll(s.opts.VaultRoot, 0o755); err != nil {
		return "", err
	}
	root, err := canonical(s.opts.VaultRoot)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, name)
	if _, err := os.Stat(dir); err == nil {
		return "", rpc.InvalidArgument("%s already exists; pick another name", dir)
	}
	return dir, nil
}

// inboxFolder validates folder (relative to dir). With dflt and an empty
// folder it picks "Inbox" when that exists, else the root.
func inboxFolder(dir, folder string, dflt bool) (string, error) {
	folder = filepath.ToSlash(strings.TrimSpace(folder))
	if filepath.IsAbs(folder) || strings.HasPrefix(folder, "/") {
		return "", rpc.InvalidArgument("inbox_folder %q must be a folder inside the vault", folder)
	}
	folder = strings.Trim(folder, "/")
	if folder == "" {
		if dflt {
			if fi, err := os.Stat(filepath.Join(dir, "Inbox")); err == nil && fi.IsDir() {
				return "Inbox", nil
			}
		}
		return "", nil
	}
	clean := path.Clean(folder)
	if clean == ".." || strings.HasPrefix(clean, "../") || path.IsAbs(clean) || hiddenPath(clean) {
		return "", rpc.InvalidArgument("inbox_folder %q must be a folder inside the vault", folder)
	}
	return clean, nil
}

// hiddenPath reports whether a relative slash path is in .git, .obsidian,
// .trash or any other dot folder.
func hiddenPath(rel string) bool {
	for _, seg := range strings.Split(rel, "/") {
		if strings.HasPrefix(seg, ".") && seg != "." {
			return true
		}
	}
	return false
}

// UpdateVault sets name (kept when empty), inbox folder and default
// projects. Clients send the vault's full editable state.
func (s *Service) UpdateVault(ctx context.Context, req *avenv1.UpdateVaultRequest) (*avenv1.Vault, error) {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return nil, err
	}
	if n := strings.TrimSpace(req.GetName()); n != "" {
		v.Name = n
	}
	if v.InboxFolder, err = inboxFolder(v.Path, req.GetInboxFolder(), false); err != nil {
		return nil, err
	}
	v.DefaultForProjectIds = req.GetDefaultForProjectIds()
	idsJSON, _ := json.Marshal(append([]string{}, v.DefaultForProjectIds...))
	if _, err := s.db.ExecContext(ctx, `UPDATE vaults SET name = ?, inbox_folder = ?, default_for_project_ids = ? WHERE id = ?`,
		v.Name, v.InboxFolder, string(idsJSON), v.Id); err != nil {
		return nil, err
	}
	if req.KeepSources != nil {
		v.KeepSources = req.GetKeepSources()
		if _, err := s.db.ExecContext(ctx, `UPDATE vaults SET keep_sources = ? WHERE id = ?`, v.KeepSources, v.Id); err != nil {
			return nil, err
		}
	}
	out := withCount(v.Vault)
	s.publish(out)
	return out, nil
}

// RemoveVault forgets a vault. delete_clone deletes the folder only when
// Aven made it under VaultRoot; a local_path vault's folder is never
// deleted.
func (s *Service) RemoveVault(ctx context.Context, req *avenv1.RemoveVaultRequest) error {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return err
	}
	unlock := s.lock(v.Id)
	defer unlock()
	if req.GetDeleteClone() {
		if !v.managed || !s.underRoot(v.Path) {
			return rpc.InvalidArgument("%s was not cloned by Aven; remove the vault without delete_clone and delete the folder yourself", v.Path)
		}
		if err := os.RemoveAll(v.Path); err != nil {
			return err
		}
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM vaults WHERE id = ?`, v.Id); err != nil {
		return err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_VaultRemoved{VaultRemoved: v.Id}})
	return nil
}

func (s *Service) underRoot(p string) bool {
	if s.opts.VaultRoot == "" {
		return false
	}
	root, err := canonical(s.opts.VaultRoot)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(root, p)
	return err == nil && rel != "." && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)
}

// SyncVault pulls (rebase, autostash) and pushes pending commits. A
// failure is recorded on the vault rather than returned.
func (s *Service) SyncVault(ctx context.Context, id string) (*avenv1.Vault, error) {
	v, err := s.vault(ctx, id)
	if err != nil {
		return nil, err
	}
	unlock := s.lock(v.Id)
	defer unlock()
	v.Error = ""
	if err := syncRepo(ctx, v.Path); err != nil {
		v.Error = err.Error()
	}
	v.LastSyncedAtUnixMs = time.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, `UPDATE vaults SET last_synced_at = ?, error = ? WHERE id = ?`, v.LastSyncedAtUnixMs, v.Error, v.Id); err != nil {
		return nil, err
	}
	out := withCount(v.Vault)
	s.publish(out)
	return out, nil
}

func syncRepo(ctx context.Context, dir string) error {
	remote := originURL(ctx, dir)
	if remote == "" {
		return nil // local-only vault: nothing to sync
	}
	if hasUpstream(ctx, dir) {
		if _, err := gitNet(ctx, dir, remote, "pull", "--rebase", "--autostash"); err != nil {
			_, _ = git(ctx, gitLocalTimeout, dir, "rebase", "--abort")
			return err
		}
	}
	if _, err := git(ctx, gitLocalTimeout, dir, "rev-parse", "--verify", "-q", "HEAD"); err != nil {
		return nil // no commits yet
	}
	return push(ctx, dir, remote)
}

// ---- new GitHub vault ----

// defaultLayout is written to vaults Aven creates (never to imported ones).
var defaultLayout = map[string]string{
	"README.md":          "# %s\n\nAn Obsidian vault managed with Aven. New notes land in Inbox/.\n",
	"Inbox/README.md":    "# Inbox\n\nNew notes land here. Move them to Projects/ or Topics/ once reviewed.\n",
	"Projects/README.md": "# Projects\n\nNotes tied to a repository, one folder per project.\n",
	"Topics/README.md":   "# Topics\n\nEvergreen notes moved out of Inbox.\n",
	"Sources/README.md":  "# Sources\n\nRaw imported conversations, linked from notes.\n",
	".obsidian/app.json": "{\n  \"newFileLocation\": \"folder\",\n  \"newFileFolderPath\": \"Inbox\",\n  \"alwaysUpdateLinks\": true\n}\n",
}

// createGitHubVault creates a private repo "<owner>/<name>" (or "<name>"
// for the default account), writes the default layout, commits and pushes.
func (s *Service) createGitHubVault(ctx context.Context, name, spec string) (string, string, error) {
	owner, repo, ok := strings.Cut(strings.TrimSpace(spec), "/")
	if !ok {
		owner, repo = "", owner
	}
	if !nameRe.MatchString(repo) || (owner != "" && !ghauth.ValidLogin(owner)) {
		return "", "", rpc.InvalidArgument("create_github_repo %q: want <owner>/<name>", spec)
	}
	dir, err := s.newVaultDir(name, repo)
	if err != nil {
		return "", "", err
	}
	token, err := ghauth.Token(ctx, owner)
	if err != nil {
		return "", "", err
	}
	// The repo goes to the token's user, or to an organization.
	var user struct {
		Login string `json:"login"`
	}
	if err := s.githubREST(ctx, token, http.MethodGet, "/user", nil, &user); err != nil {
		return "", "", err
	}
	endpoint := "/user/repos"
	if owner != "" && !strings.EqualFold(owner, user.Login) {
		endpoint = "/orgs/" + owner + "/repos"
	}
	var created struct {
		CloneURL string `json:"clone_url"`
	}
	err = s.githubREST(ctx, token, http.MethodPost, endpoint, map[string]any{
		"name": repo, "private": true, "description": "Obsidian vault (Aven)", "auto_init": false,
	}, &created)
	if err != nil {
		return "", "", err
	}

	fail := func(err error) (string, string, error) {
		os.RemoveAll(dir)
		return "", "", fmt.Errorf("created %s/%s on GitHub but could not set up the vault: %w", owner, repo, err)
	}
	if _, err := git(ctx, gitLocalTimeout, filepath.Dir(dir), "-c", "init.defaultBranch=main", "init", "-q", dir); err != nil {
		return fail(err)
	}
	for rel, content := range defaultLayout {
		if rel == "README.md" {
			content = fmt.Sprintf(content, repo)
		}
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return fail(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			return fail(err)
		}
	}
	steps := [][]string{
		{"add", "-A"},
		{"commit", "-q", "-m", "Create vault"},
		{"remote", "add", "origin", created.CloneURL},
	}
	for _, args := range steps {
		if _, err := git(ctx, gitLocalTimeout, dir, args...); err != nil {
			return fail(err)
		}
	}
	if _, err := gitNet(ctx, dir, created.CloneURL, "push", "-u", "origin", "HEAD"); err != nil {
		return fail(err)
	}
	return dir, created.CloneURL, nil
}

// githubREST calls the GitHub REST API. Errors carry the HTTP status and
// GitHub's message.
func (s *Service) githubREST(ctx context.Context, token, method, p string, body, out any) error {
	base := s.opts.APIURL
	if base == "" {
		base = "https://api.github.com"
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(base, "/")+p, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		var e struct {
			Message string `json:"message"`
			Errors  []struct {
				Message string `json:"message"`
			} `json:"errors"`
		}
		msg := strings.TrimSpace(string(data))
		if json.Unmarshal(data, &e) == nil && e.Message != "" {
			msg = e.Message
			for _, d := range e.Errors {
				if d.Message != "" {
					msg += " (" + d.Message + ")"
				}
			}
		}
		return fmt.Errorf("GitHub API: %d %s: %s", resp.StatusCode, http.StatusText(resp.StatusCode), msg)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return errors.New("GitHub API: bad response: " + err.Error())
		}
	}
	return nil
}
