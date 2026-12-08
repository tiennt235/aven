//go:build !windows

package machines

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const fakeToken = "tok-123"

// fakeCoder is a Coder deployment with one workspace, alice/dev, whose
// builds finish after two status polls.
type fakeCoder struct {
	mu         sync.Mutex
	status     string // latest build status
	transition string
	polls      int
	builds     []string
}

func (fc *fakeCoder) buildList() []string {
	fc.mu.Lock()
	defer fc.mu.Unlock()
	return slices.Clone(fc.builds)
}

func (fc *fakeCoder) workspaceJSON() map[string]any {
	return map[string]any{
		"id": "ws-1", "owner_name": "alice", "name": "dev", "template_name": "go",
		"latest_build": map[string]any{
			"status": fc.status, "transition": fc.transition,
			"resources": []any{map[string]any{"agents": []any{map[string]any{"name": "main"}}}},
		},
	}
}

func (fc *fakeCoder) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(v)
	}
	mux.HandleFunc("GET /api/v2/users/me", func(w http.ResponseWriter, r *http.Request) {
		reply(w, 200, map[string]any{"id": "u1", "username": "alice"})
	})
	mux.HandleFunc("GET /api/v2/workspaces", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("q") != "owner:me" {
			t.Errorf("workspaces query = %q", r.URL.RawQuery)
		}
		fc.mu.Lock()
		defer fc.mu.Unlock()
		reply(w, 200, map[string]any{"workspaces": []any{fc.workspaceJSON()}, "count": 1})
	})
	mux.HandleFunc("GET /api/v2/users/{user}/workspace/{name}", func(w http.ResponseWriter, r *http.Request) {
		if u := r.PathValue("user"); (u != "me" && u != "alice") || r.PathValue("name") != "dev" {
			reply(w, 404, map[string]any{"message": "Resource not found or you do not have access to this resource"})
			return
		}
		fc.mu.Lock()
		defer fc.mu.Unlock()
		if fc.status == "starting" || fc.status == "stopping" {
			if fc.polls++; fc.polls >= 2 {
				fc.status = map[string]string{"starting": "running", "stopping": "stopped"}[fc.status]
			}
		}
		reply(w, 200, fc.workspaceJSON())
	})
	mux.HandleFunc("POST /api/v2/workspaces/{id}/builds", func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Transition string }
		json.NewDecoder(r.Body).Decode(&req)
		fc.mu.Lock()
		defer fc.mu.Unlock()
		fc.builds = append(fc.builds, req.Transition)
		fc.transition, fc.polls = req.Transition, 0
		fc.status = map[string]string{"start": "starting", "stop": "stopping"}[req.Transition]
		reply(w, 201, map[string]any{"id": "b1", "status": "pending", "transition": req.Transition})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Coder-Session-Token") != fakeToken {
			reply(w, 401, map[string]any{"message": "You must be logged in"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// fakeCoderCLI puts a `coder` first on PATH whose `ssh --stdio` serves
// SSH on stdin/stdout with sshd in inetd mode. Its arguments are logged
// to the returned file.
func fakeCoderCLI(t *testing.T, root, sshdConfig string) string {
	t.Helper()
	bin := filepath.Join(root, "fakebin")
	os.MkdirAll(bin, 0o700)
	argLog := filepath.Join(root, "coder-args.log")
	sshdLog := filepath.Join(root, "coder-sshd.log")
	// sshd's own log goes to a file shown on failure: a connection that
	// drops after the handshake leaves no other trace.
	script := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
if [ "$1" != ssh ] || [ "$2" != --stdio ]; then echo "fake coder: unexpected arguments: $*" >&2; exit 2; fi
echo "--- coder ssh $$ started" >> %q
%s -i -e -o LogLevel=VERBOSE -f %q 2>> %q
echo "--- coder ssh $$ exited: $?" >> %q
`, argLog, sshdLog, sshdPath, sshdConfig, sshdLog, sshdLog)
	t.Cleanup(func() {
		if t.Failed() {
			b, _ := os.ReadFile(sshdLog)
			t.Logf("fake coder ssh log:\n%s", b)
		}
	})
	writeFile(t, filepath.Join(bin, "coder"), []byte(script), 0o755)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return argLog
}

func TestCoderEndToEnd(t *testing.T) {
	if testing.Short() {
		t.Skip("end-to-end Coder test skipped in -short mode")
	}
	root, err := os.MkdirTemp("", "avc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := newSSHDFixture(t, root)
	binDir := filepath.Join(root, "bin")
	const version = "e2e-coder"
	buildAvend(t, binDir, version)

	fc := &fakeCoder{status: "stopped", transition: "stop"}
	api := httptest.NewServer(fc.handler(t))
	defer api.Close()
	t.Setenv("CODER_URL", api.URL)
	t.Setenv("CODER_SESSION_TOKEN", fakeToken)
	t.Setenv("CODER_CONFIG_DIR", filepath.Join(root, "no-coder-config"))
	t.Setenv("SSH_AUTH_SOCK", "")
	argLog := fakeCoderCLI(t, root, fx.config)

	svc, bus := newService(t, Options{BinaryDir: binDir, Version: version, SSHDir: fx.sshDir})
	svc.coderPoll = 20 * time.Millisecond
	host := rpc.NewTestServer(t)
	svc.Register(host)
	host.SetRouter(svc)
	c := dial(t, serve(t, host))

	st := c.call(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_GetCoderStatus{GetCoderStatus: &avenv1.GetCoderStatusRequest{}}}).GetCoderStatus()
	if !st.GetAuthenticated() || st.GetUsername() != "alice" || st.GetDeploymentUrl() != api.URL {
		t.Fatalf("coder status = %v", st)
	}

	evctx, stopEvents := context.WithCancel(context.Background())
	defer stopEvents()
	events := bus.Subscribe(evctx)

	// Connecting a stopped workspace starts it, then runs the same
	// bootstrap as an SSH machine over `coder ssh --stdio`.
	m := c.call(&avenv1.ClientFrame{Id: 2, Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Target: &avenv1.AddMachineRequest_Coder{Coder: &avenv1.CoderTarget{Workspace: "dev", Agent: "main"}}, Connect: true,
	}}}).GetMachine()
	if m.GetId() == "" {
		t.Fatalf("add coder machine: %v", m)
	}
	m = c.connected(m.Id)
	if m.GetDaemonVersion() != version || m.GetName() != "dev" {
		t.Fatalf("connect coder machine: %v", m)
	}
	var details []string
	for len(events) > 0 {
		if mu := (<-events).GetMachineUpserted(); mu != nil {
			details = append(details, mu.GetStateDetail())
		}
	}
	if !slices.Contains(details, "starting workspace") || !slices.Contains(details, "uploading avend") {
		t.Fatalf("progress details = %q", details)
	}
	if b := fc.buildList(); !slices.Equal(b, []string{"start"}) {
		t.Fatalf("builds = %v", b)
	}
	// One line per `coder ssh` run; a retried attempt adds a line.
	args, _ := os.ReadFile(argLog)
	for _, line := range strings.Split(strings.TrimSpace(string(args)), "\n") {
		if line != "ssh --stdio alice/dev.main" {
			t.Fatalf("coder CLI arguments = %q", args)
		}
	}

	info := c.call(getInfo(3, m.Id)).GetGetInfo()
	if info.GetHomeDir() != fx.remoteHome {
		t.Fatalf("remote get_info = %v", info)
	}
	pid := int(info.GetPid())
	t.Cleanup(func() { syscall.Kill(pid, syscall.SIGKILL) })

	list := c.call(&avenv1.ClientFrame{Id: 4, Call: &avenv1.ClientFrame_ListCoderWorkspaces{ListCoderWorkspaces: &avenv1.ListCoderWorkspacesRequest{}}}).GetCoderWorkspaceList().GetWorkspaces()
	if len(list) != 1 || list[0].GetMachineId() != m.Id || list[0].GetStatus() != avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_RUNNING ||
		list[0].GetOwner() != "alice" || !slices.Equal(list[0].GetAgents(), []string{"main"}) || list[0].GetTemplate() != "go" {
		t.Fatalf("list_coder_workspaces = %v", list)
	}

	f := c.call(&avenv1.ClientFrame{Id: 5, Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: m.Id, StopRemoteDaemon: true}}})
	if f.GetMachine().GetState() != avenv1.MachineState_MACHINE_STATE_DISCONNECTED {
		t.Fatalf("disconnect: %v", f)
	}
	waitFor(t, "remote daemon to stop", func() bool { return syscall.Kill(pid, 0) != nil })

	ws := c.call(&avenv1.ClientFrame{Id: 6, Call: &avenv1.ClientFrame_StopCoderWorkspace{StopCoderWorkspace: &avenv1.StopCoderWorkspaceRequest{Workspace: "alice/dev"}}}).GetCoderWorkspace()
	if ws.GetStatus() != avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPING || !slices.Equal(fc.buildList(), []string{"start", "stop"}) {
		t.Fatalf("stop_coder_workspace = %v (builds %v)", ws, fc.buildList())
	}
	if f := c.call(&avenv1.ClientFrame{Id: 7, Call: &avenv1.ClientFrame_StartCoderWorkspace{StartCoderWorkspace: &avenv1.StartCoderWorkspaceRequest{Workspace: "nope"}}}); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("start unknown workspace = %v", f)
	}

	// A bad token shows in the status, not as a call error.
	t.Setenv("CODER_SESSION_TOKEN", "wrong")
	st = c.call(&avenv1.ClientFrame{Id: 8, Call: &avenv1.ClientFrame_GetCoderStatus{GetCoderStatus: &avenv1.GetCoderStatusRequest{}}}).GetCoderStatus()
	if st.GetAuthenticated() || !strings.Contains(st.GetError(), "logged in") || strings.Contains(st.GetError(), "wrong") {
		t.Fatalf("status with a bad token = %v", st)
	}
}
