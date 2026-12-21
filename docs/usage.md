# Subscription usage

The status bar shows how much of each subscription limit is used: Claude Code's
5-hour and weekly windows, and Codex's. Each machine's daemon (`avend`) keeps the
numbers for its own CLIs (`daemon/internal/usage`); the app shows the newest per
account.

## Where the numbers come from

By default Aven only records what the CLIs report, with no API call and no credential read:

| Source (`UsageSnapshot.source`) | What | When it updates |
|---|---|---|
| `statusline` | Claude Code's `rate_limits` in the statusLine input, sent by `avend statusline` in sessions Aven started | after each Claude Code reply in such a session |
| `codex-session` | `token_count` events in Codex's session files (`~/.codex/sessions`) | when a Codex session on that machine writes one |
| `live` | the vendor's usage endpoint, opt-in (below) | about once a minute while Aven is open |

Work done outside Aven (another terminal, another app) does not show up in
the first two, so their numbers can be old. The app says so:

- In the status bar, numbers seen more than 10 minutes ago are dimmed (muted
  text and meter, no icon), and the tooltip says "As of 37 min ago, from
  laptop". A window whose reset time passed, or that was seen longer ago than
  it lasts, is also "out of date" (dotted underline).
- The daemon lists usage only for CLIs installed on its machine (the Agent CLIs
  check): a past Codex install leaves its session files behind, and their
  numbers say nothing about now. It also drops a window whose reset time
  passed, or seen longer ago than it lasts, and a snapshot left with nothing
  to say. The bar leaves out a CLI whose every window is out of date (Claude
  Code goes back to its dash).
- The usage panel gives each account's source: "Live from Anthropic · updated
  just now" or "Reported by Claude Code in sessions Aven started · as of 37 min
  ago", and, while live usage is off, a hint and a button to its setting.

## Live usage (opt-in)

Settings › Status bar › **Live usage from Anthropic / OpenAI** has one switch per
CLI per connected machine. Off by default. Each daemon keeps its own setting
(`get_usage_settings`, `set_usage_settings`) and reads only its own machine's
logins.

When it is on for a CLI, that machine's daemon:

1. Reads the login the CLI saved, at the time of the request:
   - Claude Code: on macOS the Keychain item `Claude Code-credentials`
     (`Claude Code-credentials-<8 hex of SHA-256 of the dir>` when
     `CLAUDE_CONFIG_DIR` is set), read with `/usr/bin/security
     find-generic-password -s <item> -w` because the item's access list names
     `security`; macOS may ask once. If the user denies the prompt, Aven stops
     asking until the panel's refresh or the switch is turned off and on. With
     no item, and on Linux, `$CLAUDE_CONFIG_DIR/.credentials.json` (default
     `~/.claude/.credentials.json`). Aven reads `claudeAiOauth.accessToken` and
     `expiresAt` (ms).
   - Codex: `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`),
     `tokens.access_token` and `tokens.account_id` (else the token's
     `chatgpt_account_id` claim). An API-key login has no usage to ask for.
2. Never refreshes the login: that would race the CLI's own refresh. An expired
   one is reported ("Claude login expired: run claude once") and no request is
   made.
3. Asks the vendor:
   - Claude: `GET https://api.anthropic.com/api/oauth/usage` with
     `Authorization: Bearer <token>` and `anthropic-beta: oauth-2025-04-20`.
     Windows `five_hour`, `seven_day` and per-model `seven_day_*` (`utilization`
     0-100, `resets_at` RFC 3339) are kept; other fields are ignored.
   - Codex: `GET https://chatgpt.com/backend-api/wham/usage` with
     `Authorization: Bearer <token>` and `ChatGPT-Account-Id`.
     `rate_limit.primary_window` and `secondary_window` (`used_percent`,
     `limit_window_seconds`, `reset_at` in unix seconds) are kept.

   Both endpoints are undocumented. The requests follow what open-source usage
   meters send (CodexBar). Nothing else is called: no model, no other endpoint.
4. Paces itself: a request only when a client asked for usage (`get_usage`,
   which the app sends every minute while the status bar's usage shows), at
   most one per CLI every 55 seconds, plus the panel's refresh
   (`refresh_usage`, at most every 5 seconds). After a failed request (HTTP
   error, network, an answer it can't read) it waits 1, then 5, then 15
   minutes.
5. Keeps the numbers only: the snapshot gets `source: "live"`. On failure the
   previous numbers stay, with `live_error` ("Live usage unavailable: Anthropic
   answered HTTP 500" in the panel and the tooltip).

### Privacy

- The token is read into a local variable for one request and sent only in that
  request's `Authorization` header, to the vendor's endpoint over HTTPS.
- It is never stored, logged, put in an error message, or sent to a client.
  Debug logs print request headers with `Authorization` and
  `ChatGPT-Account-Id` replaced by `[redacted]`; error messages are fixed
  phrases with the HTTP status, never a response body. Tests check this
  (`daemon/internal/usage/live_test.go`).
- Clients get the numbers, the source, the reason live usage failed, and an
  `account_key`: a SHA-256 prefix of the account or organization id (or email),
  so two machines on one account show as one row. The id and the email never
  leave the machine.
- Turning the switch off stops the requests at once; the numbers already kept
  stay until a newer report replaces them.

This is the one exception to "no Anthropic/OpenAI API calls" in the product
(see `CLAUDE.md`), made by the owner and narrow on purpose: the usage endpoint
only, with the user's existing CLI login, only when the user turns it on.

## One row per account

When two machines report the same account, the panel shows the newest snapshot
once and lists the others as "also on build-01". Snapshots match when both have
the same `account_key`; when either has none, when every window they share
resets at the same minute. Different accounts are never merged. The status bar
shows the newest snapshot per CLI.
