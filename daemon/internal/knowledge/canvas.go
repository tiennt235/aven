package knowledge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Canvas file nodes, in pixels (the json-canvas skill's file preview size).
const (
	canvasNodeW = 400
	canvasNodeH = 240
	// canvasPitch is the distance between neighbouring nodes after scaling.
	canvasPitch = 520
	canvasGrid  = 20
)

// canvasDoc is a JSON Canvas 1.0 document (jsoncanvas.org/spec/1.0).
type canvasDoc struct {
	Nodes []canvasNode `json:"nodes"`
	Edges []canvasEdge `json:"edges"`
}

type canvasNode struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	File   string `json:"file,omitempty"`
}

type canvasEdge struct {
	ID       string `json:"id"`
	FromNode string `json:"fromNode"`
	ToNode   string `json:"toNode"`
	ToEnd    string `json:"toEnd,omitempty"`
}

// ExportGraphCanvas writes the graph as Aven/Graph <date>.canvas and
// commits it.
func (s *Service) ExportGraphCanvas(ctx context.Context, req *avenv1.ExportGraphCanvasRequest) (*avenv1.SaveNotesResult, error) {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return nil, err
	}
	notes, err := vaultGraph(v.Path)
	if err != nil {
		return nil, err
	}
	doc := buildCanvas(notes, req.GetPositions())
	if len(doc.Nodes) == 0 {
		return nil, rpc.InvalidArgument("no notes to export")
	}
	data, err := json.MarshalIndent(doc, "", "\t")
	if err != nil {
		return nil, err
	}
	unlock := s.lock(v.Id)
	defer unlock()
	rel := freeName(v.Path, fmt.Sprintf("%s/Graph %s", avenFolder, time.Now().Format("2006-01-02")), ".canvas")
	abs := filepath.Join(v.Path, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(abs, append(data, '\n'), 0o644); err != nil {
		return nil, err
	}
	msg := fmt.Sprintf("aven: export graph to %s (%d notes, %d links)", filepath.Base(rel), len(doc.Nodes), len(doc.Edges))
	return s.commitPaths(ctx, v, []string{rel}, msg, req.GetPush())
}

// freeName returns base+ext, or base (2)+ext and so on, whichever is not
// taken in the vault.
func freeName(root, base, ext string) string {
	rel := base + ext
	for i := 2; ; i++ {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(rel))); os.IsNotExist(err) {
			return rel
		}
		rel = fmt.Sprintf("%s (%d)%s", base, i, ext)
	}
}

// buildCanvas lays notes out at the client's positions, scaled so
// neighbours sit about canvasPitch apart and snapped to a 20px grid, as
// file nodes; every resolved link between two exported notes is an edge.
// Without positions every note goes on a grid. Ids are 16 hex characters
// derived from the paths, so a re-export of the same graph keeps them.
func buildCanvas(notes []*avenv1.GraphNote, positions []*avenv1.CanvasPosition) canvasDoc {
	byPath := map[string]*avenv1.GraphNote{}
	for _, n := range notes {
		byPath[n.Path] = n
	}
	type pt struct {
		path string
		x, y float64
	}
	var pts []pt
	seen := map[string]bool{}
	for _, p := range positions {
		if byPath[p.GetPath()] == nil || seen[p.GetPath()] || math.IsNaN(p.GetX()) || math.IsNaN(p.GetY()) {
			continue
		}
		seen[p.GetPath()] = true
		pts = append(pts, pt{p.GetPath(), p.GetX(), p.GetY()})
	}
	if len(positions) == 0 {
		cols := int(math.Ceil(math.Sqrt(float64(len(notes)))))
		for i, n := range notes {
			pts = append(pts, pt{n.Path, float64(i % cols), float64(i / cols)})
		}
	}
	scale := canvasScale(len(pts), func(i int) (float64, float64) { return pts[i].x, pts[i].y })
	doc := canvasDoc{Nodes: []canvasNode{}, Edges: []canvasEdge{}}
	used := map[string]bool{}
	ids := map[string]string{}
	snap := func(f float64) int { return int(math.Round(f/canvasGrid)) * canvasGrid }
	for _, p := range pts {
		id := canvasID(used, "node", p.path)
		ids[p.path] = id
		doc.Nodes = append(doc.Nodes, canvasNode{
			ID: id, Type: "file", File: p.path, Width: canvasNodeW, Height: canvasNodeH,
			X: snap(p.x*scale - canvasNodeW/2), Y: snap(p.y*scale - canvasNodeH/2),
		})
	}
	for _, p := range pts {
		links := append([]string(nil), byPath[p.path].Links...)
		sort.Strings(links)
		for _, to := range links {
			if ids[to] == "" || to == p.path {
				continue
			}
			doc.Edges = append(doc.Edges, canvasEdge{ID: canvasID(used, "edge", p.path+"\x00"+to), FromNode: ids[p.path], ToNode: ids[to], ToEnd: "arrow"})
		}
	}
	return doc
}

// canvasScale returns the factor that puts the median nearest-neighbour
// distance at canvasPitch.
func canvasScale(n int, at func(int) (float64, float64)) float64 {
	if n < 2 {
		return 1
	}
	var nn []float64
	for i := 0; i < n; i++ {
		xi, yi := at(i)
		best := math.Inf(1)
		for j := 0; j < n; j++ {
			if i == j {
				continue
			}
			xj, yj := at(j)
			if d := math.Hypot(xi-xj, yi-yj); d < best {
				best = d
			}
		}
		if best > 0 && !math.IsInf(best, 1) {
			nn = append(nn, best)
		}
	}
	if len(nn) == 0 {
		return 1
	}
	sort.Float64s(nn)
	return canvasPitch / nn[len(nn)/2]
}

// canvasID is a 16-character lowercase hex id from key, unique in used.
func canvasID(used map[string]bool, kind, key string) string {
	for i := 0; ; i++ {
		sum := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%d", kind, key, i)))
		id := hex.EncodeToString(sum[:8])
		if !used[id] {
			used[id] = true
			return id
		}
	}
}
