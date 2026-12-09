# Spike: tailcat as an optional phone/web ↔ host link

Branch `spike/tailcat` (base origin/master 17e3b78). tailcat v0.8.0, Go 1.27.4.
Measured on one Linux arm64 host in Singapore. Status: on hold (Tailscale/VPN stays the remote path).

## 1. Toolchain (go 1.26.0 → 1.27.4)
- `go mod edit -go=1.27.4`: GOTOOLCHAIN=auto fetched go1.27.4 in 13 s. `go vet ./...` clean for
  linux/darwin/windows amd64 + darwin/linux arm64; all 5 release targets cross-compile (CGO_ENABLED=0).
- `go test ./...` passes. One flake seen once: `sessions.TestForgetRemoves` (event order
  running/removed/exited) failed 1 of 20 runs on 1.27, 0 of 100 on a rerun, 0 of 100 on 1.26.
  It is a timing race in the test, not a 1.27 break; worth fixing separately.
- CI: setup-go v6 `go-version-file: daemon/go.mod` installs the `go` line's exact version (1.27.4);
  no workflow change needed. Not verified in CI (spike is not pushed).
- Side effects: Go 1.27 alone grows avend ~4%. `internal/machines` tests took 111 s vs 29 s
  (they build avend for remotes; bigger link).

## 2. Size and dependencies (stripped: `-trimpath -ldflags "-s -w"`, as build-daemon.mjs)
| target | 1.26 today | 1.27 only | + tailcat | + tailcat, tailcat's build-tags.txt |
|---|---|---|---|---|
| linux/amd64 | 15.9 MB | 16.5 | 29.4 (+13.5) | 25.5 (+9.7) |
| linux/arm64 | 14.9 | 15.5 | 27.5 | 24.0 |
| darwin/amd64 | 16.0 | 16.6 | 29.1 | 25.4 |
| darwin/arm64 | 15.2 | 15.7 | 27.4 | 23.9 |
| windows/amd64 | 16.2 | 16.8 | 29.4 | 25.6 |
- `ts_omit_ssh` on top saves only 0.17 MB. The tags (`ts_omit_*`, 70 of them) must be copied into
  build-daemon.mjs and kept in step with upstream.
- Modules linked into avend 16 → 53; Go packages 283 → 622; `go mod graph` 205 → 1417 edges;
  `go list -m all` 140 → 694 (includes test-only tailscale.com/tstest). Pins a pre-release
  `tailscale.com v1.105.0-pre…`, gvisor, wireguard-go fork; bumps x/exp, x/sync.
- Remotes do not need it: build remote daemons without tailcat (build tag) → zero size cost there.

## 3. Integration (code on the branch)
- `daemon/internal/access/tailcat.go`: opt-in second listener serving the same handler
  (pairing, `/rpc` WebSocket, static web) via `tailcat.Server.Listen("tcp", ":80")`. VPN listener
  untouched (existing access tests pass unchanged). Setting `access_tailcat.enabled`, off by
  default; start is async (DERP map + region pick), state in `TailcatAccess{enabled, listening,
  address, error}`. New local-only calls `get_tailcat_access` / `set_tailcat_access`;
  `create_pairing{tailcat:true}` returns `Pairing.tailcat_address` (proto + `pnpm gen` done).
- Server key: `$AVEN_HOME/tailcat/server.json`, 0600 in a 0700 dir: node private key, PSK, and the
  DERP region picked once with `tailcat.PickBestRegion` (like `genkey --fixed-region`). Address is
  stable across restarts (tested in Go and with a real avend restart).
- Logs: tailcat's lines go to slog only with `-v`, through a redactor (tc… addresses, `*key:` hex,
  `d:`/`n:` short keys, `[xxxxx]` short ids). Tests assert no address/key/token in logs; a real run
  of 835 debug lines had 0 keys/addresses.
- `daemon/cmd/tailcat-spike`: spike-only driver (toggle, pair, bench). Not for shipping.

### Device keys, allowlist, revoke (implemented)
- Stable address: `Server.AllowClient = KeySet.Contains`; the set is built from
  `access_devices.tailcat_key`. Unknown keys are never answered (tested: dial times out).
