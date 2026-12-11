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
2. **Give the daemon the web client.** The phone loads the web client
   from the daemon it pairs with. The app's own daemon serves the copy in
   the app bundle; a remote daemon looks in `~/.aven/web`, which Aven does
   not fill in yet. Copy the app's (same version as the daemon):
   ```sh
   # from a Mac with Aven installed
   rsync -a /Applications/Aven.app/Contents/Resources/web/ <host>:.aven/web/
   # or from a checkout of this repository
   pnpm --filter @aven/web build && rsync -a apps/web/dist/ <host>:.aven/web/
   ```
   No restart is needed. Until it is there, `status`, `enable` and `pair`
   say the web client is missing.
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
