package agentcli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
)

var boardKinds = map[string]avenv1.BoardItemKind{
	"decision":  avenv1.BoardItemKind_BOARD_ITEM_KIND_DECISION,
	"action":    avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION,
	"question":  avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION,
	"follow-up": avenv1.BoardItemKind_BOARD_ITEM_KIND_FOLLOW_UP,
}

var boardPriorities = map[string]avenv1.BoardPriority{
	"":   avenv1.BoardPriority_BOARD_PRIORITY_UNSPECIFIED,
	"P1": avenv1.BoardPriority_BOARD_PRIORITY_P1,
	"P2": avenv1.BoardPriority_BOARD_PRIORITY_P2,
	"P3": avenv1.BoardPriority_BOARD_PRIORITY_P3,
}

func kindWord(k avenv1.BoardItemKind) string {
	for w, v := range boardKinds {
		if v == k {
			return w
		}
	}
	return "item"
}

func (r *runner) board(ctx context.Context, sub string, args []string) error {
	fs := flag.NewFlagSet("board "+sub, flag.ContinueOnError)
	switch sub {
	case "list":
		return r.boardList(ctx, fs, args)
	case "add":
		kind := fs.String("kind", "", "")
		body := fs.String("body", "", "")
		bodyFile := fs.String("body-file", "", "")
		priority := fs.String("priority", "", "")
		blocking := fs.Bool("blocking", false, "")
		notBlocking := fs.Bool("not-blocking", false, "")
		blocks := fs.String("blocks", "", "")
		duplicateOf := fs.String("duplicate-of", "", "")
		project := fs.String("project", "", "")
		noProject := fs.Bool("no-project", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		title, err := one(pos, "item: one quoted title")
		if err != nil {
			return err
		}
		k, ok := boardKinds[*kind]
		if !ok {
			return &usageError{"board add needs --kind decision, action, question or follow-up"}
		}
		p, ok := boardPriorities[strings.ToUpper(*priority)]
		if !ok {
			return &usageError{"--priority is P1, P2 or P3"}
		}
		if *blocking && *notBlocking {
			return &usageError{"--blocking or --not-blocking, not both"}
		}
		if *project != "" && *noProject {
			return &usageError{"--project or --no-project, not both"}
		}
		if *bodyFile != "" {
			if *body != "" {
				return &usageError{"--body or --body-file, not both"}
			}
			b, err := r.env.ReadFile(*bodyFile)
			if err != nil {
				return err
			}
			*body = string(b)
		}
		req := &avenv1.AddBoardItemRequest{ProjectId: *project, NoProject: *noProject, Kind: k, Title: title, Body: *body, Priority: p, Blocks: *blocks, DuplicateOf: *duplicateOf}
		if *blocking || *notBlocking {
			req.BlocksCaller = proto.Bool(*blocking)
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_AddBoardItem{AddBoardItem: req}})
		if err != nil {
			return err
		}
		it := f.GetBoardItem()
		return r.print(it, func(w io.Writer) { fmt.Fprintf(w, "On the board: %s %s\n", it.GetId(), it.GetTitle()) })
	case "close":
		resolution := fs.String("resolution", "", "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		id, err := one(pos, "board item")
		if err != nil {
			return err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_CloseBoardItem{CloseBoardItem: &avenv1.CloseBoardItemRequest{ItemId: id, Resolution: *resolution}}})
		if err != nil {
			return err
		}
		it := f.GetBoardItem()
		return r.print(it, func(w io.Writer) { fmt.Fprintf(w, "Closed %s %s\n", it.GetId(), it.GetTitle()) })
	case "dismiss":
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		id, err := one(pos, "board item")
		if err != nil {
			return err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_DismissBoardItem{DismissBoardItem: &avenv1.DismissBoardItemRequest{ItemId: id}}})
		if err != nil {
			return err
		}
		it := f.GetBoardItem()
		return r.print(it, func(w io.Writer) {
			switch {
			case !it.GetDismissed():
				fmt.Fprintf(w, "Already closed: %s %s\n", it.GetId(), it.GetTitle())
			case it.GetAnswerToAgentId() != "" && !it.GetAnswerSent():
				fmt.Fprintf(w, "Dismissed %s %s; %s is told to decide\n", it.GetId(), it.GetTitle(), it.GetAnswerToLabel())
			default:
				fmt.Fprintf(w, "Dismissed %s %s\n", it.GetId(), it.GetTitle())
			}
		})
	case "answer":
		text := fs.String("text", "", "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		id, err := one(pos, "board item")
		if err != nil {
			return err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_AnswerBoardItem{AnswerBoardItem: &avenv1.AnswerBoardItemRequest{ItemId: id, Text: *text}}})
		if err != nil {
			return err
		}
		it := f.GetBoardItem()
		return r.print(it, func(w io.Writer) {
			switch {
			case it.GetClosedAtUnixMs() > 0:
				fmt.Fprintf(w, "No running agent waits for it: closed %s with the answer\n", it.GetId())
			case it.GetAnswerSent():
				fmt.Fprintf(w, "Sent to %s, who closes %s\n", it.GetAnswerToLabel(), it.GetId())
			default:
				fmt.Fprintf(w, "Kept: goes to %s once it can take a message\n", it.GetAnswerToLabel())
			}
		})
	}
	return &usageError{fmt.Sprintf("unknown command board %q", sub)}
}

