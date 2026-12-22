<img src="brand/aven-mark.svg" width="72" alt="Aven mark">

# Aven

An agent workspace: run Claude Code, Codex, Gemini and other coding agents
across git worktrees, on your machine or on remote SSH hosts and Coder
workspaces, with terminals, PR tracking, port forwarding, a file explorer,
and a knowledge base you distill from agent conversations into your own
Obsidian vault.

Status: pre-1.0. Milestones M0–M9 are implemented (the Expo mobile wrapper is
not started); macOS builds carry a self-signed signature. Releases ship the
macOS app only for now; the Windows and Linux desktop apps are switched off
(see Releasing below to turn them back on). See [docs/PLAN.md](docs/PLAN.md) for the
design, roadmap and what is not yet verified.

## Layout

| Path | What |
|---|---|
| `daemon/` | `avend`, the Go daemon that runs on the host and every remote machine |
| `proto/` | Wire protocol (protobuf), source of generated Go and TS code |
| `packages/protocol/` | TypeScript client for the daemon |
| `packages/ui/` | Shared React UI used by desktop, web and mobile |
| `apps/desktop/` | Electron shell |
| `apps/web/` | Web client (installable PWA) that `avend` serves to paired phones and browsers |
| `scripts/` | Build helpers: `build-daemon.mjs` (avend), `dist.mjs` (desktop packages) |

## Develop

Requirements: Go 1.26+, Node 24+, pnpm 12+.

```sh
pnpm install
pnpm dev          # builds avend, opens the desktop app (which starts avend)
pnpm test         # Go tests, TS unit tests, TS client against a real avend
pnpm gen          # regenerate code after editing proto/
pnpm --filter @aven/ui harness   # UI against an in-memory fake daemon with sample data (http://localhost:5199)
```

## Install and update

Install Aven once by hand from the
[GitHub Releases](https://github.com/tiennt235/aven/releases) page (macOS
zip or dmg; the Windows installer and Linux AppImage/deb are switched off
for now).
Later versions
update inside the app: it checks 30 s after launch and every 4 hours,
downloads in the background, and the sidebar shows "Update ready ·
Restart". Settings → Updates has the channel (Pre-releases or Stable),
automatic checks and Check now.

- macOS: the first self-signed version still needs **Open Anyway** once
  (System Settings → Privacy & Security, or right-click → Open), because
  the signature is not from Apple. Updates after that install without the
  prompt. Run Aven from Applications: from the disk image or Downloads
  (App Translocation) it cannot replace itself and says so.
- Linux (when released): the AppImage updates itself; the deb shows the
  new version and a button to the release page.
- After an update, the background service (avend) still runs the old
  version. Aven restarts it by itself when no terminal or agent runs;
  otherwise it asks first. Remote machines' avend is upgraded on the next
  connect while nothing runs there.

## Remote access from a phone

Settings → Remote access turns on a listener on one network interface of
the host, normally its Tailscale address (any VPN works; Aven never listens
on every interface). Pair a device by scanning the QR code, or open the
shown URL and type the 8-character code; then add the page to the home
screen. Only paired devices can connect, and each can be revoked.

## Package

```sh
pnpm --filter @aven/desktop dist           # this OS and arch, into apps/desktop/release/
node scripts/dist.mjs --arch x64,arm64     # macOS: both arches
node scripts/dist.mjs --target AppImage    # only some electron-builder targets
```

`dist` builds avend for every target, the web client and the desktop
bundle first. Local macOS builds get an ad-hoc signature; with `CSC_LINK`
(base64 .p12) and `CSC_KEY_PASSWORD` set they are signed with the
self-signed "Aven Self-Signed Code Signing" identity, which every release
must keep (macOS installs an update only if it meets the running app's
designated requirement). Pushing a `v*` tag runs
`.github/workflows/release.yml`, which packages macOS (dmg, zip; x64 and
arm64, signed from the `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD` secrets)
and the standalone Linux avend binaries, runs the update gate, and
attaches them and the update files (`latest*.yml`, `*.blockmap`)
to a draft GitHub Release. Windows (nsis) and Linux (AppImage, deb) are
switched off; turn them on for every release with
`gh variable set RELEASE_PLATFORMS --body macOS,Windows,Linux`, or for one
run with the `platforms` input; run it by hand to get the packages as workflow
artifacts without a release. `.github/workflows/update-gate.yml` builds
0.0.1 and 0.0.2 and proves on macOS that one updates to the other
(`gh workflow run update-gate.yml --ref <branch>`).

The daemon keeps state in `~/.aven` (override with `AVEN_HOME`) and listens
on `~/.aven/run/avend.sock`. It keeps running after the app closes, so
terminals and agents survive; stop it with `pkill avend`.

## License

[Apache-2.0](LICENSE)
