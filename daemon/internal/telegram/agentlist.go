package telegram

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// recentFinished is how long a finished agent stays in /agents.
const recentFinished = 6 * time.Hour

// agentListRank orders /agents: what waits on the user first, then what
// runs, then what is idle, then what finished lately.
func agentListRank(st avenv1.AgentStatus) int {
	switch st {
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return 0
	case avenv1.AgentStatus_AGENT_STATUS_STARTING, avenv1.AgentStatus_AGENT_STATUS_WORKING:
		return 1
	case avenv1.AgentStatus_AGENT_STATUS_IDLE:
		return 2
	}
	return 3
}

// agentStatusLine is an agent's second /agents line: its state and what it
// asks, did or failed with (Agent.status_detail, which the daemon fills).
func agentStatusLine(a *avenv1.Agent) string {
	word := map[avenv1.AgentStatus]string{
		avenv1.AgentStatus_AGENT_STATUS_STARTING:    "Starting",
		avenv1.AgentStatus_AGENT_STATUS_WORKING:     "Working",
		avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT: "Needs input",
		avenv1.AgentStatus_AGENT_STATUS_IDLE:        "Idle",
		avenv1.AgentStatus_AGENT_STATUS_DONE:        "Finished",
		avenv1.AgentStatus_AGENT_STATUS_ERROR:       "Failed",
	}[a.GetStatus()]
	if word == "" {
		word = stateWord(a.GetStatus())
	}
	d := oneLineText(scrub(a.GetStatusDetail()))
	if d == "" {
		return word
	}
	return word + ": " + clip(d, 160)
}

func oneLineText(s string) string { return strings.Join(strings.Fields(s), " ") }

// shortAge is "now", "5m", "3h" or "2d" since ms.
func shortAge(now time.Time, ms int64) string {
	d := now.Sub(time.UnixMilli(ms))
	switch {
	case d < time.Minute:
		return "now"
	case d < time.Hour:
		return strconv.Itoa(int(d/time.Minute)) + "m"
	case d < 48*time.Hour:
		return strconv.Itoa(int(d/time.Hour)) + "h"
	}
	return strconv.Itoa(int(d/(24*time.Hour))) + "d"
}

// formatAgentList is /agents: one entry per agent the user started (or
// whose parent is gone), needs input first, then running, idle, and those
// finished in the last recentFinished, except ones ended on purpose.
// Agents another agent started fold into their parent's entry as a count.
// Each entry is the agent's title, worktree and age (its short id last,
// for commands), then its status line. where names an agent's worktree.
func formatAgentList(agents []*avenv1.Agent, where func(*avenv1.Agent) string, now time.Time) []string {
	recent := now.Add(-recentFinished).UnixMilli()
	day := now.Add(-24 * time.Hour).UnixMilli()
	shown := func(a *avenv1.Agent) bool {
		if live(a) {
			return true
		}
		return !a.GetEndedOnPurpose() && a.GetUpdatedAtUnixMs() >= recent
	}
	byID := map[string]*avenv1.Agent{}
	for _, a := range agents {
		byID[a.GetId()] = a
	}
	// The entry an agent folds into: its highest shown ancestor, or itself.
	top := func(a *avenv1.Agent) *avenv1.Agent {
		t := a
		seen := map[string]bool{a.GetId(): true}
		for p := byID[a.GetParentAgentId()]; p != nil && !seen[p.GetId()]; p = byID[p.GetParentAgentId()] {
			seen[p.GetId()] = true
			if shown(p) {
				t = p
			}
		}
		return t
	}
	children := map[string]int{}
	var tops []*avenv1.Agent
	running, finishedToday := 0, 0
	for _, a := range agents {
		if live(a) {
			running++
		} else if !a.GetEndedOnPurpose() && a.GetUpdatedAtUnixMs() >= day && a.GetParentAgentId() == "" {
			finishedToday++
		}
		if !shown(a) {
			continue
		}
		if t := top(a); t != a {
			children[t.GetId()]++
			continue
		}
		tops = append(tops, a)
	}
	sort.SliceStable(tops, func(i, j int) bool {
		ri, rj := agentListRank(tops[i].GetStatus()), agentListRank(tops[j].GetStatus())
		if ri != rj {
			return ri < rj
		}
		return tops[i].GetUpdatedAtUnixMs() > tops[j].GetUpdatedAtUnixMs()
	})
	var lines []string
	if running == 0 {
		head := "Nothing running."
		if finishedToday > 0 {
			head += fmt.Sprintf(" %d finished today.", finishedToday)
		}
		lines = append(lines, head)
	}
	for _, a := range tops {
		title := strings.TrimSpace(a.GetTitle())
		if title == "" {
			title = agentName(a)
		}
		head := "<b>" + esc(clip(oneLineText(scrub(title)), 80)) + "</b> · " + esc(where(a)) + " · " + shortAge(now, a.GetUpdatedAtUnixMs()) +
			" <code>" + shortID(a.GetId()) + "</code>"
		body := esc(agentStatusLine(a))
		if n := children[a.GetId()]; n > 0 {
			body += fmt.Sprintf(" · <i>+%d session%s it opened</i>", n, plural(n))
		}
		// A blank line between entries.
		lines = append(lines, head+"\n"+body+"\n")
	}
	return lines
}