func (r *runner) boardList(ctx context.Context, fs *flag.FlagSet, args []string) error {
	mine := fs.Bool("mine", false, "")
	project := fs.String("project", "", "")
	noProject := fs.Bool("no-project", false, "")
	done := fs.Bool("done", false, "")
	pos, err := parse(fs, args)
	if err != nil {
		return err
	}
	if len(pos) > 0 {
		return &usageError{"board list takes no arguments"}
	}
	if *mine && r.env.AgentID == "" && r.env.SessionID == "" {
		return &usageError{"--mine is for agents: run it inside an Aven terminal"}
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if err != nil {
		return err
	}
	projects := f.GetProjectList().GetProjects()
	req := &avenv1.ListBoardRequest{}
	switch {
	case *project != "" && *noProject:
		return &usageError{"--project or --no-project, not both"}
	case *project != "":
		p, err := orchestration.MatchProject(projects, *project)
		if err != nil {
			return err
		}
		req.ProjectId = proto.String(p.GetId())
	case *noProject:
		req.ProjectId = proto.String("")
	}
	if f, err = r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBoard{ListBoard: req}}); err != nil {
		return err
	}
	list := f.GetBoardList()
	var items []*avenv1.BoardItem
	for _, it := range list.GetItems() {
		if (*done || it.GetClosedAtUnixMs() == 0) && (!*mine || r.fromMe(it)) {
			items = append(items, it)
		}
	}
	list.Items = items
	names := map[string]string{"": "no project"}
	for _, p := range projects {
		names[p.GetId()] = p.GetName()
	}
	return r.print(list, func(w io.Writer) {
		if len(items) == 0 {
			fmt.Fprintln(w, "Nothing on the board")
		}
		for _, it := range items {
			fmt.Fprintf(w, "%s\tP%d\t%s\t%s\t%s\n", it.GetId(), it.GetPriority(), kindWord(it.GetKind()), names[it.GetProjectId()], it.GetTitle())
			if it.GetBlocks() != "" {
				fmt.Fprintf(w, "\tblocks %s\n", it.GetBlocks())
			}
			if it.GetHandedToAgentId() != "" {
				fmt.Fprintf(w, "\thanded to %s\n", it.GetHandedToLabel())
			}
			if t := it.GetClosedAtUnixMs(); t > 0 && it.GetDismissed() {
				fmt.Fprintf(w, "\tdismissed %s\n", time.UnixMilli(t).Format("2006-01-02 15:04"))
			} else if t > 0 {
				fmt.Fprintf(w, "\tclosed %s: %s\n", time.UnixMilli(t).Format("2006-01-02 15:04"), indent(it.GetResolution()))
			} else if it.GetAnswer() != "" {
				fmt.Fprintf(w, "\tanswered, not closed: %s\n", indent(it.GetAnswer()))
			}
		}
	})
}

// indent keeps the later lines of a text under its first.
func indent(s string) string { return strings.ReplaceAll(s, "\n", "\n\t") }

// fromMe: the item, or one merged into it, came from the caller's chat, or
// was handed to it.
func (r *runner) fromMe(it *avenv1.BoardItem) bool {
	mine := func(src *avenv1.BoardSource) bool {
		if r.env.AgentID != "" {
			return src.GetAgentId() == r.env.AgentID
		}
		return src.GetAgentId() == "" && src.GetSessionId() == r.env.SessionID
	}
	return mine(it.GetSource()) || r.env.AgentID != "" && it.GetHandedToAgentId() == r.env.AgentID ||
		slices.ContainsFunc(it.GetMerged(), func(m *avenv1.BoardMerged) bool { return mine(m.GetSource()) })
}
