package chat

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"math/rand"
	"os"
	"path/filepath"
	"testing"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// noiseImage is an image too large to be kept whole when its line is cut.
func noiseImage(t *testing.T, jpg bool) []byte {
	t.Helper()
	if !jpg {
		_, b := pngBase64(t, 7, 5)
		return append(b, bytes.Repeat([]byte{0xa5}, 100_001)...)
	}
	img := image.NewGray(image.Rect(0, 0, 640, 480))
	rand.New(rand.NewSource(1)).Read(img.Pix)
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// A transcript read at once (decoded in parallel, its image data cut out)
// gives what reading it line by line does, and its images can be fetched.
func TestReadAtOnceIsReadAsWritten(t *testing.T) {
	pngData, jpgData := noiseImage(t, false), noiseImage(t, true)
	rec := func(o any) []byte {
		b, err := json.Marshal(o)
		if err != nil {
			t.Fatal(err)
		}
		return append(b, '\n')
	}
	type m = map[string]any
	src := func(mt string, b []byte) m {
		return m{"type": "image", "source": m{"type": "base64", "media_type": mt, "data": base64.StdEncoding.EncodeToString(b)}}
	}
	var recs [][]byte
	parent := any(nil)
	add := func(o m) {
		id := fmt.Sprintf("u%d", len(recs))
		o["uuid"], o["parentUuid"] = id, parent
		parent = id
		recs = append(recs, rec(o))
	}
	size := 0
	for i := 0; size < 3*parallelFrom; i++ {
		add(m{"type": "user", "message": m{"role": "user", "content": []any{m{"type": "text", "text": fmt.Sprintf("look %d", i)}, src("image/png", pngData)}}})
		add(m{"type": "assistant", "message": m{"id": fmt.Sprintf("m%d", i), "role": "assistant", "content": []any{m{"type": "tool_use", "id": fmt.Sprintf("t%d", i), "name": "Read", "input": m{"file_path": "/a.jpg"}}}}})
		add(m{"type": "user", "message": m{"role": "user", "content": []any{m{"type": "tool_result", "tool_use_id": fmt.Sprintf("t%d", i), "content": []any{src("image/jpeg", jpgData)}}}},
			"toolUseResult": m{"type": "image", "file": m{"base64": base64.StdEncoding.EncodeToString(jpgData)}}})
		add(m{"type": "assistant", "message": m{"id": fmt.Sprintf("n%d", i), "role": "assistant", "content": []any{m{"type": "text", "text": "seen"}}}})
		if i == 3 {
			// Sent after the first message was taken back: the branch goes.
			parent = "u3"
		}
		recs = append(recs, []byte(`{"type":"api-request-blob","message":{"content":"copy"}}`+"\n"), []byte("not json\n"))
		size = len(bytes.Join(recs, nil))
	}
	recs = append(recs, []byte(`{"type":"user","message":{"role":"user","content":"not whole ye`))

	dir := t.TempDir()
	once, grown := filepath.Join(dir, "once.jsonl"), filepath.Join(dir, "grown.jsonl")
	if err := os.WriteFile(once, bytes.Join(recs, nil), 0o600); err != nil {
		t.Fatal(err)
	}
	a := readAll(t, kindClaude, once)
	f, err := os.Create(grown)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	b := NewReader(kindClaude, grown)
	for _, r := range recs {
		if _, err := f.Write(r); err != nil {
			t.Fatal(err)
		}
		if _, err := b.Update(); err != nil {
			t.Fatal(err)
		}
	}
	if a.off != b.off || a.gen != b.gen || a.gen == 0 || len(a.msgs) != len(b.msgs) || len(a.msgs) == 0 {
		t.Fatalf("at once: off %d gen %d, %d messages; as written: off %d gen %d, %d messages", a.off, a.gen, len(a.msgs), b.off, b.gen, len(b.msgs))
	}
	for i := range a.msgs {
		if !proto.Equal(a.msgs[i], b.msgs[i]) {
			t.Fatalf("message %d: %v, want %v", i, a.msgs[i], b.msgs[i])
		}
	}
	for i, want := range [][]byte{pngData, jpgData} {
		ref := a.msgs[i].Images[0]
		if ref.Bytes != uint64(len(want)) || ref.Width == 0 {
			t.Errorf("image of message %d: %v, want %d bytes", i, ref, len(want))
		}
		if got, _, err := a.Image(i, 0); err != nil || !bytes.Equal(got, want) {
			t.Errorf("image of message %d fetched: %d bytes, %v", i, len(got), err)
		}
	}
	if w := a.msgs[1].Images[0]; w.Width != 640 || w.Height != 480 {
		t.Errorf("jpeg is %dx%d", w.Width, w.Height)
	}
}

func TestCutImagesLeavesOtherData(t *testing.T) {
	long := string(bytes.Repeat([]byte("words "), 20_000))
	for _, l := range []string{
		`{"type":"user","toolUseResult":{"data":"` + long + `"}}`,
		`{"type":"user","x":{"data":"iVBORw0KGgo` + long + `\""}}`,
		`{"type":"user","x":{"data":"iVBORw0KGgo="}}`,
	} {
		if got := cutImages([]byte(l)); string(got) != l {
			t.Errorf("%.60s… was cut to %d of %d bytes", l, len(got), len(l))
		}
	}
}

// One frame stays under what a machine's connection holds for a client.
func TestPageIsBoundedBySize(t *testing.T) {
	r := NewReader(kindClaude, "")
	for range 100 {
		r.addText(avenv1.ChatRole_CHAT_ROLE_ASSISTANT, string(bytes.Repeat([]byte("x"), maxText)), 0)
	}
	size := func(msgs []*avenv1.ChatMessage) (n int) {
		for _, m := range msgs {
			n += proto.Size(m)
		}
		return n
	}
	first, _, _ := r.Since(0, 200)
	if n := size(first); n > maxPage || n < maxPage-2*maxText || first[len(first)-1].Index != 99 {
		t.Fatalf("first page: %d messages, %d bytes", len(first), n)
	}
	older := r.Before(int(first[0].Index), 200)
	if size(older) > maxPage || older[len(older)-1].Index != first[0].Index-1 {
		t.Fatalf("page before %d ends at %d", first[0].Index, older[len(older)-1].Index)
	}
}
