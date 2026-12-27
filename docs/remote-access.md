# Remote access from a shell: `aven access`

Status: 2026-12-11. A phone or browser reaches a machine's daemon over
Tailscale (Settings › Remote access, DESIGN.md "Remote access"). The
desktop app turns it on for the daemon beside it. A remote machine (a Linux
box or Coder workspace that Aven reaches over SSH) runs its own detached
avend, which keeps running when the Mac is off, so the phone can use that
machine directly. `aven access` turns remote access on and pairs devices
there, from an SSH shell on the machine.

## Commands

| Command | Result |
|---|---|
| `aven access status` | on or off, address and port, URL, the listener's error if any, whether the web client is missing, the Tailscale addresses found, paired devices |
| `aven access enable [--address A] [--port P] [--allow-non-tailscale]` | turns it on. Default address: the machine's Tailscale IPv4 address (IPv6 if it has none); port 7420. Without a Tailscale address it refuses and says how to install Tailscale. A non-Tailscale `--address` needs `--allow-non-tailscale` and prints a warning: the listener speaks plain HTTP |
| `aven access disable` | turns it off; devices stay paired |
| `aven access pair [--name N]` | makes a one-time offer and prints its link, the code (`ABCD-EFGH`, as in the app), a QR code and the time left, then waits. Prints `Paired <device> (<id>)` when a device pairs; exit status 2 when the offer expires (5 minutes); Ctrl+C withdraws the offer (exit status 130) |
| `aven access devices` | paired devices: id, name, last seen, last address |
| `aven access revoke <device> [--yes]` | `<device>` is an id or a name. Asks first unless `--yes`; the device is disconnected at once |

`--json` works on all of them. `pair --json` prints the offer on stderr and
`{"pairing": …, "device": …}` on stdout once a device paired; `status
--json` prints `{"remoteAccess": …, "devices": […]}`.

The client is the same `avend cli` as the other `aven` groups (`avend
access …` works too). It talks to the daemon at `AVEN_SOCKET`, else the
default socket (`~/.aven/run/avend.sock`), and never starts a daemon: when
none runs, it says to connect to the machine from the Aven app once.

### Safeguards

- The calls are the ones Settings › Remote access uses, and the daemon
  accepts them on its local socket only. A paired device can never turn
  remote access on, pair another device or revoke one.
- A device paired with the host reaches remote machines through the host,
  and stays a paired device there: the host marks every frame it forwards
  for a device with that device (`ClientFrame.forwarded_for`), and the
  remote serves a marked frame as that device's call. The mark is honoured
  on the local socket only (where the host's link arrives) and can only
  lower a call's rights; on a device's own connection it is ignored, and
  the host overwrites it from the connection. A remote older than the
  mark would see the host instead, so the host also refuses the
  local-only calls it knows for devices before forwarding them.
- `enable`, `pair` and `revoke` refuse when stdin is not a terminal: an
  agent's tool call has none, so an agent in an Aven terminal cannot run
  them unnoticed. The message says to run the command yourself.
- The daemon logs each change (`remote access settings`, `pairing offer
  created`, `device revoked`) with who asked: `via=cli` with the
  terminal's `AVEN_SESSION_ID` and `AVEN_AGENT_ID`, whether stdin was a
  terminal, and the pid; `via=app` for Settings. On a remote the log is
  `~/.aven/logs/avend.log`.

## End to end: a phone on a remote machine

1. **Start avend on the machine.** Add the machine in Aven and connect
   once: `avend proxy` starts `avend serve --remote` detached, and it
   keeps running after the SSH session ends. Check with
   `~/.aven/shims/aven access status` over SSH. In an Aven terminal on
   that machine `aven` is on `PATH`; in a plain SSH shell use the shim
   (`alias aven=~/.aven/shims/aven`), which runs the daemon's own build.
2. **The web client comes along.** The phone loads the web client from
   the daemon it pairs with. When the host uploads avend to the machine it
   also uploads the web client it serves itself (the app's
   `resources/web`), as one gzip tar over the same SSH connection, to
   `~/.aven/web/<version>/`; the remote daemon serves that directory. See
   "Web client on a remote" below; nothing to do here.
3. **Install Tailscale on the machine** and join the tailnet your phone
   is on:
   ```sh
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
   On a VM or bare metal this makes a `tailscale0` interface. In a
   container without `/dev/net/tun` see the next section.
4. **Turn remote access on:** `aven access enable`. It prints the URL,
   e.g. `http://100.101.102.103:7420/`.
5. **Pair the phone:** `aven access pair --name "My phone"`. With
   Tailscale on, scan the QR code with the phone's camera (or open the
   link, or open `…/pair` and type the code). The command prints `Paired
   My phone (dev_…)`.
6. **Open the URL on the phone.** Add it to the home screen to use it as
   an app. It works while the Mac is off; it needs the remote machine and
   Tailscale on the phone.

## Ask Aven on a remote

The remote daemon runs its own assistant (docs/specs/assistant.md §8),
so Ask Aven on a phone paired with it works while the Mac is off. It
runs that machine's `claude` with that machine's login: install Claude
Code there and log in once over SSH (`ssh <machine>`, then `claude`).
Until then the panel says Claude Code is not installed, or not logged in,
on that machine. Its tools see that machine only (projects, worktrees,
agents, pull requests, ports; notes if a vault is connected there), and
its conversations and settings (Settings › Assistant) are kept on that
machine, apart from the host's. A paired phone's Run keeps its limits.

