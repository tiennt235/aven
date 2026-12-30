# HTML files in the browser

An .html file opens rendered (DESIGN.md "HTML files"). The host daemon serves it over HTTP
(`open_file_preview` in `proto/aven/v1/files.proto`, `daemon/internal/files/preview.go`), so its relative
CSS, scripts, images and links load, and any browser can show it.

- **Which URL**: `/preview/<token>/<path under the served folder>`. The desktop app gets it on a loopback
  listener (`127.0.0.1`, a free port, opened on first use). A paired device gets it on the remote access
  listener it is connected to, over Tailscale.
- **Files on a remote machine**: the host daemon reads them through the machine's own daemon
  (`resolve_paths`, `stat_path`, `read_file` over the existing link). Nothing listens on the remote, and no
  port is forwarded.
- **When it ends**: a URL not used for 24 hours, and every URL when the daemon stops. The pane's Reload and
  a save in the editor ask for the URL again, so an open tab outlives a daemon restart.

## Security

- **Token**: 256 random bits per opened file and client. Without it every path answers 404. A device's
  token works only on the remote access listener and only while the device is paired; the local app's works
  only on loopback, under the listener's own address (another host name is refused, against DNS rebinding).
  `Referrer-Policy: no-referrer` keeps it from the sites a page links to.
- **Folder**: the worktree that holds the file, else the file's own folder. If that is the home folder or
  holds it, only the file itself. Paths are resolved on the file's machine with symlinks followed: `..`, or a
  link that leaves the folder, is 404. GET and HEAD only; a folder shows its `index.html` or 404, never a list.
- **Hidden files are not served** (`.git`, `.env`): a page runs scripts, and what it can read it can send
  anywhere. A page that lies in a hidden folder can load from that folder. Other files of the worktree
  are readable by the page, so opening an HTML file trusts it with the worktree's visible files.
- **Beside the web client**: on the remote access listener a page shares its origin with the web client,
  whose cookie opens `/rpc`. Pages there are served with `Content-Security-Policy: sandbox` without
  `allow-same-origin`: their origin is opaque, the browser sends `Origin: null`, and `/rpc` and `/api/pair`
  refuse it. Such a page has no `localStorage` or cookies. On loopback there is nothing else on the origin, so
  pages are not sandboxed.
