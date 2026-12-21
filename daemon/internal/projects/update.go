package projects

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	_ "image/jpeg" // image.Decode reads JPEG logos
	"image/png"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	// maxLogoInput is the largest image update_project takes.
	maxLogoInput = 1 << 20
	// maxLogoPixels bounds the decoded image (width and height each).
	maxLogoPixels = 4096
	// logoSize is the stored logo's largest side.
	logoSize = 128
	// maxNameLen is the longest project name, in characters.
	maxNameLen = 100
)

var iconColor = regexp.MustCompile(`^[a-z]{1,16}$`)

// UpdateProject changes the fields of req that are set (see
// UpdateProjectRequest) and publishes project_upserted.
func (s *Service) UpdateProject(ctx context.Context, req *avenv1.UpdateProjectRequest) (*avenv1.Project, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return nil, err
	}
	// Validate everything before changing anything.
	var name string
	if req.Name != nil {
		name = strings.TrimSpace(req.GetName())
		if name == "" {
			return nil, rpc.InvalidArgument("project name is empty")
		}
		if utf8.RuneCountInString(name) > maxNameLen {
			return nil, rpc.InvalidArgument("project name is longer than %d characters", maxNameLen)
		}
		if strings.ContainsAny(name, "\r\n\t") {
			return nil, rpc.InvalidArgument("project name cannot have a line break or tab")
		}
	}
	if req.DefaultBaseBranch != nil {
		b := req.GetDefaultBaseBranch()
		branches, err := localBranches(ctx, p.Path)
		if err != nil {
			return nil, err
		}
		if i := sort.SearchStrings(branches, b); i >= len(branches) || branches[i] != b {
			return nil, rpc.InvalidArgument("%q is not a branch of %s", b, p.Path)
		}
	}
	if req.IconColor != nil && req.GetIconColor() != "" && !iconColor.MatchString(req.GetIconColor()) {
		return nil, rpc.InvalidArgument("icon color %q is not a color name", req.GetIconColor())
	}
	var logo []byte
	if req.Logo != nil && len(req.GetLogo()) > 0 {
		if s.opts.LogoDir == "" {
			return nil, rpc.FailedPrecondition("this daemon cannot store logos")
		}
		if logo, err = normalizeLogo(req.GetLogo()); err != nil {
			return nil, err
		}
	}

	if req.Name != nil {
		if _, err := s.db.ExecContext(ctx, `UPDATE projects SET name = ? WHERE id = ?`, name, p.Id); err != nil {
			return nil, err
		}
	}
	if req.DefaultBaseBranch != nil {
		if _, err := s.db.ExecContext(ctx, `UPDATE projects SET default_base_branch = ? WHERE id = ?`, req.GetDefaultBaseBranch(), p.Id); err != nil {
			return nil, err
		}
	}
	if req.IconColor != nil {
		if _, err := s.db.ExecContext(ctx, `UPDATE projects SET icon_color = ? WHERE id = ?`, req.GetIconColor(), p.Id); err != nil {
			return nil, err
		}
	}
	if req.Logo != nil {
		if logo == nil {
			s.removeLogo(p.Id)
		} else if err := s.writeLogo(p.Id, logo); err != nil {
			return nil, err
		}
	}
	p, err = s.project(ctx, p.Id)
	if err != nil {
		return nil, err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectUpserted{ProjectUpserted: p}})
	return p, nil
}

// ListBranches lists the local branches of the project's main checkout.
func (s *Service) ListBranches(ctx context.Context, req *avenv1.ListBranchesRequest) (*avenv1.BranchList, error) {
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return nil, err
	}
	branches, err := localBranches(ctx, p.Path)
	if err != nil {
		return nil, err
	}
	return &avenv1.BranchList{Branches: branches}, nil
}

// localBranches returns the repository's local branch names, sorted.
func localBranches(ctx context.Context, dir string) ([]string, error) {
	out, err := git(ctx, gitTimeout, dir, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
	if err != nil {
		return nil, err
	}
	var list []string
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			list = append(list, l)
		}
	}
	sort.Strings(list)
	return list, nil
}

// normalizeLogo decodes a PNG or JPEG, scales it to fit logoSize and
// re-encodes it as PNG, so what is stored and served is always a small,
// plain PNG whatever came in.
func normalizeLogo(data []byte) ([]byte, error) {
	if len(data) > maxLogoInput {
		return nil, rpc.InvalidArgument("logo is larger than 1 MiB")
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || (format != "png" && format != "jpeg") {
		return nil, rpc.InvalidArgument("logo must be a PNG or JPEG image")
	}
	if cfg.Width < 1 || cfg.Height < 1 || cfg.Width > maxLogoPixels || cfg.Height > maxLogoPixels {
		return nil, rpc.InvalidArgument("logo must be at most %dx%d pixels", maxLogoPixels, maxLogoPixels)
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, rpc.InvalidArgument("logo could not be read: %v", err)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, fit(img, logoSize)); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// fit scales img down (box filter, premultiplied alpha) so neither side is
// over max; a smaller image is copied as is.
func fit(img image.Image, max int) image.Image {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	nw, nh := w, h
	if w > max || h > max {
		if w >= h {
			nw, nh = max, (h*max+w/2)/w
		} else {
			nw, nh = (w*max+h/2)/h, max
		}
	}
	nw, nh = maxInt(nw, 1), maxInt(nh, 1)
	out := image.NewNRGBA(image.Rect(0, 0, nw, nh))
	for y := 0; y < nh; y++ {
		y0, y1 := b.Min.Y+y*h/nh, b.Min.Y+maxInt((y+1)*h/nh, y*h/nh+1)
		for x := 0; x < nw; x++ {
			x0, x1 := b.Min.X+x*w/nw, b.Min.X+maxInt((x+1)*w/nw, x*w/nw+1)
			var r, g, bl, a, n uint64
			for sy := y0; sy < y1; sy++ {
				for sx := x0; sx < x1; sx++ {
					cr, cg, cb, ca := img.At(sx, sy).RGBA()
					r, g, bl, a, n = r+uint64(cr), g+uint64(cg), bl+uint64(cb), a+uint64(ca), n+1
				}
			}
			if a == 0 {
				continue
			}
			// Premultiplied sums back to straight alpha.
			out.SetNRGBA(x, y, color.NRGBA{
				R: uint8(r * 0xff / a), G: uint8(g * 0xff / a), B: uint8(bl * 0xff / a), A: uint8(a / n >> 8),
			})
		}
	}
	return out
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func (s *Service) logoPath(id string) string {
	if s.opts.LogoDir == "" || id == "" || strings.ContainsAny(id, `/\.`) {
		return ""
	}
	return filepath.Join(s.opts.LogoDir, id+".png")
}

// readLogo returns the project's stored logo, or nil.
func (s *Service) readLogo(id string) []byte {
	p := s.logoPath(id)
	if p == "" {
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil || len(data) > maxLogoInput {
		return nil
	}
	return data
}

func (s *Service) writeLogo(id string, data []byte) error {
	p := s.logoPath(id)
	if p == "" {
		return errors.New("no logo directory")
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

func (s *Service) removeLogo(id string) {
	if p := s.logoPath(id); p != "" {
		_ = os.Remove(p)
	}
}
