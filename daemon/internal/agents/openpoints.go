package agents

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The rule behind the points filed from chats (boardhooks.go): does a reply
// leave the user something to answer, decide or do? It reads words only, in
// English and Vietnamese, and prefers a miss to a false alarm.
// docs/board.md has the measured rates.

// point is what a reply leaves the user: the board item it becomes, in the
// reply's own words.
type point struct {
	why         string // "question", "waiting" or "deferred"
	title, body string // plain text; Markdown
}

// openPoint finds the first point the reply leaves the user; nil when there
// is none. prompt is what the user sent this turn. A point that repeats an
// item in filed does not count: agents list what is pending in reply after
// reply.
func openPoint(prompt, reply string, filed []*avenv1.BoardItem) *point {
	paras := prose(reply)
	titles := make([][]string, len(filed))
	for i, it := range filed {
		titles[i] = words(it.GetTitle())
	}
	known := func(s string) bool {
		if len(titles) == 0 {
			return false
		}
		in := map[string]bool{}
		for _, w := range words(s) {
			in[w] = true
		}
		return slices.ContainsFunc(titles, func(title []string) bool {
			n := 0
			for _, w := range title {
				if in[w] {
					n++
				}
			}
			return n >= 2 && 2*n >= len(title)
		})
	}
	// A question counts where the reply ends: earlier ones are usually
	// answered by the text after them.
	for i := max(0, len(paras)-tailParagraphs); i < len(paras); i++ {
		for _, at := range questionRE.FindAllStringIndex(paras[i].text, -1) {
			q, title := paras[i].text[at[0]:at[1]], plain(paras[i].raw[at[0]:at[1]])
			if (asksUserRE.MatchString(q) || asksWhatRE.MatchString(q)) && !(offerRE.MatchString(q) && !choiceRE.MatchString(q)) && !answered(paras[i].text[at[1]:]) && !known(title) {
				// What follows is what the user needs to answer: options,
				// the agent's recommendation.
				from := i
				if n := len(strings.Fields(title)); n < shortTitle {
					// "Should I merge it?": what comes before says what "it" is.
					before := sentenceRE.FindAllStringIndex(paras[i].text[:at[0]], -1)
					if n < bareTitle && len(before) > 0 {
						title = plain(paras[i].raw[before[len(before)-1][0]:at[1]])
					}
					if i > 0 && !paras[i-1].head {
						from--
					}
				}
				return newPoint("question", title, paras[from:])
			}
		}
	}
	for i, p := range paras {
		for _, at := range sentenceRE.FindAllStringIndex(p.text, -1) {
			s := p.text[at[0]:at[1]]
			if !waitsRE.MatchString(s) || notWaitingRE.MatchString(s) {
				continue
			}
			title, body := plain(p.raw[at[0]:at[1]]), paras[i:i+1]
			if list := listAfter(paras, i); len(list) > 0 {
				// "Decisions for you:" names nothing; its first point does.
				title, body = leadSentence(list[0]), list
				if len(list) > 1 {
					title = fmt.Sprintf("%s (+%d more)", clipRunes(title, maxPointTitle-12), len(list)-1)
				}
			}
			if !known(title) {
				return newPoint("waiting", title, body)
			}
		}
	}
	if len(prompt) > maxDeferPrompt {
		return nil
	}
	var asked map[string]bool
	for i, p := range paras {
		for _, at := range sentenceRE.FindAllStringIndex(p.text, -1) {
			s, title := p.text[at[0]:at[1]], plain(p.raw[at[0]:at[1]])
			if !defersRE.MatchString(s) {
				continue
			}
			if asked == nil {
				asked = map[string]bool{}
				for _, w := range words(prompt) {
					asked[w] = true
				}
			}
			shared := map[string]bool{}
			for _, w := range words(s) {
				if asked[w] {
					shared[w] = true
				}
			}
			if len(shared) >= 2 && !known(title) {
				return newPoint("deferred", title, paras[i:i+1])
			}
		}
	}
	return nil
}

const (
	maxPointTitle = 160  // characters
	maxPointBody  = 2000 // characters
	// A question of fewer words leans on the text before it, and one of
	// fewer still ("Should I?") says nothing alone.
	shortTitle = 8
	bareTitle  = 4
)

// newPoint makes the point's body of paras, up to the next heading; empty
// when it says no more than the title.
func newPoint(why, title string, paras []para) *point {
	var b strings.Builder
	for i, p := range paras {
		if i > 0 && p.head {
			break
		}
		if i > 0 {
			b.WriteString("\n")
			if p.mark == "" || paras[i-1].mark == "" {
				b.WriteString("\n")
			}
		}
		b.WriteString(p.mark + strings.TrimSpace(p.raw))
	}
	pt := &point{why: why, title: clipRunes(title, maxPointTitle), body: clipRunes(b.String(), maxPointBody)}
	if plain(itemRE.ReplaceAllString(pt.body, "")) == pt.title {
		pt.body = ""
	}
	return pt
}

