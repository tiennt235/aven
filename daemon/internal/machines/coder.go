package machines

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/coder"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// coderClient returns an API client for deployment (empty: the CLI's
// current one).
func coderClient(deployment string) (*coder.Client, error) {
	creds, err := coder.LoadCredentials()
	if err != nil {
		return nil, permanentError{err}
	}
	if !creds.SameDeployment(deployment) {
		return nil, permanentError{fmt.Errorf("the coder CLI is logged in to %s, not %s; run `coder login %s`", creds.URL, deployment, deployment)}
	}
	return coder.NewClient(creds), nil
}

// apiPermanent marks API errors that a retry will not fix.
func apiPermanent(err error) error {
	var ae *coder.APIError
	if errors.As(err, &ae) && (ae.Status == http.StatusUnauthorized || ae.Status == http.StatusForbidden || ae.Status == http.StatusNotFound) {
		return permanentError{err}
	}
	return err
}

// dialCoder starts the workspace if needed and connects to its agent
// through `coder ssh --stdio`.
func (s *Service) dialCoder(ctx context.Context, t *avenv1.CoderTarget, progress func(string)) (*ssh.Client, error) {
	progress("connecting")
	if _, err := exec.LookPath("coder"); err != nil {
		return nil, permanentError{coder.ErrNoCLI}
	}
	c, err := coderClient(t.GetDeploymentUrl())
	if err != nil {
		return nil, err
	}
	ws, err := s.runningWorkspace(ctx, c, t.GetWorkspace(), progress)
	if err != nil {
		return nil, err
	}
	progress("connecting")
	return coder.DialSSH(ctx, s.dialer(), coder.SSHTarget(ws.OwnerName, ws.Name, t.GetAgent()))
}

// runningWorkspace waits for the workspace to run, starting it if it is
// stopped (or stopping, or failed).
func (s *Service) runningWorkspace(ctx context.Context, c *coder.Client, ref string, progress func(string)) (*coder.Workspace, error) {
	ctx, cancel := context.WithTimeout(ctx, s.coderStartTimeout)
	defer cancel()
	started := false
	for {
		ws, err := c.Workspace(ctx, ref)
		if err != nil {
			if ctx.Err() != nil {
				return nil, fmt.Errorf("workspace %s did not start within %s", ref, s.coderStartTimeout)
			}
			return nil, apiPermanent(err)
		}
		switch ws.Status() {
		case avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_RUNNING:
			return ws, nil
		case avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPED:
			if started && ws.LatestBuild.Transition == "start" {
				return nil, fmt.Errorf("workspace %s stopped while starting", ref)
			}
			fallthrough
		case avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_FAILED:
			if started {
				return nil, fmt.Errorf("workspace %s failed to start; see its build logs in Coder", ref)
			}
			progress("starting workspace")
			if err := c.Build(ctx, ws.ID, "start"); err != nil {
				return nil, apiPermanent(err)
			}
			started = true
		case avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STARTING:
			progress("starting workspace")
		case avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPING:
			progress("waiting for the workspace to stop before starting it")
		default:
			if !started && ws.LatestBuild.Status == "canceled" {
				progress("starting workspace")
				if err := c.Build(ctx, ws.ID, "start"); err != nil {
					return nil, apiPermanent(err)
				}
				started = true
				break
			}
			progress(fmt.Sprintf("waiting for the workspace (%s)", ws.LatestBuild.Status))
		}
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("workspace %s did not start within %s", ref, s.coderStartTimeout)
		case <-time.After(s.coderPoll):
		}
	}
}

func (s *Service) registerCoder(srv *rpc.Server) {
	srv.Unary("get_coder_status", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_CoderStatus{CoderStatus: s.CoderStatus(ctx)}}, nil
	})
	srv.Unary("list_coder_workspaces", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.CoderWorkspaces(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_CoderWorkspaceList{CoderWorkspaceList: &avenv1.CoderWorkspaceList{Workspaces: list}}}, nil
	})
	srv.Unary("start_coder_workspace", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return s.coderTransition(ctx, f.GetStartCoderWorkspace().GetWorkspace(), "start")
	})
	srv.Unary("stop_coder_workspace", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return s.coderTransition(ctx, f.GetStopCoderWorkspace().GetWorkspace(), "stop")
	})
}

// CoderStatus reports whether the coder CLI login works. Problems are
// reported in the status, not as errors.
func (s *Service) CoderStatus(ctx context.Context) *avenv1.CoderStatus {
	c, err := coderClient("")
	if err != nil {
		return &avenv1.CoderStatus{Error: err.Error()}
	}
	st := &avenv1.CoderStatus{DeploymentUrl: c.URL()}
	me, err := c.Me(ctx)
	if err != nil {
		st.Error = err.Error()
		return st
	}
	st.Authenticated, st.Username = true, me.Username
	return st
}

// CoderWorkspaces lists the user's workspaces, each with the id of the
// Aven machine that targets it, if any.
func (s *Service) CoderWorkspaces(ctx context.Context) ([]*avenv1.CoderWorkspace, error) {
	c, err := coderClient("")
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	me, err := c.Me(ctx)
	if err != nil {
		return nil, apiRPCError(err)
	}
	list, err := c.Workspaces(ctx)
	if err != nil {
		return nil, apiRPCError(err)
	}
	recs, err := s.records(ctx)
	if err != nil {
		return nil, err
	}
	byRef := map[string]string{} // "owner/name" -> machine id
	for _, r := range recs {
		if r.coder == nil || !c.SameDeployment(r.coder.GetDeploymentUrl()) {
			continue
		}
		owner, name := coder.SplitRef(r.coder.GetWorkspace())
		if owner == "me" {
			owner = me.Username
		}
		key := strings.ToLower(owner + "/" + name)
		if _, dup := byRef[key]; !dup {
			byRef[key] = r.id
		}
	}
	out := make([]*avenv1.CoderWorkspace, 0, len(list))
	for _, w := range list {
		p := w.Proto()
		p.MachineId = byRef[strings.ToLower(w.OwnerName+"/"+w.Name)]
		out = append(out, p)
	}
	return out, nil
}

func (s *Service) coderTransition(ctx context.Context, ref, transition string) (*avenv1.ServerFrame, error) {
	if strings.TrimSpace(ref) == "" {
		return nil, rpc.InvalidArgument("workspace is required")
	}
	c, err := coderClient("")
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	ws, err := c.Workspace(ctx, ref)
	if err != nil {
		return nil, apiRPCError(err)
	}
	if err := c.Build(ctx, ws.ID, transition); err != nil {
		return nil, apiRPCError(err)
	}
	if ws, err = c.Workspace(ctx, ref); err != nil {
		return nil, apiRPCError(err)
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_CoderWorkspace{CoderWorkspace: ws.Proto()}}, nil
}

func apiRPCError(err error) error {
	var ae *coder.APIError
	if errors.As(err, &ae) {
		switch ae.Status {
		case http.StatusNotFound:
			return rpc.NotFound("%v", err)
		case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusConflict:
			return rpc.InvalidArgument("%v", err)
		}
	}
	return err
}
