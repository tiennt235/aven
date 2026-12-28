package chat

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"runtime"
	"strconv"
)

// Reading a Claude Code transcript from the start: files run to hundreds of
// megabytes, most of it images as base64 (each one two or three times) and
// copies of the requests sent. Decoding a line does not depend on the lines
// before it, so it is done on every core and only the result is applied in
// order; image data is cut out before the JSON is parsed.

const (
	// parallelFrom is how much appended data is worth decoding in parallel;
	// a live transcript's growth is far below it.
	parallelFrom = 4 << 20
	// decodeBatch is how much of the file one worker decodes at a time.
	decodeBatch = 1 << 20
	// cutLine is the line length from which image data is looked for.
	cutLine = 64 << 10
)

// claudeLine is a decoded transcript line; ok is false when it holds
// nothing the reader uses.
type claudeLine struct {
	rec    claudeRecord
	root   bool // "parentUuid":null
	text   string
	blocks []claudeBlock
	bad    bool // the message's content is neither text nor blocks
	ok     bool
}

var (
	// markBlob and markShape start the records of what was sent to the API:
	// copies of the conversation.
	markBlob  = []byte(`{"type":"api-request-blob"`)
	markShape = []byte(`{"type":"api-request-shape"`)
	markQueue = []byte(`"type":"queued_command"`)
)

// decodeClaude decodes one line. It touches no Reader.
func decodeClaude(line []byte) (l claudeLine) {
	if bytes.HasPrefix(line, markBlob) || bytes.HasPrefix(line, markShape) {
		return l
	}
	// A big line is read only when it can be a message or a link between
	// two (cheap check: the writer emits compact JSON).
	if len(line) > bigLine && !bytes.Contains(line, markUser) && !bytes.Contains(line, markAssistant) && !bytes.Contains(line, markCompact) && !bytes.Contains(line, markSystem) && !bytes.Contains(line, markParent) {
		return l
	}
	if len(line) > cutLine && !bytes.Contains(line, markAssistant) && (bytes.Contains(line, markUser) || bytes.Contains(line, markQueue)) {
		line = cutImages(line)
	}
	if json.Unmarshal(line, &l.rec) != nil {
		return l
	}
	l.ok = true
	l.rec.readQueued()
	l.root = l.rec.ParentUUID == "" && bytes.Contains(line, markRoot)
	if m := l.rec.Message; m != nil && !l.rec.IsSidechain && (l.rec.Type == "user" || l.rec.Type == "assistant") {
		if json.Unmarshal(m.Content, &l.text) != nil {
			l.bad = json.Unmarshal(m.Content, &l.blocks) != nil
		}
	}
	return l
}

// Keys of the strings that hold an image in a user record: a content
// block's source, and the tool's own copy (toolUseResult), which the
// reader does not use. A quote inside a JSON string is escaped, so these
// bytes only occur as a key.
var (
	keyData   = []byte(`"data":"`)
	keyBase64 = []byte(`"base64":"`)
)

// imageHeads start the base64 of a PNG, JPEG, GIF and WebP.
var imageHeads = [][]byte{[]byte("iVBORw0KGgo"), []byte("/9j/"), []byte("R0lGOD"), []byte("UklGR")}

// headPrefix is how much base64 of an image other than a JPEG is kept to
// read its pixel size (dimsPrefix for a JPEG, whose metadata comes first).
const headPrefix = 32 << 10

// cutImages is line with the data of its images cut to what imageRef
// reads, followed by "#<length>#<last two characters>" (rawImage.size). The
// copies the reader does not use are emptied.
func cutImages(line []byte) []byte {
	var out []byte
	done := 0 // line[:done] is in out
	for at := 0; at < len(line); {
		i, key := bytes.Index(line[at:], keyData), keyData
		if j := bytes.Index(line[at:], keyBase64); j >= 0 && (i < 0 || j < i) {
			i, key = j, keyBase64
		}
		if i < 0 {
			break
		}
		start := at + i + len(key)
		n := bytes.IndexByte(line[start:], '"')
		if n < 0 {
			break
		}
		at = start + n
		val := line[start:at]
		keep := 0
		if bytes.Equal(key, keyData) {
			keep = headPrefix
			if bytes.HasPrefix(val, imageHeads[1]) {
				keep = dimsPrefix
			}
		}
		if n <= keep+64 || !isImage(val) || bytes.IndexByte(val, '\\') >= 0 {
			continue
		}
		if out == nil {
			out = make([]byte, 0, min(len(line), 256<<10))
		}
		out = append(out, line[done:start+keep]...)
		if keep > 0 {
			out = append(out, '#')
			out = strconv.AppendInt(out, int64(n), 10)
			out = append(out, '#')
			out = append(out, val[n-2:]...)
		}
		done = at
	}
	if out == nil {
		return line
	}
	return append(out, line[done:]...)
}

func isImage(b64 []byte) bool {
	for _, h := range imageHeads {
		if bytes.HasPrefix(b64, h) {
			return true
		}
	}
	return false
}

// readClaudeParallel reads the lines of br as Update does one by one,
// decoding batches of them at once. It returns nil at the end of the file.
func (r *Reader) readClaudeParallel(br *bufio.Reader) error {
	type batch struct {
		lines [][]byte
		out   []claudeLine
		done  chan struct{}
	}
	workers := runtime.GOMAXPROCS(0)
	queue := make(chan *batch, workers) // in file order
	var readErr error
	go func() {
		defer close(queue)
		slots := make(chan struct{}, workers)
		for end := false; !end; {
			b := &batch{done: make(chan struct{})}
			for size := 0; size < decodeBatch; {
				line, err := br.ReadBytes('\n')
				if err != nil {
					if !errors.Is(err, io.EOF) {
						readErr = err
					}
					end = true
					break
				}
				size += len(line)
				b.lines = append(b.lines, line)
			}
			slots <- struct{}{}
			go func() {
				b.out = make([]claudeLine, len(b.lines))
				for i, l := range b.lines {
					b.out[i] = decodeClaude(l)
				}
				close(b.done)
				<-slots
			}()
			queue <- b
		}
	}()
	for b := range queue {
		<-b.done
		for i := range b.out {
			off, n := r.off, len(b.lines[i])
			r.off += int64(n)
			r.applyClaude(&b.out[i], off, n)
		}
	}
	return readErr // set before queue was closed
}
