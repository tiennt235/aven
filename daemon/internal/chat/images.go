package chat

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	_ "image/gif" // image.DecodeConfig formats
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"strconv"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Images stay in the transcript: a message carries a reference to each
// (ChatImage: part, media type, size, pixel size) and the reader keeps where
// its bytes are, the transcript line and the image's place among that line's
// images, to read them again on demand (read_chat_image). The line is
// walked in one order (lineImages) both when it is first read and when an
// image is fetched.

// rawImage is an image as a transcript line holds it: base64 data.
type rawImage struct {
	mediaType string
	b64       string
}

// size is the image's length in bytes. cutImages may have cut the data to
// "<its start>#<length>#<its last two characters>".
func (img rawImage) size() uint64 {
	n, tail := len(img.b64), img.b64[max(0, len(img.b64)-2):]
	if _, cut, ok := strings.Cut(img.b64, "#"); ok {
		if l, t, ok := strings.Cut(cut, "#"); ok {
			n, _ = strconv.Atoi(l)
			tail = t
		}
	}
	return uint64(max(0, base64.StdEncoding.DecodedLen(n)-strings.Count(tail, "=")))
}

// imgLoc is where a message's image is: the line's offset and length, and
// its place among the line's images.
type imgLoc struct {
	off int64
	n   int
	nth int
}

// dimsPrefix is how much base64 is decoded to read an image's pixel size:
// enough for a PNG or GIF header and a JPEG whose metadata comes first.
const dimsPrefix = 128 << 10

// imageRef describes img as part part of a message.
func imageRef(part int, img rawImage) *avenv1.ChatImage {
	ref := &avenv1.ChatImage{Part: uint32(part), MediaType: img.mediaType, Bytes: img.size()}
	head, _, _ := strings.Cut(img.b64, "#")
	if len(head) > dimsPrefix {
		head = head[:dimsPrefix]
	}
	head = head[:len(head)/4*4]
	if b, err := base64.StdEncoding.DecodeString(head); err == nil {
		if cfg, format, err := image.DecodeConfig(bytes.NewReader(b)); err == nil {
			ref.Width, ref.Height = uint32(cfg.Width), uint32(cfg.Height)
			if ref.MediaType == "" {
				ref.MediaType = "image/" + format
			}
		}
	}
	if ref.MediaType == "" {
		ref.MediaType = sniffImage(head)
	}
	return ref
}

// sniffImage names the type of base64 data from its first bytes.
func sniffImage(b64 string) string {
	b, _ := base64.StdEncoding.DecodeString(b64[:min(len(b64), 16)])
	return imageType(b)
}

// imageType is the media type of data by its magic bytes, "" when it is not
// a PNG, JPEG, GIF or WebP.
func imageType(b []byte) string {
	switch {
	case bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case bytes.HasPrefix(b, []byte{0xff, 0xd8, 0xff}):
		return "image/jpeg"
	case bytes.HasPrefix(b, []byte("GIF87a")), bytes.HasPrefix(b, []byte("GIF89a")):
		return "image/gif"
	case len(b) >= 12 && bytes.Equal(b[:4], []byte("RIFF")) && bytes.Equal(b[8:12], []byte("WEBP")):
		return "image/webp"
	}
	return ""
}

// claudeImage is a Claude Code image block's source.
type claudeImage struct {
	Type   string `json:"type"`
	Source *struct {
		Type      string `json:"type"`
		MediaType string `json:"media_type"`
		Data      string `json:"data"`
	} `json:"source"`
}

func (c claudeImage) raw() (rawImage, bool) {
	if c.Type != "image" || c.Source == nil || c.Source.Data == "" {
		return rawImage{}, false
	}
	return rawImage{mediaType: c.Source.MediaType, b64: c.Source.Data}, true
}

// dataURL reads "data:image/png;base64,…".
func dataURL(u string) (rawImage, bool) {
	rest, ok := strings.CutPrefix(u, "data:")
	if !ok {
		return rawImage{}, false
	}
	meta, data, ok := strings.Cut(rest, ",")
	if !ok || !strings.HasSuffix(meta, ";base64") || data == "" {
		return rawImage{}, false
	}
	return rawImage{mediaType: strings.TrimSuffix(meta, ";base64"), b64: data}, true
}

// lineImages lists a transcript line's images in the order the reader
// numbers them: Claude Code, a user record's blocks in order, a
// tool_result's own images where it stands; Codex, a message's
// input_image items, then a tool output's.
func lineImages(kind string, line []byte) []rawImage {
	var out []rawImage
	if kind == kindCodex {
		var l codexLine
		if json.Unmarshal(line, &l) != nil {
			return nil
		}
		raw := l.Payload
		if len(raw) == 0 {
			raw = line
		}
		var it codexItem
		if json.Unmarshal(raw, &it) != nil {
			return nil
		}
		for _, c := range it.Content {
			if img, ok := c.image(); ok {
				out = append(out, img)
			}
		}
		for _, c := range codexOutputItems(it.Output) {
			if img, ok := c.image(); ok {
				out = append(out, img)
			}
		}
		return out
	}
	var rec claudeRecord
	if json.Unmarshal(line, &rec) != nil {
		return nil
	}
	rec.readQueued()
	if rec.Message == nil {
		return nil
	}
	var blocks []claudeBlock
	if json.Unmarshal(rec.Message.Content, &blocks) != nil {
		return nil
	}
	for _, b := range blocks {
		switch b.Type {
		case "image":
			if img, ok := b.image(); ok {
				out = append(out, img)
			}
		case "tool_result":
			out = append(out, resultImages(b.Content)...)
		}
	}
	return out
}

// resultImages are a tool_result content's images.
func resultImages(raw json.RawMessage) []rawImage {
	var blocks []claudeImage
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &blocks) != nil {
		return nil
	}
	var out []rawImage
	for _, b := range blocks {
		if img, ok := b.raw(); ok {
			out = append(out, img)
		}
	}
	return out
}

// errNoImage: the message or part is not there (any more).
var errNoImage = errors.New("no such image")

// Image returns the bytes and media type of message index's image part,
// read again from the transcript.
func (r *Reader) Image(index, part int) ([]byte, string, error) {
	r.mu.Lock()
	locs := r.imgs[index]
	fi := r.fi
	if part < 0 || part >= len(locs) || fi == nil {
		r.mu.Unlock()
		return nil, "", errNoImage
	}
	loc := locs[part]
	r.mu.Unlock()

	f, err := os.Open(r.path)
	if err != nil {
		return nil, "", err
	}
	defer f.Close()
	if now, err := f.Stat(); err != nil || !os.SameFile(now, fi) {
		return nil, "", errNoImage
	}
	br := bufio.NewReaderSize(io.NewSectionReader(f, loc.off, int64(loc.n)), 256<<10)
	line, err := io.ReadAll(br)
	if err != nil {
		return nil, "", err
	}
	imgs := lineImages(r.kind, line)
	if loc.nth >= len(imgs) {
		return nil, "", errNoImage
	}
	img := imgs[loc.nth]
	data, err := base64.StdEncoding.DecodeString(img.b64)
	if err != nil {
		return nil, "", err
	}
	mt := img.mediaType
	if t := imageType(data); t != "" {
		mt = t
	}
	return data, mt, nil
}
