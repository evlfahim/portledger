# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

Initial release: a local-first port ledger with intent memory and one-click
kill/reassign. Zero runtime dependencies in core, zero network calls,
append-only JSONL storage.

### Added

- **Core domain model** (`packages/core`) — `PortRecord`, `ProcessInfo`,
  `Intent`, `Claim`, `Conflict`, `Action`, `DriftEvent`, and a versioned
  `LedgerEvent` union, all pure TypeScript with no DOM, HTTP, or CLI imports.
- **Append-only JSONL ledger** — atomic write-rename, schema version field,
  sequence numbers, corrupt-line tolerance on read, and automatic migration
  of older-schema entries.
- **Scanner drivers behind one `ScannerDriver` interface** — `LsofDriver`
  (macOS/Linux, `lsof -nP -iTCP -sTCP:LISTEN`), `WindowsDriver` (PowerShell
  `Get-NetTCPConnection`, degrades gracefully with a clear error on
  non-Windows hosts), and `FakeDriver` over checked-in JSON fixtures so tests
  never touch real ports.
- **Project resolver** — walks up from a process cwd to `.git` /
  `package.json`, derives project name and repo root, and parses optional
  `.portledger.json` claim files (malformed files are rejected to null, never
  thrown).
- **Intent engine** — `reserve` / `release` with TTL expiry, claimant
  matching, and four-state triage (`claimed-alive`, `claimed-idle`,
  `unclaimed-alive` squatter, `zombie`), plus conflict detection
  (`squatter`, `zombie`, `port-collision`) with a suggested winner.
- **Action executor with audit trail** — `kill` (process-tree walk,
  SIGTERM→SIGKILL escalation, `excludePids` self-protection), `reassign`
  (port-range scan with real TCP binds, config rewrite with word-boundary
  matching and `.bak` backup, `--dry-run`), `release`, and `undo` (re-reserves
  the last released intent verbatim). Every executed or dry-run action is
  appended to the ledger as an `action.executed` event.
- **CLI** (`apps/cli`, bin `portledger`) — `scan`, `ledger`, `reserve`,
  `release`, `conflicts`, `kill`, `reassign`, `history`, `watch`, `undo`, and
  `serve`; every command supports `--json` and `--ledger-dir`.
- **Localhost HTTP API** (`portledger serve`, exported as
  `@portledger/core/server`) — `GET /api/ports`, `GET /api/conflicts`,
  `GET /api/confirm-token`, `POST /api/actions` (confirmation-token required),
  `GET /api/audit`; binds to 127.0.0.1 only, no CORS headers, rejected
  requests recorded in the audit log.
- **Web dashboard** (`apps/web`, Preact + Vite) — port table with state
  badges, conflict heatmap, squatter list, and action buttons with a two-step
  confirm (arm → confirm within 4s + token); auto-refreshes every 5 seconds.
- **`watch` daemon** — polls the scanner on an interval, diffs against the
  ledger, emits drift events (new squatter, expired intent, claim satisfied),
  appends them to the audit log, and never re-emits already-audited events
  across restarts.
- **History & undo** — per-project time-on-port queries over a date range
  (`history [port] --since --until`) and `undo` reversing the most recent
  release.
- **VS Code extension** (`apps/vscode`) — TreeDataProvider over scan results
  grouped by triage state, status-bar conflict count, code lens on
  `.portledger.json` showing live claimant status, and `portledger.refresh` /
  `reserve` / `release` / `kill` commands — all thin glue over the same core
  API, tested against a mocked extension host.
- **Packaging** — tsup builds for core and cli with a self-contained `portledger`
  bin shim (core inlined), Vite build for the web dashboard, and a
  cross-platform check that the Windows driver degrades gracefully.
- **Test suite** — 134 vitest tests covering ledger durability, driver
  fixture parsing, resolver fixture trees, a real listening server on an
  ephemeral port for triage/conflict integration, spawned-and-killed dummy
  servers for the action executor, jsdom dashboard integration, and mocked
  VS Code host activation.