## Slow links

A phone may reach the daemon at 50 kbit/s, so what it downloads is gzipped:

- The web build writes a `.gz` next to each asset, and the daemon sends it to
  browsers that accept gzip (`daemon/internal/access/static.go`); a file
  without one is compressed on first request and kept in memory. Not Brotli:
  browsers accept it over HTTPS only, and the listener speaks HTTP.
- The browser offers the WebSocket subprotocol `aven.v1.gzip`, and the daemon
  then gzips messages of 1 KB and more (`daemon/internal/rpc/gzip.go`). A
  client or daemon without it uses plain `aven.v1`. Not permessage-deflate:
  iOS Safari closes such connections (WebKit bug 228296).
- The terminal and the Knowledge page are chunks of their own, fetched after
  the first listings.

## Web client on a remote

- The host packs its web directory into a gzip tar (sorted, no times or
  owners, without the `.gz` copies, so the same files give the same bytes) once, when its daemon
  starts, and again only when the files change. On connect, the same
  round trip that checks the remote's platform and avend reads
  `~/.aven/web/<version>/.aven-web-sha256` on the remote; a match with the
  tar's sha256 skips the upload.
- Otherwise, a few seconds after the machine is connected (so the first
  listings are not queued behind it), it streams the tar over the SSH
  channel. The remote daemon looks for the web client on each request, so
  it serves it from then on. The remote checks the
  sha256 before unpacking (a mismatch is refused and changes nothing),
  unpacks into a temp directory in `~/.aven/web` and renames it to
  `<version>`, so a half-done upload never replaces a good one.
- Then it removes older versions: directories in `~/.aven/web` that have
  the marker file, except this host's version and the version the
  remote's daemon runs (an older daemon kept for its running terminals
  still serves its own).
- A failed upload does not stop the connection; the host daemon logs it
  ("remote web client not updated").
- A host without a web client (a dev build where `apps/web` was not
  built) uploads none.

The remote daemon serves `~/.aven/web/<its version>/`, else files put in
`~/.aven/web` itself, and looks on every request, so neither needs a
restart. Troubleshooting: when `aven access status` says the web client is
missing, neither has an `index.html`. Connect from the app again, check
the host daemon's log for "remote web client not updated", or copy a web
client of the same version by hand into `~/.aven/web`, which uploads and
pruning never touch:
```sh
rsync -a /Applications/Aven.app/Contents/Resources/web/ <host>:.aven/web/
```

## Containers: Tailscale userspace networking (Coder workspaces)

A container without `/dev/net/tun` and `NET_ADMIN` cannot make a
`tailscale0` interface; tailscaled runs in userspace-networking mode
instead:

```sh
sudo tailscaled --tun=userspace-networking --state=/var/lib/tailscale/tailscaled.state &
sudo tailscale up --hostname my-workspace
```

Then the machine has a Tailscale address (`tailscale ip -4`) that no
interface holds, and tailscaled hands each incoming connection for it to
the same port on loopback (`127.0.0.1`). Aven handles this case:

- The daemon lists such an address as `tailscaled (userspace networking)`,
  marked as Tailscale's. `aven access enable` picks it like any other and
  says that it listens on loopback.
- The listener binds `127.0.0.1:<port>` (`[::1]` for an IPv6 address) and
  serves as `http://<tailscale address>:<port>/`, the URL the phone opens,
  so the origin checks hold.
- Aven learns the address from `tailscale ip`. Run tailscaled with its
  default socket (`/var/run/tailscale/tailscaled.sock`, as above); with a
  custom `--socket`, `tailscale ip` without that flag fails, Aven finds no
  Tailscale address and `enable` refuses. If tailscaled stops, the
  listener closes and comes back within about 30 seconds of tailscaled
  answering again.
- Every device shows `127.0.0.1` as its address, and the pairing rate
  limit (5 tries a minute) is shared by all devices.
- On loopback, other users and processes of the container can reach the
  listener as well. They can load the web client; the RPC needs a paired
  device's token and pairing needs a live offer, as over Tailscale.
- Check from another device on the tailnet: `curl -I
  http://<tailscale address>:7420/` should answer.

A container that has `/dev/net/tun` and `NET_ADMIN` (Docker:
`--device /dev/net/tun --cap-add NET_ADMIN`) can run tailscaled normally
and gets a `tailscale0` interface; nothing above applies then.

## Cloudflare WARP next to Tailscale

WARP gives its interface an address in 100.96.0.0/12, inside the
100.64.0.0/10 range Tailscale assigns from. Aven marks an address as
Tailscale's by what `tailscale ip` reports, not by its range, so a WARP
address never counts as Tailscale (DESIGN.md "Remote access"). When both
run on the phone or the machine and the machine's Tailscale address falls
in 100.96.0.0/12, WARP can route traffic for it into its own tunnel and the
phone cannot connect. Fix: in the Tailscale admin console, open Machines,
choose the machine, then "Edit machine IPv4" and give it an address
outside 100.96.0.0/12 (for example 100.64.x.y). Then run `aven access
enable` again with the new address (it picks it by default).
