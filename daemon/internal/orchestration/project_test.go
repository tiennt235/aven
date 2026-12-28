package orchestration

import (
	"context"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func addProject(r *avenv1.AddProjectRequest) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_AddProject{AddProject: r}}
}

func TestAddProjectCommand(t *testing.T) {
	f := newFixture(t, Options{})
	req := &avenv1.AddProjectRequest{Path: "/r/kbp", Name: "kbp"}
	if p := f.mustCmd(t, coord, addProject(req)).GetProject(); p.GetPath() != "/r/kbp" || p.GetName() != "kbp" {
		t.Fatalf("project = %v", p)
	}
	// A worker in the new project, named by its path.
	f.mustCmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s", ProjectId: "/r/kbp"}))
	if got := f.proj.created[0].GetProjectId(); got != "prj_new" {
		t.Fatalf("worker's project = %q", got)
	}
	if _, err := f.cmd(t, coord, addProject(&avenv1.AddProjectRequest{Path: "/r/new", InitGit: true})); codeOf(err) != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("init_git: %v", err)
	}
	if _, err := f.cmd(t, user, addProject(req)); codeOf(err) != avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Fatalf("as the user: %v", err)
	}
	if _, err := f.s.SetSettings(context.Background(), &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.cmd(t, coord, addProject(req)); err == nil || !strings.Contains(err.Error(), "Let agents start worktrees and agents") {
		t.Fatalf("switch off: %v", err)
	}
	if n := len(f.proj.projects); n != 2 {
		t.Fatalf("%d projects after refusals", n)
	}
}

func TestMatchProject(t *testing.T) {
	list := []*avenv1.Project{
		{Id: "prj_1", Name: "aven", Path: "/r/aven"},
		{Id: "prj_2", Name: "sub", Path: "/r/aven/sub"},
		{Id: "prj_3", Name: "twin", Path: "/a/twin"},
		{Id: "prj_4", Name: "twin", Path: "/b/twin"},
	}
	for sel, want := range map[string]string{
		"prj_1": "prj_1", "Aven": "prj_1", "/r/aven/": "prj_1", "/r/aven/docs": "prj_1", "/r/aven/sub/x": "prj_2", "/b/twin": "prj_4",
		"twin": "", "nope": "", "/r/avenue": "",
	} {
		p, err := MatchProject(list, sel)
		if p.GetId() != want || (err == nil) != (want != "") {
			t.Errorf("%q = %v %v, want %q", sel, p, err, want)
		}
	}
}
