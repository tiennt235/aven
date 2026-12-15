package assistant

import (
	"reflect"
	"testing"
)

func TestShellWords(t *testing.T) {
	for _, c := range []struct {
		in   string
		want []string
	}{
		{"bash", []string{"bash"}},
		{"  npm   run  dev ", []string{"npm", "run", "dev"}},
		// What broke: a script in single quotes is one word, its double quotes untouched.
		{`bash -c 'f=a.md; echo "== $f"; tr -dc "\000" < "$f" | wc -c; exec bash'`,
			[]string{"bash", "-c", `f=a.md; echo "== $f"; tr -dc "\000" < "$f" | wc -c; exec bash`}},
		{`echo "a b" 'c d' e\ f`, []string{"echo", "a b", "c d", "e f"}},
		{`echo "say \"hi\" \$HOME \\ \n"`, []string{"echo", `say "hi" $HOME \ \n`}},
		{`printf '' x`, []string{"printf", "", "x"}},
		{`a"b"'c'd`, []string{"abcd"}},
		{"git commit -m \"line one\nline two\"", []string{"git", "commit", "-m", "line one\nline two"}},
		{"", nil},
	} {
		got, err := shellWords(c.in)
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("shellWords(%q) = %q, %v; want %q", c.in, got, err, c.want)
		}
	}
	for _, bad := range []string{`bash -c 'echo hi`, `echo "unclosed`} {
		if _, err := shellWords(bad); err == nil {
			t.Errorf("shellWords(%q): no error for an unclosed quote", bad)
		}
	}
}