// listAfter is what the lead-in paras[i] ("Decisions for you:", a heading)
// introduces: the list after it, else the paragraph after a heading.
func listAfter(paras []para, i int) []para {
	lead := plain(paras[i].raw)
	bold := strings.HasPrefix(strings.TrimSpace(paras[i].raw), "**") && strings.HasSuffix(strings.TrimSpace(paras[i].raw), "**")
	if !paras[i].head && !bold && !strings.HasSuffix(lead, ":") {
		return nil
	}
	n := i + 1
	for n < len(paras) && paras[n].mark != "" && !paras[n].head {
		n++
	}
	if n == i+1 && n < len(paras) && !paras[n].head {
		n++
	}
	return paras[i+1 : n]
}

func leadSentence(p para) string {
	if at := sentenceRE.FindStringIndex(p.text); at != nil {
		return plain(p.raw[at[0]:at[1]])
	}
	return plain(p.raw)
}

var (
	mdLinkRE = regexp.MustCompile(`!?\[([^\]\n]*)\]\([^)\n]*\)`)
	mdMarkRE = regexp.MustCompile("\\*\\*|__|`")
)

// plain is s on one line without Markdown's marks.
func plain(s string) string {
	s = mdMarkRE.ReplaceAllString(mdLinkRE.ReplaceAllString(s, "$1"), "")
	return strings.Trim(strings.Join(strings.Fields(s), " "), "*_ ")
}

// tailParagraphs is how many of the reply's last paragraphs (or list
// items) are searched for a question.
const tailParagraphs = 4

// maxReply is how much of a reply's end is read: the hook
// answers in time on a slow machine too, whatever the reply's length.
const maxReply = 16 << 10

// maxDeferPrompt: a longer prompt (a brief, a pasted log) shares words with
// any reply, so nothing put off can be matched to it.
const maxDeferPrompt = 1500

var (
	fenceRE  = regexp.MustCompile("(?s)(?:```|~~~).*?(?:```|~~~|$)")
	inlineRE = regexp.MustCompile("`[^`\n]*`")
	linkRE   = regexp.MustCompile(`\]\([^)\n]*\)|https?://\S+`)
	quotedRE = regexp.MustCompile(`"[^"\n]*"|“[^”\n]*”`)
	// A table row or a quote: not the agent speaking to the user.
	asideRE = regexp.MustCompile(`^\s*[|>]`)
	// A heading ("## Decisions for you") or a list item.
	itemRE = regexp.MustCompile(`^\s*(?:[-*+]|\d+[.)]|#+)\s+`)

	// A dot inside a word ("0.4.1") ends no sentence.
	questionRE = regexp.MustCompile(`(?:[^.!?\n]|[.!][^\s.!?])*\?(?:\s|[*_)]|$)`)
	sentenceRE = regexp.MustCompile(`(?:[^.!?\n]|[.!?][^\s.!?*_)])+(?:[.!?]+|$)`)
	wordRE     = regexp.MustCompile(`[\p{L}\p{N}]{4,}`)
)

// asksUserRE: the question is put to the user, not one the text goes on to
// discuss.
var asksUserRE = phrases(
	`(?:should|shall|can|could|may|do|did) (?:i|we)`, `(?:do|did|would|will|can|could|are|have|should) you`, `(?:want|need|like) me to`, `want (?:that|this|it|them)`,
	`(?:ok|okay|fine|good) (?:to|with|for|if)`, `which (?:one|of|option|way|do|would|should)`, `your (?:call|choice|preference|pick)`,
	`sound (?:good|right|ok)`, `is (?:that|this) (?:ok|okay|right|fine|what you)`,
	`(?:bạn|anh|chị|em|mình|tôi|sếp)`, `nhé`, `được (?:không|chưa|chứ)`, `đúng không`, `muốn`, `ok không`,
)

// asksWhatRE: a question that opens like one for the user without naming
// them: "Should the error say A or B?".
var asksWhatRE = regexp.MustCompile(`(?i)^[^\p{L}\p{N}]*(?:(?:so|and|or|first|also|then)[, ]+)?(?:should|shall|which)[^\p{L}\p{N}]`)

// offerRE: more work the user may ignore; nothing waits for the answer.
var offerRE = phrases(`(?:want|like) me to`, `(?:bạn|anh|chị) (?:có )?(?:muốn|cần) (?:tôi|mình|em)`)

// choiceRE: an offer that asks to pick is a decision after all.
var choiceRE = phrases(`or`, `hay`, `hoặc`)