- New device: `create_pairing{tailcat}` starts a **one-time tailcat server** (fresh key + PSK,
  admits any key) that serves only the web client and `POST /api/pair`, closes after one pairing
  or at the 5-min TTL. The device's key is read from the tunnel (`Server.PeerKey(RemoteAddr)`),
  never from the request body. On success: key stored on the device row and added to the
  allowlist; response carries the stable address when `return_token` (native apps).
  QR = one-time address + `/pair#secret` (address is 248 chars: QR only, no typed code).
- RPC on the stable address needs the token **and** the tunnel key it paired with (tested: device
  A's token over device B's tunnel → 401). The stable address refuses `/api/pair`.
- Revoke: delete row, close RPC conns, `KeySet.Remove`, then `DisconnectClient` 2 s later
  (immediate disconnect stalls the WebSocket instead of closing it; found by the test).
- Not covered: moving a VPN-paired device onto tailcat (re-pair needed).

### Origin / sameOrigin
Through `tailcat forward` the browser origin is `http://127.0.0.1:<random port>`, so the VPN
listener's fixed-origin check cannot work. Tunnel rule: no Origin (native) passes; else Origin must
equal `http://` + Host and Host must be loopback/localhost (blocks other sites and DNS rebinding).
Caveat: cookies ignore ports, so `aven_device` set via one forwarded port is sent to every
`127.0.0.1` port the browser visits; the token alone is useless without the bound tunnel key, but
a local attacker on the same machine could use the user's own forwarder. Native apps avoid cookies.

## 4. End to end (works)
- avend (real `tailcat.dev` relays) + tailcat CLI v0.8.0 (`genkey --client`, two `tailcat forward
  <addr> 0:80`) + headless Chrome (chromedp): pair page via one-time address 0.85–0.94 s → app
  "Connected" via stable address 0.61 s → instant terminal, typed `echo tailcat-e2e-$((6*7)); seq
  1 20000 | tail -1`, output streamed (screenshot).
- Go tests `TestTailcatLink`, `TestTailcatStableAddress` (in-process DERP+STUN via
  `tstest/integration`): unknown key refused, pairing server has no RPC, token+key binding,
  origin rules, revoke closes the socket at once and the key cannot return, no secrets in logs.

## 5. Performance (this host to itself; relay = tailcat.dev Tokyo, picked from Singapore, 67 ms)
| | direct UDP | DERP only (`TS_DEBUG_ALWAYS_USE_DERP`) |
|---|---|---|
| first connect (tunnel + WS + get_info) | 391–414 ms | 863 ms |
| get_info RTT p50 / p90 | 0.43 / 0.51 ms | 135.8 / 136.1 ms |
| `tailcat ping` | 0.26 ms | 136 ms |
| terminal output | 237–354 Mbit/s (16 MiB in 379 ms) | 10.9 (1 MiB), 14.3 Mbit/s (2 MiB) |
- Enable → listening 1.34 s (first time, incl. region pick); restart → listening 2.0 s; pairing
  offer 0.23 s; pair POST over a new tunnel 0.4–1.2 s.
- avend RSS 28.9 MB off → 36.5 MB link idle → 45.9 MB with a client + a pairing server.
- 4 MiB bursts over DERP: the session watcher fell >2 MiB (scrollback) behind and was dropped
  (existing Aven behaviour; the UI re-attaches, the bench client did not). At relay speeds any
  burst >2 MiB loses the middle of the output.
- Two network namespaces: not done. It needs NAT + ip_forward changes on this shared host;
  "direct" above is a same-host path, so cross-NAT hole punching is unmeasured.

## 6. Browser PWA over js/wasm (assessed, not built into Aven)
- `cmd/tailcat-webdist`: main.wasm 27.6 MB, 6.65 MB gzip, 6.21 MB zstd (1 min build). It exposes
  `tailcatListen` / `tailcatDial` (one TCP stream to JS). Browsers reach DERP over WebSocket only:
  DERP path always (~136 ms here, relay-limited), no direct UDP.
- Server addresses embed the full region, so the page needs no DERP map fetch (no CORS issue).
- To work: an Aven wasm (own `main`, tailcat + net/http + websocket client) exposing
  `connect(addr, key, token)` as a frame pipe; a web-client transport using it instead of
  `new WebSocket`; token + tailcat key in IndexedDB; pairing via the one-time address in-page.
