package projects

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"google.golang.org/protobuf/proto"
)

func testImage(w, h int, enc string) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 200, G: 40, B: 40, A: 255})
		}
	}
	var b bytes.Buffer
	if enc == "jpeg" {
		_ = jpeg.Encode(&b, img, nil)
	} else {
		_ = png.Encode(&b, img)
	}
	return b.Bytes()
}

func TestUpdateProjectName(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()
	repo := newRepo(t, "app")
	p := f.add(t, repo)

	got, err := f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String("  Aven desktop ")})
	if err != nil {
		t.Fatal(err)
	}
	if got.GetName() != "Aven desktop" || got.GetPath() != p.Path {
		t.Fatalf("renamed: %v", got)
	}
	// Persisted, and the folder kept its name.
	list, _ := f.svc.ListProjects(ctx)
	if len(list) != 1 || list[0].GetName() != "Aven desktop" {
		t.Fatalf("list after rename: %v", list)
	}
	if _, err := os.Stat(repo); err != nil {
		t.Fatal(err)
	}
	// Worktrees still go in the directory chosen at add time.
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "fix"})
	if want := filepath.Join(f.root, "app", "fix"); wt.GetPath() != want {
		t.Fatalf("worktree path %s, want %s", wt.GetPath(), want)
	}

	for _, bad := range []string{"", "   ", "a\nb", strings.Repeat("x", 101)} {
		_, err := f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String(bad)})
		wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "name")
	}
	_, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: "prj_nope", Name: proto.String("x")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "prj_nope")
}

func TestUpdateProjectBranchAndColor(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()
	repo := newRepo(t, "app")
	run(t, repo, "branch", "develop")
	p := f.add(t, repo)

	b, err := f.svc.ListBranches(ctx, &avenv1.ListBranchesRequest{ProjectId: p.Id})
	if err != nil || !slices.Equal(b.GetBranches(), []string{"develop", "main"}) {
		t.Fatalf("branches %v, %v", b, err)
	}
	got, err := f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, DefaultBaseBranch: proto.String("develop"), IconColor: proto.String("teal")})
	if err != nil || got.GetDefaultBaseBranch() != "develop" || got.GetIconColor() != "teal" || got.GetName() != "app" {
		t.Fatalf("update: %v, %v", got, err)
	}
	_, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, DefaultBaseBranch: proto.String("nope")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not a branch")
	_, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, IconColor: proto.String("#fff")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "color")
	// A refused update changes nothing, even its valid fields.
	_, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String("x"), IconColor: proto.String("BAD")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "color")
	got, _ = f.svc.project(ctx, p.Id)
	if got.GetName() != "app" {
		t.Fatalf("partial update applied: %v", got)
	}
	got, _ = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, IconColor: proto.String("")})
	if got.GetIconColor() != "" || got.GetDefaultBaseBranch() != "develop" {
		t.Fatalf("reset color: %v", got)
	}
}

func TestUpdateProjectLogo(t *testing.T) {
	logos := filepath.Join(t.TempDir(), "logos")
	f := newFixture(t, Options{LogoDir: logos})
	ctx := context.Background()
	p := f.add(t, newRepo(t, "app"))

	got, err := f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: testImage(512, 256, "jpeg")})
	if err != nil {
		t.Fatal(err)
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(got.GetLogo()))
	if err != nil || format != "png" || cfg.Width != 128 || cfg.Height != 64 {
		t.Fatalf("stored logo %v %s %dx%d", err, format, cfg.Width, cfg.Height)
	}
	img, _ := png.Decode(bytes.NewReader(got.GetLogo()))
	if r, g, _, a := img.At(10, 10).RGBA(); r>>8 < 190 || g>>8 > 50 || a>>8 != 255 {
		t.Fatalf("scaled color %d %d %d", r>>8, g>>8, a>>8)
	}
	if _, err := os.Stat(filepath.Join(logos, p.Id+".png")); err != nil {
		t.Fatal(err)
	}
	list, _ := f.svc.ListProjects(ctx)
	if !bytes.Equal(list[0].GetLogo(), got.GetLogo()) {
		t.Fatal("list has no logo")
	}
	// A small one is kept at its size.
	got, _ = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: testImage(32, 32, "png")})
	if cfg, _, _ := image.DecodeConfig(bytes.NewReader(got.GetLogo())); cfg.Width != 32 {
		t.Fatalf("small logo %d wide", cfg.Width)
	}

	for _, bad := range [][]byte{[]byte("<svg xmlns='http://www.w3.org/2000/svg'/>"), []byte("GIF89a"), make([]byte, maxLogoInput+1)} {
		_, err := f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: bad})
		wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "logo")
	}
	_, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: testImage(5000, 10, "png")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "pixels")

	// Empty resets to automatic; a set name leaves the logo alone.
	got, _ = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String("x")})
	if len(got.GetLogo()) == 0 {
		t.Fatal("rename dropped the logo")
	}
	got, err = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: []byte{}})
	if err != nil || len(got.GetLogo()) != 0 {
		t.Fatalf("reset: %v %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(logos, p.Id+".png")); !os.IsNotExist(err) {
		t.Fatalf("logo file left: %v", err)
	}

	// Removing the project removes its logo.
	_, _ = f.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: p.Id, Logo: testImage(8, 8, "png")})
	if err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: p.Id}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(logos, p.Id+".png")); !os.IsNotExist(err) {
		t.Fatalf("logo kept after remove: %v", err)
	}

	// Without a logo directory, logos are refused.
	g := newFixture(t, Options{})
	q := g.add(t, newRepo(t, "other"))
	_, err = g.svc.UpdateProject(ctx, &avenv1.UpdateProjectRequest{ProjectId: q.Id, Logo: testImage(8, 8, "png")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "logo")
}

func TestUpdateProjectHandlers(t *testing.T) {
	f := newFixture(t, Options{LogoDir: t.TempDir()})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	p := f.add(t, newRepo(t, "app"))

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBranches{ListBranches: &avenv1.ListBranchesRequest{ProjectId: p.Id}}})
	if !slices.Equal(r.GetBranchList().GetBranches(), []string{"main"}) {
		t.Fatalf("list_branches: %v", r)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	events := f.bus.Subscribe(ctx)
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateProject{UpdateProject: &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String("Renamed"), Logo: testImage(16, 16, "png")}}})
	if r.GetProject().GetName() != "Renamed" || len(r.GetProject().GetLogo()) == 0 {
		t.Fatalf("update_project: %v", r)
	}
	for {
		e, ok := <-events
		if !ok {
			t.Fatal("no project_upserted event")
		}
		if pu := e.GetProjectUpserted(); pu != nil {
			if pu.GetName() != "Renamed" {
				t.Fatalf("project_upserted: %v", pu)
			}
			break
		}
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateProject{UpdateProject: &avenv1.UpdateProjectRequest{ProjectId: p.Id, Name: proto.String("")}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("empty name: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBranches{ListBranches: &avenv1.ListBranchesRequest{ProjectId: "prj_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown project: %v", r)
	}
}