// waitsRE: something is said to need the user.
var waitsRE = phrases(
	`wait(?:s|ing)? (?:on|for) (?:you|your)`, `(?:need|needs|needed|pending|requires?|awaiting) (?:from you|your (?:ok|okay|approval|decision|answer|input|review|call|confirmation|choice|go-ahead|sign-off))`,
	`(?:needs?|left for) you to`, `(?:is|are|it's|that's) your call`, `(?:only|for) you (?:can|to) (?:do|decide|answer|approve|run)`, `up to you`,
	`(?:decisions?|questions?|open points?) for you`, `you(?:'ll| will)? (?:still )?need to (?:decide|approve|choose|confirm)`,
	`please (?:send|tell|give) me`, `tell me (?:which|whether you)`,
	`(?:chờ|đợi|cần) (?:bạn|anh|chị|sếp) (?:chốt|quyết|duyệt|trả lời|xác nhận|chọn|làm|chạy|cho)`,
	`(?:bạn|anh|chị) (?:cần|phải) (?:chốt|quyết|duyệt|trả lời|xác nhận|chọn)`, `(?:còn|đang) chờ (?:bạn|anh|chị)`,
)

// notWaitingRE: the same words saying that nothing is needed.
var notWaitingRE = phrases(
	`nothing`, `no longer`, `(?:don't|doesn't|do not|does not|won't|isn't|not) (?:\S+ )?(?:need|require|wait|waiting|needed)`, `if (?:it|anything|something)`, `without`, `no need`, `unless`, `agents? (?:is |are |that are )?waiting`,
	`(?:when|while|whenever) (?:\S+ ){0,6}wait(?:s|ing)`, `your next (?:message|prompt|reply)`,
	`không (?:cần|phải|còn)`, `(?:nếu|khi) (?:cần|có gì)`,
)

// defersRE: work is put off.
var defersRE = phrases(
	`(?:left|leaving|saved?|parked?|parking) (?:\S+ ){0,3}(?:for later|for now|for another)`, `(?:i|i've|i have) (?:deferred|postponed|skipped|parked)`,
	`i (?:haven't|have not|didn't|did not) (?:\S+ )?(?:do|done|started?|touch|touched|address|addressed|get to|cover|covered|fix|fixed)`,
	`not (?:done|started|covered|included) yet`, `(?:come|get) back to (?:\S+ ){1,4}later`, `separate (?:pr|task|follow-up)`,
	`(?:để|làm|xử lý) sau`, `(?:tôi|em|mình) chưa (?:làm|xử lý|sửa|đụng)`, `tạm (?:hoãn|gác)`,
)

// phrases matches any of the patterns as whole words. RE2's \b knows only
// ASCII letters.
func phrases(ps ...string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)(?:^|[^\p{L}\p{N}])(?:` + strings.Join(ps, "|") + `)(?:[^\p{L}\p{N}]|$)`)
}

// para is a paragraph, heading or list item on one line.
type para struct {
	raw string // as the agent wrote it
	// raw with code, quotes and link targets blanked, byte for byte.
	text string
	mark string // a list item's marker, "- " or "1. "
	head bool
}

// prose is the reply by paragraph and list item, without code blocks,
// quotes and tables.
func prose(md string) []para {
	md = strings.ReplaceAll(md, "’", "'")
	// Fences go first: a cut inside one would turn code into text.
	text := blank(md, fenceRE)
	if cut := len(md) - maxReply; cut > 0 {
		if i := strings.IndexByte(text[cut:], '\n'); i >= 0 {
			cut += i + 1 // from a whole line on
		}
		md, text = md[cut:], text[cut:]
	}
	for _, re := range []*regexp.Regexp{inlineRE, linkRE, quotedRE} {
		text = blank(text, re)
	}
	var out []para
	fresh := true
	for len(md) > 0 {
		n := strings.IndexByte(md, '\n') + 1
		if n == 0 {
			n = len(md)
		}
		raw, l := md[:n], text[:n]
		md, text = md[n:], text[n:]
		if strings.TrimSpace(l) == "" || asideRE.MatchString(raw) {
			fresh = true
			continue
		}
		mark := itemRE.FindString(raw)
		if fresh || mark != "" {
			p := para{head: strings.Contains(mark, "#")}
			if !p.head && mark != "" {
				p.mark = strings.TrimSpace(mark) + " "
			}
			out = append(out, p)
		}
		fresh = false
		// The same bytes of both.
		from, to := len(mark), len(strings.TrimRight(raw, " \t\r\n"))
		from += len(raw[from:to]) - len(strings.TrimLeft(raw[from:to], " \t"))
		p := &out[len(out)-1]
		p.raw, p.text = p.raw+raw[from:to]+" ", p.text+l[from:to]+" "
	}
	return out
}

// blank replaces what re matches with as many spaces, keeping lines.
func blank(s string, re *regexp.Regexp) string {
	return re.ReplaceAllStringFunc(s, func(m string) string {
		b := []byte(m)
		for i := range b {
			if b[i] != '\n' {
				b[i] = ' '
			}
		}
		return string(b)
	})
}

// answered: more than a short remark follows the question in its own
// paragraph, so the text answers it itself.
func answered(rest string) bool { return len([]rune(strings.TrimSpace(rest))) > 160 }

func words(s string) []string { return wordRE.FindAllString(strings.ToLower(s), -1) }