- Blocker is trust: a page "hosted elsewhere" holds the device token and key, so its host can
  steal them. Only acceptable on an origin the user controls or pinned (SRI). 6 MB + Go runtime
  memory on phones. Recommendation: no.

## 7. Native mobile (Expo), assessed
- iOS: TailcatKit (Swift 6, iOS 17+, libtailcat c-archive XCFramework, built locally; no binary
  distribution yet). Expo module in Swift: `startForward(address, keyFromKeychain) -> port` that
  runs a loopback forwarder in-app; the RN client then uses `ws://127.0.0.1:port/rpc` with
  `aven.token.<t>` unchanged. No Network Extension (no tun). Foreground only; iOS suspends sockets
  in background (push stays the notification path). Adds ~20–25 MB per arch.
- Android: no upstream binding. Either libtailcat `c-shared` via NDK + a JNI shim, or (simpler)
  one small Aven Go package (`Forward(addr, key) (port)`) built with `gomobile bind` for Android
  AAR and iOS xcframework: one wrapper for both platforms instead of TailcatKit + JNI.
  Upstream already handles Android DNS/certs/netmon (`android_linux.go`). Needs Expo prebuild +
  config plugin (no Expo Go).

## 8. Relays and privacy
- Default map https://tailcat.dev/derpmap.json: 4 regions (nyc, sfo, fra, tok; tc30Xa.ipn.dev).
  None in SE Asia; Tokyo for us.
- A relay sees both ends' public IPs, timing and volume, and both node public keys (DERP routes
  by key); payload is WireGuard-encrypted and the PSK stops a relay operator from joining.
  `tailcat.dev` also sees DERP map fetches (with a server/client mode hint) from the host IP.
- README: public relays are rate-limited, no SLA, access can be revoked any time; `tailcat perf`
  refuses to run over them. I kept bursts to ≤4 MiB; observed 11–14 Mbit/s, no explicit throttle.
- Self-hosted: run `derper` (hostname + TLS) and pin that region (`--region=derp.example.com`);
  spike wires `AVEN_TAILCAT_DERPMAP_URL` (and `TailcatOptions.Region`). Changing relay changes the
  address: push the new one to devices over the old tunnel or re-pair.

## Risks
- Upstream is experimental: no API/CLI/wire stability; SECURITY.md says designed for use with
  oneself. Pre-release tailscale.com pin; Go version floor follows tailcat.
- Public relays: no SLA, rate limits, US/EU/JP only (136 ms RTT from SE Asia when direct fails).
- Pairing window: the one-time address admits any key for ≤5 min (same exposure as the VPN
  pairing secret; whoever has the QR can pair).
- +9.7–13.5 MB host binary, +8–17 MB RSS, 3× more linked packages.
- Spike shortcuts: no desktop UI, no TS integration test cases for the new calls, region pinned
  forever (no re-pick if the region disappears), revoke uses a 2 s timer.

## Recommendation
Go, as an experimental, host-only, off-by-default option, sequenced with the Expo app (that is
where it pays off: no VPN app on the phone). No-go for the wasm PWA. Keep the VPN listener as the
default path.

## Work breakdown if go
1. Daemon (3–4 d): Go 1.27.4 bump PR first (fix the sessions flake); build tag so only host
   builds link tailcat + tailcat's tags in build-daemon.mjs; harden this code (region re-pick,
   relay setting incl. custom derpmap, events for state changes, handler tests per CLAUDE.md,
   TS integration cases); bump `version.Protocol` not needed (additive).
2. Settings UI (1–2 d): Remote access → "Tailcat link (experimental)": toggle, status/error,
   relay choice, device list showing link type, revoke.
3. Pairing QR (1 d): QR of `{one-time address, secret}` in an `aven://pair?...` URL for the app;
   copyable `tailcat forward` command for desktop browsers.
4. Expo module (5–8 d): gomobile Go wrapper (`Forward`) for iOS + Android, Expo native module,
   keychain/keystore key storage, foreground lifecycle, QR scan → pair → connect.
5. PWA option: not planned; revisit only with a self-hosted, pinned origin.
