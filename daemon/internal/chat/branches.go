package chat

import (
	"bytes"
	"slices"
)

// Claude Code's transcript is a tree: each record names the one before it
// (parentUuid), and the conversation is the chain that ends at the newest
// record. A message taken back (Esc before the reply, /rewind) stays in the
// file; the next message is written beside it, with the same parent. The
// reader keeps the tree so it can drop the older branch then.
//
// Not every second child is a new branch: parallel tool calls and their
// results, and hook records beside a result, branch too and are all part of
// the conversation. Only a message (a prompt, a slash command) starts one.

// branchNode is one transcript record in the tree.
type branchNode struct {
	parent string
	// kids are the records written after this one. After a compaction a
	// record can follow two: see linkCompaction.
	kids []string
	// message: a conversation record (user, assistant, compaction), not an
	// attachment or a notice written between two of them.
	message bool
	// calls: an assistant record with a tool call; its children are results
	// and hook records.
	calls bool
	// tail is set on the summary of a compaction that kept the newest
	// messages: the last one it kept, which what follows continues from.
	tail string
}

var (
	markParent     = []byte(`"parentUuid"`)
	markRoot       = []byte(`"parentUuid":null`)
	markToolUse    = []byte(`"type":"tool_use"`)
	markToolResult = []byte(`"type":"tool_result"`)
)

func (r *Reader) node(uuid string) *branchNode {
	n := r.nodes[uuid]
	if n == nil {
		n = &branchNode{message: true}
		r.nodes[uuid] = n
	}
	return n
}

// attach makes uuid follow parent.
func (r *Reader) attach(uuid, parent string) {
	r.node(uuid).parent = parent
	p := r.node(parent)
	p.kids = append(p.kids, uuid)
}

// link puts a record in the tree and drops the branch it abandons, if any.
// The messages added until the next link belong to it. root: the record
// says it has no parent.
func (r *Reader) link(rec *claudeRecord, root bool) {
	r.cur = ""
	if rec.UUID == "" || rec.IsSidechain || r.linked[rec.UUID] {
		return
	}
	parent := rec.ParentUUID
	if parent == "" && !root {
		return // no place in the tree
	}
	r.cur = rec.UUID
	r.linked[rec.UUID] = true

	prompt := false
	n := r.node(rec.UUID)
	switch {
	case rec.Type == "assistant":
		n.calls = rec.Message != nil && bytes.Contains(rec.Message.Content, markToolUse)
	case rec.Type == "user":
		// A queued message joins the running turn; it starts no branch.
		prompt = !rec.queued && !rec.IsCompactSummary && rec.Message != nil && !bytes.Contains(rec.Message.Content, markToolResult)
	case rec.Subtype == "compact_boundary":
		r.linkCompaction(rec)
		return
	default:
		n.message = false
		prompt = rec.Subtype == "local_command"
	}
	if p := r.node(parent); p.tail != "" {
		// The first record after the summary follows the messages kept.
		// A later one there means they were taken back.
		parent, p.tail = p.tail, ""
		r.attach(rec.UUID, parent)
		return
	}
	r.attach(rec.UUID, parent)
	if prompt {
		r.abandon(rec.UUID)
	}
}

// linkCompaction puts a compact_boundary in the tree. It has no parent; it
// follows the record logicalParentUuid names. When the compaction kept the
// newest messages, those follow its summary (written after the boundary) as
// well as the messages before them: taking back an older message drops the
// lot, taking back a kept one leaves the summary.
func (r *Reader) linkCompaction(rec *claudeRecord) {
	r.attach(rec.UUID, rec.LogicalParentUUID)
	m := rec.CompactMetadata
	if m == nil || m.PreservedSegment == nil {
		return
	}
	s := m.PreservedSegment
	if s.Anchor == "" || s.Anchor == rec.UUID || !r.linked[s.Head] || !r.linked[s.Tail] {
		return // the oldest were kept: the summary follows them already
	}
	r.node(rec.UUID).parent = ""
	r.attach(s.Head, s.Anchor)
	r.node(s.Anchor).tail = s.Tail
}

// abandon drops the branches that prompt uuid leaves behind: the older
// children of its parent, and of the attachments and notices between it and
// the message before it.
func (r *Reader) abandon(uuid string) {
	var stack []string
	for at := uuid; ; {
		parent := r.nodes[at].parent
		p := r.node(parent)
		if p.calls {
			break
		}
		if len(p.kids) > 1 {
			for _, k := range p.kids {
				if k != at {
					stack = append(stack, k)
				}
			}
			p.kids = []string{at}
		}
		if p.message || parent == "" {
			break
		}
		at = parent
	}
	if len(stack) == 0 {
		return
	}
	keep := map[string]bool{}
	for at := uuid; at != "" && !keep[at]; at = r.node(at).parent {
		keep[at] = true
	}
	gone := map[string]bool{}
	for len(stack) > 0 {
		k := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if !gone[k] && !keep[k] {
			gone[k] = true
			stack = append(stack, r.node(k).kids...)
		}
	}
	r.drop(gone)
}

// drop removes the messages of the given records. The others move up, so
// clients get the messages again (gen changes).
func (r *Reader) drop(gone map[string]bool) {
	if !slices.ContainsFunc(r.owners, func(u string) bool { return gone[u] }) {
		return
	}
	to := make([]int, len(r.msgs)) // old index → new, -1 when removed
	n := 0
	imgs := map[int][]imgLoc{}
	for i, m := range r.msgs {
		if gone[r.owners[i]] {
			to[i] = -1
			continue
		}
		to[i] = n
		m.Index = uint32(n)
		r.msgs[n], r.revs[n], r.owners[n] = m, r.revs[i], r.owners[i]
		if l := r.imgs[i]; l != nil {
			imgs[n] = l
		}
		n++
	}
	clear(r.msgs[n:])
	r.msgs, r.revs, r.owners, r.imgs = r.msgs[:n], r.revs[:n], r.owners[:n], imgs
	for id, i := range r.tools {
		if to[i] < 0 {
			delete(r.tools, id)
		} else {
			r.tools[id] = to[i]
		}
	}
	if r.cmd >= 0 {
		if r.cmd = to[r.cmd]; r.cmd < 0 {
			r.cmdUUID = ""
		}
	}
	r.lastID = ""
	r.gen++
	r.rev++
}
