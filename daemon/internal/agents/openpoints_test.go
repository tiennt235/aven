package agents

import (
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func why(p *point) string {
	if p == nil {
		return ""
	}
	return p.why
}

// The item a point becomes, in the reply's words.
func TestOpenPointItem(t *testing.T) {
	for _, c := range []struct{ name, reply, title, body string }{
		{"quotes and the recommendation", "I changed nothing.\n\n**Should `login` say \"Wrong password\" or \"Wrong email\"?**\n\nI recommend \"Wrong email\".",
			`Should login say "Wrong password" or "Wrong email"?`, "**Should `login` say \"Wrong password\" or \"Wrong email\"?**\n\nI recommend \"Wrong email\"."},
		{"after other text", "All done. Should I merge [the PR](https://x.y/1)?", "Should I merge the PR?", "All done. Should I merge [the PR](https://x.y/1)?"},
		{"what it is", "Done.\n\nShould I merge it?", "Should I merge it?", "Done.\n\nShould I merge it?"},
		{"a bare question", "I can write the plan. Should I?", "I can write the plan. Should I?", ""},
		{"nothing to add", "Done.\n\nShould I turn the build cache on in this PR?", "Should I turn the build cache on in this PR?", ""},
		{"a list of decisions", "Done.\n\n**Decisions for you:**\n1. Keep the old API or remove it. I recommend removing it.\n2. The name of the flag.\n\nCI is green.",
			"Keep the old API or remove it. (+1 more)", "1. Keep the old API or remove it. I recommend removing it.\n2. The name of the flag."},
		{"a heading and one point", "### Decisions for you\n\n- Who can publish.\n\n### Status\n\nGreen.", "Who can publish.", ""},
		{"one that says it itself", "- **Waiting on you:** the login on the build box.\n- CI is green.", "Waiting on you: the login on the build box.", ""},
	} {
		p := openPoint("go", c.reply, nil)
		if p == nil || p.title != c.title || p.body != c.body {
			t.Errorf("%s: %+v", c.name, p)
		}
	}
	if p := openPoint("go", "Should I "+strings.Repeat("really ", 80)+"merge?", nil); p == nil || len([]rune(p.title)) > maxPointTitle {
		t.Errorf("long title: %+v", p)
	}
}

// Replies shaped like the ones the rule was measured on (docs/board.md).
func TestOpenPoint(t *testing.T) {
	for _, c := range []struct{ name, prompt, reply, want string }{
		{"asks at the end", "why is the build slow?", "The cache is off, so every run compiles from scratch.\n\nShould I turn it on in this PR?", "question"},
		{"a version number in the question", "plan it", "Two ways.\n\nShould I write this up as the 0.5.0 plan, or start it once 0.4.1 is out?", "question"},
		{"numbered decisions", "check the PR", "Done.\n\n**Decisions for you:**\n1. Keep the old API or remove it. I recommend removing it.\n2. The name of the flag.", "waiting"},
		{"decisions in a heading", "plan now", "The plan is below.\n\n### Decisions for you\n\n1. Audience: everyone, or a list.\n2. Who can publish.", "waiting"},
		{"needs an approval", "release it", "The Python package is out. The npm one is staged and needs your approval.", "waiting"},
		{"still pending", "status?", "- **Waiting on you:** the login on the build box.\n- CI is green.", "waiting"},
		{"Vietnamese question", "gửi tin đi", "Tin đã soạn xong, nội dung ở trên.\n\n**Gửi tin này cho nhóm nhé?**", "question"},
		{"Vietnamese decision", "đọc tin nhắn", "Có ba việc mới.\n\n**Cần bạn chốt:** tên trường trong output.", "waiting"},
		{"an offer that is a choice", "check the design", "Two gaps.\n\nDo you want me to fix them here or in a new PR?", "question"},
		{"puts off a point of the prompt", "fix the login redirect and rename the settings table", "The login redirect works again.\n\nI haven't touched the settings table yet.", "deferred"},

		// Quoted answers and no "you" or "I" in the question.
		{"asks which wording", "Look at src/login.ts (read only, change nothing). Then ask me whether the login error message should say 'Wrong password' or 'Wrong email or password', and stop to wait for my answer.", "`src/login.ts` doesn't exist, so I couldn't look at the current error message. The `src/` folder is empty, git tracks no files in this repo, and there is no login file in its history or in the neighbouring repos. I changed nothing.\n\n**Should the login error message say \"Wrong password\" or \"Wrong email or password\"?**\n\nI recommend \"Wrong email or password\". \"Wrong password\" confirms that the email has an account, which lets someone probe for registered addresses.\n\nIf the file lives in another repo or branch, please send me the path along with your answer.", "question"},

		{"plain report", "merge it", "Merged #12 into master. CI passed on Linux and macOS.", ""},
		{"an offer to ignore", "explain the cache", "It keeps build outputs per lockfile.\n\nWant me to add a diagram?", ""},
		{"Vietnamese offer", "ui probe là gì", "Là chương trình đọc màn hình.\n\nBạn có muốn tôi vẽ sơ đồ không?", ""},
		{"a question it answers", "explain", "Why does it fail? The token expires before the retry, so the second call has no session.", ""},
		{"a question in code", "write the script", "Added the prompt:\n\n```sh\nread -p \"Should I go on?\" x\n```", ""},
		{"a quoted question", "what did they say", "They wrote \"Should we ship this?\" and nobody replied.", ""},
		{"a quote block", "draft the message", "Here is the draft:\n\n> Can you review this today?", ""},
		{"nothing needed", "status", "All green. Nothing is waiting on you.", ""},
		{"describes a feature", "what does the badge show", "The badge counts agents waiting for you.", ""},
		{"an unrelated thing not done", "fix the login redirect", "Fixed. I didn't touch the database.", ""},
		{"an interrupted long brief", strings.Repeat("settings table login ", 100), "I haven't touched the settings table yet.", ""},
		{"empty", "go", "", ""},
	} {
		if got := why(openPoint(c.prompt, c.reply, nil)); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

// A reply that only repeats what is on the board does not count.
func TestOpenPointAlreadyFiled(t *testing.T) {
	filed := []*avenv1.BoardItem{{Title: "Remove the old login endpoint?"}}
	if got := why(openPoint("status?", "CI is green.\n\nShould I remove the old login endpoint?", filed)); got != "" {
		t.Errorf("repeated: %q", got)
	}
	if got := why(openPoint("status?", "Should I remove the old login endpoint?\n\nShould I bump the major version?", filed)); got != "question" {
		t.Errorf("one new: %q", got)
	}
}

// Only the end of a long reply is read, and never code as text.
func TestOpenPointLongReply(t *testing.T) {
	line := "A line of a long report with **bold** text, `code` and a [link](https://example.com/x).\n\n"
	long := strings.Repeat(line, 700)
	if got := why(openPoint("go", long+"Should I merge it?", nil)); got != "question" {
		t.Errorf("asks at the end: %q", got)
	}
	if got := why(openPoint("go", "```\n"+strings.Repeat("echo \"it waits on you\" # waiting on you\n", 2000)+"```\n\nDone.", nil)); got != "" {
		t.Errorf("long code: %q", got)
	}
	n := 0
	for _, p := range prose(long) {
		n += len(p.raw)
	}
	if n > maxReply {
		t.Errorf("read %d bytes", n)
	}
}

func BenchmarkOpenPointLongReply(b *testing.B) {
	reply := strings.Repeat("A line of a long report with **bold** text, `code` and a [link](https://example.com/x).\n\n", 700)
	for b.Loop() {
		openPoint("go", reply, nil)
	}
}
