# PortLedger

A local-first ledger that doesn't just tell you which process holds port 3000 — it
remembers who reserved it, why, which project it belongs to, who else is fighting for
it, and ends in a one-click kill or reassign instead of a wall of text.

Zero runtime dependencies in core, zero network calls, append-only JSONL storage.

## Monorepo layout

```
packages/core    Pure core logic (no DOM, no HTTP, no CLI imports).
                 Exports pure functions over injected ScannerDriver/Clock.
apps/cli         Thin CLI adapter over @portledger/core (bin: `portledger`).
apps/web         Preact + Vite localhost dashboard adapter.
apps/vscode      VS Code extension adapter (TreeDataProvider, status bar, code lens).
```

Core never touches a UI primitive — every app is a thin adapter calling the same
core API, so JetBrains / headless / browser adapters are new code, not refactors.

## Requirements

- Node 20+ (developed on Node 22)
- npm 10+ (workspaces)

## Quick start

```bash
npm install        # install all workspaces
npm test           # run vitest suite (exits 0)
npm run build      # tsup builds core+cli+vscode, vite build for web
npm run typecheck  # strict TS check across all workspaces

node apps/cli/dist/index.js            # prints usage
node apps/cli/dist/index.js --version  # prints version
node apps/cli/dist/index.js scan --json
```

## Packaging & installation

The CLI ships as `@portledger/cli` with a `portledger` bin shim. The bin is
self-contained: tsup inlines `@portledger/core` into `apps/cli/dist/index.js`
(core is a devDependency of the CLI, so it is bundled rather than required at
runtime — the published tarball needs no registry access to core).

```bash
# From the repo root, after `npm run build`:
npm link --workspace @portledger/cli   # or: cd apps/cli && npm link
portledger --version                   # -> 0.1.0
portledger scan --json                 # parseable JSON snapshot
```

To smoke-test the packed tarball the way `npx` would consume it:

```bash
npm pack apps/cli --pack-destination /tmp/pl
cd /tmp && mkdir -p pl-test && cd pl-test && npm init -y
npm install /tmp/pl/portledger-cli-0.1.0.tgz
npx portledger --version && npx portledger scan
```

### Cross-platform driver degradation

`WindowsDriver` (PowerShell `Get-NetTCPConnection`) reports
`isSupported() === false` on non-Windows hosts, and `scan()` rejects with an
`UnsupportedDriverError` carrying a clear message naming the host platform and
the alternatives (lsof on macOS/Linux, fixtures via `FakeDriver`).
`defaultDriver()` picks the right driver for `process.platform` automatically.
This is covered by `packages/core/src/scanner.test.ts`.

## Development

- Tests live next to source as `*.test.ts` and are picked up by the root
  `vitest.config.ts`.
- TypeScript is strict everywhere (`tsconfig.base.json`: `strict`,
  `noUncheckedIndexedAccess`, `noImplicitOverride`).
- Builds use tsup (core, cli, vscode) and Vite (web). Build output goes to
  `dist/` folders and is never committed.

## Core domain model & ledger

`packages/core/src/types.ts` defines the domain: `PortRecord`, `ProcessInfo`,
`Intent`, `Claim`, `Conflict`, `Action`, `DriftEvent`, and the `LedgerEvent`
union. `packages/core/src/ledger.ts` implements the append-only JSONL ledger:

```ts
import { JsonlLedger, loadLedger } from '@portledger/core';

const ledger = new JsonlLedger({ dir: '~/.portledger' });
ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev server', ttlMs: 8 * 3600e3, createdBy: 'alice' });
const { entries, corrupt } = loadLedger({ dir: '~/.portledger' });
```

- Every entry carries a schema version (`v`), sequence number (`seq`), and ISO timestamp.
- Writes are atomic: content goes to a temp file then `rename()`s over the ledger.
- Corrupt lines are tolerated on read (reported in `corrupt`, never thrown) and
  compacted away on the next append.
- `migrateEntries()` / `loadLedger()` normalize older-schema entries to the
  current `SCHEMA_VERSION`.

## Scanner drivers

`packages/core/src/scanner.ts` defines the `ScannerDriver` interface
(`name`, `isSupported()`, `scan(): Promise<Listener[]>`) plus three
implementations:

- **`LsofDriver`** — macOS/Linux via `lsof -nP -iTCP -sTCP:LISTEN`.
  Whitespace-aligned output is parsed by the pure `parseLsofLine()` /
  `parseLsofOutput()` helpers; lsof's exit-1 "no matches" is treated as
  an empty list, and `*` / `[::1]` addresses are normalized.
- **`WindowsDriver`** — Windows via PowerShell
  `Get-NetTCPConnection -State Listen | ConvertTo-Json`. On non-Windows
  hosts `isSupported()` returns false and `scan()` throws
  `UnsupportedDriverError` with a clear message (graceful degradation).
- **`FakeDriver`** — reads a JSON fixture (`Listener[]` or
  `{ listeners: [...] }`) so tests never touch real ports. Fixtures live
  in `packages/core/test-fixtures/`.

`defaultDriver()` picks the host-appropriate driver. Parsing is verified
against checked-in fixtures: `npm test -- scanner` (15 tests).

## Project resolver

`packages/core/src/resolver.ts` attributes a process cwd to a project:

```ts
import { resolveProject, resolveListener, parseClaimsFile } from '@portledger/core';

resolveProject('/home/alice/code/api/packages/server');
// → { name: 'api', repoRoot: '/home/alice/code/api', rootMarker: 'git',
//     claimsFile: '/home/alice/code/api/.portledger.json', claims: [...] }
```

- Walks up from the cwd (max 32 levels) looking for `.git` (directory or
  worktree file) or `package.json`; the nearest `.git` wins as repo root.
- Project name comes from package.json `name`, falling back to the
  repo-root directory name.
- An optional `.portledger.json` at the repo root is parsed into `Claim`
  records (`{ project?, owner?, ports: number[], declaredAt? }`); malformed
  files are rejected to null, never thrown.
- `resolveListener()` attributes a `Listener` via its process cwd;
  `collectClaims()` / `claimantsForPort()` aggregate claims across repos
  for the conflict resolver.

Verified with a temp-directory fixture tree (`resolver.test.ts`, 24 tests,
tree created in the OS temp folder and deleted after each test).

## Intent engine & triage

`packages/core/src/intent.ts` implements the intent layer over an injected
`JsonlLedger` and `Clock` — pure functions, no ports or processes of its own:

```ts
import { reserve, release, triage, detectConflicts, classifyPort } from '@portledger/core';

reserve(ledger, { port: 3000, project: 'api', why: 'dev server', ttlMs: 8 * 3600e3, createdBy: 'alice' });
const records = triage(listeners, ledger.activeIntents(), claims, { clock });
detectConflicts(records, ledger.activeIntents());
```

- **reserve / release** — validate port/project/why/ttl, append to the ledger;
  release is idempotent (unknown ids return null).
- **TTL expiry** — `isIntentExpired()` and `activeIntents()` drop intents
  whose TTL elapsed; `ttlMs: null` means "until released".
- **Four-state triage** — `classifyPort()` yields `claimed-alive`,
  `claimed-idle`, `unclaimed-alive` (squatter), `zombie` (alive past
  `zombieAfterMs`, default 24h, with no intent), or `free`; `triage()` builds
  one `PortRecord` per port with state, matching intent, and claimants.
- **Conflict detection** — `detectConflicts()` flags `squatter` (live, no
  intent), `zombie`, and `port-collision` (intent project disagrees with a
  declared claim, or multiple claim projects), with a suggested winner.

Verified by `intent.test.ts` (15 tests), including an integration test that
spins up a real listening server on an ephemeral port, connects to it, and
asserts the engine flags it as `unclaimed-alive`, detects a conflicting
claim as a `port-collision` naming both sides, and returns to squatter after
release.

## Action executor (kill / reassign / release / undo)

`packages/core/src/actions.ts` implements the "end in an action" layer. Every
executed (or dry-run) action is appended to the ledger as an `action.executed`
event, forming the audit trail:

```ts
import { executeAction, killProcessTree, findFreePort, rewriteConfigFile } from '@portledger/core';

await executeAction('kill', { pid: 1234 }, { ledger, actor: 'alice' });
await executeAction('reassign', { port: 3000, configFile: '.env', rangeStart: 3000, rangeEnd: 3099, dryRun: true }, { ledger });
await executeAction('release', { intentId: 'id-...' }, { ledger });
await executeAction('undo', {}, { ledger }); // re-reserves the last released intent
```

- **kill** — `collectProcessTree()` walks the process table (injectable
  `ProcessLister`; default `ps -eo pid=,ppid=` on POSIX, PowerShell on
  Windows) and orders members leaves-first; `killProcessTree()` sends SIGTERM,
  waits a grace window, then escalates survivors to SIGKILL. The pid can be
  given directly or resolved from a listener snapshot via `port`.
- **reassign** — `findFreePort()` probes a port range with real TCP binds
  (`isPortFree()`), then `rewriteConfigFile()` replaces the old port with
  word-boundary matching (3000 never matches 30000) and writes a `.bak`
  backup before touching the file. `dryRun: true` computes everything and
  touches nothing.
- **release / undo** — release delegates to the intent engine; undo reverses
  the most recent release by re-reserving its intent verbatim (same port,
  project, why, TTL, and author), so the round trip
  reserve → release → undo restores the exact prior state.

Verified by `actions.test.ts` (19 tests): a real listening server is spawned
in a child process, killed via `executeAction('kill')`, and the test asserts
the port is free afterwards and the audit entry is recorded; SIGTERM-ignoring
children are proven to require SIGKILL escalation; reassign dry-run leaves
files untouched while the real run writes the `.bak` backup; release → undo
round-trips the intent.

## Architecture: core vs adapters

Everything lives in `packages/core` with no DOM, no HTTP, and no CLI imports.
Core exports pure functions (`scan` pipeline pieces, `loadLedger()`,
`triage()`, `detectConflicts()`, `executeAction()`) over an injected
`ScannerDriver` and `Clock`. The CLI, the web dashboard, and the VS Code
extension are three thin adapters that each call the same core API:

```
                 ┌──────────────────────────────────────────────┐
                 │                packages/core                 │
                 │  (pure TS, zero runtime deps, no UI/HTTP)    │
                 │                                              │
                 │  types.ts        PortRecord Intent Claim …   │
                 │  ledger.ts       append-only JSONL + audit   │
                 │  scanner.ts      ScannerDriver interface     │
                 │                  ├ LsofDriver (macOS/Linux)  │
                 │                  ├ WindowsDriver (PS)        │
                 │                  └ FakeDriver (fixtures)     │
                 │  resolver.ts     cwd → project → claims      │
                 │  intent.ts       reserve/release/TTL/triage  │
                 │  actions.ts      kill/reassign/release/undo  │
                 │  history.ts      time-on-port queries        │
                 │  watch.ts        drift detection loop        │
                 │  server.ts       HTTP API (separate export   │
                 │                  @portledger/core/server)    │
                 └───────▲──────────────▲──────────────▲────────┘
                         │              │              │
                  ┌──────┴─────┐  ┌─────┴──────┐  ┌────┴─────────┐
                  │  apps/cli  │  │  apps/web  │  │ apps/vscode  │
                  │ argv →     │  │ Preact SPA │  │ TreeData-    │
                  │ core calls │  │ over the   │  │ Provider,    │
                  │ (--json)   │  │ localhost  │  │ status bar,  │
                  │            │  │ HTTP API   │  │ code lens    │
                  └────────────┘  └────────────┘  └──────────────┘
```

Because core never touches a UI primitive, wrapping it for JetBrains, a
CLI-only headless mode, or a browser extension is a new adapter, not a
refactor (see [Turn it into a plugin](#turn-it-into-a-plugin)).

## CLI (`apps/cli`)

A thin adapter over `@portledger/core` — every command accepts `--json` for
machine-readable output, and `--ledger-dir <dir>` (or `PORTLEDGER_DIR`) to
point at a non-default ledger directory.

```text
portledger scan                          snapshot every listener, attributed and triaged
portledger ledger [--port N] [--kind K]  show the intent/audit ledger
portledger reserve <port> --project P --why "..." [--ttl 8h]
portledger release <intent-id>           release an intent (audited, undoable)
portledger conflicts                     detect collisions, squatters, zombies
portledger kill <port> [--pid N] [--dry-run]
portledger reassign <port> --config <file> [--range-start N] [--range-end N] [--dry-run]
portledger history [port] [--since <iso-date>] [--until <iso-date>]
portledger watch [--interval <sec>] [--once]
portledger undo [--id <action-id>]       reverse the most recent release
portledger serve [--port N]              localhost HTTP API for the dashboard
```

### `scan` — snapshot every listener, attributed and triaged

```console
$ portledger scan
portledger scan — driver lsof at 2026-12-07T09:22:27.142Z

  PORT     STATE            PROJECT          PID    ADDRESS      WHY
  4711     claimed-alive    demo             49170  127.0.0.1
  4399     unclaimed-alive  -                17751  127.0.0.1

  1 conflict(s) — run "portledger conflicts"
```

`--json` returns `{ scannedAt, driver, records, conflicts }` — parseable JSON
containing every listener with its triage state, resolved project, process,
and matching intent:

```console
$ portledger scan --json
{
  "scannedAt": "2026-12-07T09:22:27.142Z",
  "driver": "lsof",
  "records": [
    {
      "port": 4711,
      "state": "claimed-alive",
      "address": "127.0.0.1",
      "process": { "pid": 49170, "name": "node" },
      "project": "demo",
      "intentId": "id-1796635347228-44783"
    }
  ],
  "conflicts": []
}
```

### `reserve` — record an intent (the *why*, not just the *what*)

```console
$ portledger reserve 4711 --project demo --why "smoke test" --ttl 1h
reserved port 4711 for demo — "smoke test" (id id-1796635347228-44783)
```

TTL accepts `ms`, `s`, `m`, `h`, `d` suffixes (`8h`, `30m`, `45s`, `1d`) or a
bare number of seconds; omit `--ttl` for "until released".

### `release` — release an intent (audited, undoable)

```console
$ portledger release id-1796635347228-44783
ok: released intent id-1796635347228-44783 (port 4711, project demo)
```

Releases route through the core action executor, so they land in the audit
trail and can be reversed with `undo`.

### `conflicts` — collisions, squatters, zombies

```console
$ portledger conflicts
2 conflict(s):

  port 4711  [squatter]
  port 3000  [port-collision]  winner: alice/api  next free: 3001
    claim: api by alice (/home/alice/code/api/.portledger.json)
    claim: web by bob (/home/bob/code/web/.portledger.json)
```

### `kill` — kill the listener on a port

```console
$ portledger kill 4711 --dry-run
would kill pid 49170 (node) on port 4711

$ portledger kill 4711
ok: killed process tree of pid 49170 (SIGTERM, 2 process(es))
```

`--pid N` targets a pid directly; `--dry-run` resolves the target and prints
what it would do without signalling anything.

### `reassign` — find a free port and rewrite a config file

```console
$ portledger reassign 4711 --config .env --range-start 4800 --range-end 4899 --dry-run
ok: would reassign port 4711 -> 4800 in /home/alice/code/api/.env (dry-run, no files touched); 1 replacement(s)
```

The real run probes the range with TCP binds, writes a `.bak` backup, then
rewrites the old port with word-boundary matching (4711 never matches 47110).

### `history` — per-project time-on-port

```console
$ portledger history 4711
history for port 4711:

  demo                 2h14m        3 intent(s)
```

`--since` / `--until` accept ISO dates; `--json` returns `{ holdings, byProject }`.

### `watch` — drift daemon

```console
$ portledger watch --interval 5
[drift] new-squatter on port 4711: pid 49170 (node) listening with no intent
[drift] expired-intent on port 3000: intent id-…-44783 TTL elapsed
```

`--once` runs a single round (useful in CI); drift events are appended to the
audit log, and a daemon restart never re-emits already-audited events.

### `undo` — reverse the last release

```console
$ portledger undo
ok: undo re-reserved intent id-1796635347228-44783 (port 4711, project demo)
```

Re-reserves the most recent release verbatim (same port, project, why, TTL,
author), so reserve → kill/release → undo restores the exact prior state.

### `ledger` — inspect the append-only log

```console
$ portledger ledger
ledger: /home/alice/.portledger/ledger.jsonl
entries: 1  corrupt: 0

  #   1 2026-12-07T09:22:27.228Z  intent.reserved
         port 4711 project=demo why="smoke test" ttl=3600000 by=alice
```

`--port N` filters to one port's history; `--kind K` filters by entry kind
(`intent.reserved`, `intent.released`, `action.executed`, `event.drift`, …).

## `.portledger.json` schema

Drop a `.portledger.json` at a repo root to declare which ports the project
needs, *before* anything is listening. PortLedger reads it during scans so
you can see "alice/api and bob/web both claim 3000" before the collision
happens.

```json
{
  "project": "api",
  "owner": "alice",
  "ports": [3000, 3001],
  "declaredAt": "2026-12-07T10:00:00Z"
}
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `ports` | `number[]` | **yes** | Ports this project claims. Must be non-empty; every entry an integer in 1–65535. A single invalid entry rejects the whole file (never half-trusted). |
| `project` | `string` | no | Project name; defaults to the resolved project name (package.json `name`, else repo-root directory name). |
| `owner` | `string` | no | Who claims the ports; defaults to `"unknown"`. |
| `declaredAt` | `string` | no | ISO timestamp of the declaration; defaults to `null`. |

Parsing rules (implemented in `parseClaimsFile()`, `packages/core/src/resolver.ts`):

- The file is looked for at the resolved repo root (nearest `.git`, else
  nearest `package.json`).
- A missing, unparseable, or schema-invalid file returns `null` — it is
  never thrown and never crashes a scan.
- Claims from every repo are aggregated by `collectClaims()` /
  `claimantsForPort()`; when two projects claim the same port,
  `detectConflicts()` raises a `port-collision` with a suggested winner.

## Security notes: kill & reassign

Both actions are destructive, so they are deliberately fenced:

- **Audit everything.** Every executed *and* dry-run action is appended to
  the ledger as an `action.executed` event (`executeAction` in
  `packages/core/src/actions.ts`). The audit log shows what ran, by whom,
  with what result — and rejected requests (e.g. bad confirmation tokens
  over HTTP) are recorded as `meta` entries too.
- **kill escalates gently.** `killProcessTree()` walks the process tree
  leaves-first, sends SIGTERM, waits a grace window, and only escalates
  survivors to SIGKILL. It never signals pids listed in `excludePids`.
- **The CLI can't kill itself.** The CLI computes its own pid plus every
  ancestor pid and passes them as `excludePids`, so a listener that happens
  to be an ancestor of the CLI can never cause self-termination mid-action.
  The HTTP server does the same for its own process.
- **reassign backs up before touching.** The real run writes a `.bak`
  backup next to the config file before rewriting, and replaces ports with
  word-boundary matching (3000 never matches 30000). `--dry-run` computes
  the free port and the replacement count and touches nothing.
- **HTTP actions need a token.** `POST /api/actions` requires the
  confirmation token from `GET /api/confirm-token` (see below); the server
  binds to `127.0.0.1` only and sends no CORS headers, so drive-by kills
  from a malicious web page are impossible.
- **undo covers releases, not kills.** `undo` reverses the most recent
  *release* by re-reserving the intent verbatim. A kill is intentionally
  not undoable — the process is gone; the audit trail is the record.

## Turn it into a plugin

Core logic lives entirely in `packages/core` with no DOM, no HTTP, and no
CLI imports. `apps/vscode` is the reference adapter; the same recipe works
for JetBrains, a headless daemon, or a browser extension:

1. **Create the adapter package.** Add `apps/<name>` to the npm workspaces
   with `@portledger/core` as a dependency. Do not copy any logic — import
   it.
2. **Inject the seams.** Core functions take a `ScannerDriver` and a
   `Clock`. In production use `defaultDriver()` (lsof on macOS/Linux,
   PowerShell on Windows); in tests use `FakeDriver` over the checked-in
   fixtures in `packages/core/test-fixtures/` so no real ports are touched.
3. **Reuse the scan pipeline.** The pattern every adapter follows:
   `defaultDriver().scan()` → `resolveProject(cwd)` for attribution →
   `triage(listeners, ledger.activeIntents(), claims)` →
   `detectConflicts(records, intents)`. The CLI's `runScan()`
   (`apps/cli/src/index.ts`) and the extension's `scanPorts()`
   (`apps/vscode/src/extension.ts`) are both ~30 lines of glue.
4. **Expose the domain through your UI primitive.** A tree view, a menu, a
   status line, a REPL — whatever the host offers. Map triage states to
   visual groups; the four states (`claimed-alive`, `claimed-idle`,
   `unclaimed-alive`, `zombie`) are the natural taxonomy.
5. **Route every action through `executeAction()`.** Never call
   `process.kill` or rewrite files directly in the adapter. Passing
   `{ ledger, actor, excludePids }` gives you the audit trail, the
   self-protection, and dry-run support for free.
6. **Confirm destructive actions twice.** Follow the VS Code extension's
   `portledger.kill` (modal confirmation, squatters only) or the web
   dashboard's two-step button (arm → confirm within 4s + token).
7. **Test with the mocked host.** `apps/vscode` aliases the `vscode` module
   to `test/vscode-mock.ts` via vitest `resolve.alias` and drives the whole
   pipeline over `FakeDriver` fixtures — replicate that for your host's API.

The VS Code extension proves the recipe end to end: a TreeDataProvider over
`scan()` results, a status-bar conflict count, a code lens on
`.portledger.json`, and four commands — all of it thin glue over the same
core API the CLI and dashboard use.

## Localhost HTTP API (`portledger serve`)

`portledger serve [--port 3189]` starts the dashboard API on 127.0.0.1 only
(implementation lives in `packages/core/src/server.ts`, exported as
`@portledger/core/server` — the pure core stays free of HTTP primitives).

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/api/ports` | GET | `{ scannedAt, driver, records }` — triaged port records |
| `/api/conflicts` | GET | `{ scannedAt, driver, conflicts }` — collision/squatter/zombie matrix |
| `/api/confirm-token` | GET | the confirmation token for this server start |
| `/api/actions` | POST | execute `kill` / `reassign` / `release` / `undo` — **requires the token** |
| `/api/audit` | GET | audit-log tail (`action.executed` + `meta` entries) |

Security model for destructive actions:

- The server binds to `127.0.0.1` only and sends no CORS headers, so a
  malicious web page cannot read responses or the token cross-origin.
- `POST /api/actions` requires a confirmation token, sent as the
  `X-Confirm-Token` header (or `confirmToken` in the JSON body). The token
  is regenerated on every server start; the two-step handshake (GET the
  token, then POST it back) makes drive-by kills impossible — simple
  cross-origin requests cannot set custom headers.
- Every executed action is appended to the ledger audit trail via
  `executeAction`; rejected requests (bad token) are recorded as `meta`
  entries, so the audit log shows both what ran and what was refused.
- Kill actions issued over HTTP pass the server's own pid plus ancestors as
  `excludePids`, so the API can never kill itself.

Example:

```console
$ TOKEN=$(curl -s http://127.0.0.1:3189/api/confirm-token | jq -r .confirmToken)
$ curl -s -X POST http://127.0.0.1:3189/api/actions \
    -H 'content-type: application/json' -H "X-Confirm-Token: $TOKEN" \
    -d '{"type":"release","intentId":"id-1796632119054-814780"}'
{ "action": { "type": "release", "result": "ok", "detail": "released intent ... (curl-test, port 4711)" } }
```

## Web dashboard (`apps/web`)

A Preact + Vite single-page dashboard over the localhost API — a thin adapter
that never touches node primitives.

Run it against a live API:

```console
$ portledger serve --port 3199 &        # API on 127.0.0.1:3199
$ cd apps/web && npm run build && npm run preview   # dashboard on :4173
```

The dashboard resolves its API base URL from `window.PORTLEDGER_API` when set,
otherwise from the page origin (same-origin production serving).

What it renders:

- **Port table** — one row per `GET /api/ports` record, with state badges
  (`claimed · alive`, `claimed · idle`, `SQUATTER`, `zombie`, `free`), resolved
  project, process summary, and claimants. Rows are sorted attention-first
  (squatters and zombies on top).
- **Conflict heatmap** — one cell per `GET /api/conflicts` entry, colored by
  kind (collision / squatter / zombie) with a tooltip showing the suggested
  winner and next-free port.
- **Squatter list** — every `unclaimed-alive` and `zombie` record with a kill
  button.
- **Action buttons with two-step confirm** — the first click on *kill* /
  *release* arms the button (it flips to "confirm kill?" and pulses); the
  second click within 4 seconds fetches `GET /api/confirm-token` and POSTs the
  action to `/api/actions`. A stray or drive-by click can never fire an action.

Auto-refreshes every 5 seconds. Tests: `apps/web/src/view.test.ts` (pure view
helpers) and `apps/web/src/app.test.tsx` (jsdom integration: renders the real
`<App>` against a real `createApiServer` with a FakeDriver, asserts the
rendered row count equals `GET /api/ports` records, and exercises the
two-step confirm end to end).

## VS Code extension (`apps/vscode`)

A thin adapter over `@portledger/core` — the extension never touches a port or
a process directly; it calls the same pure core functions the CLI and web
dashboard use (`scanPorts` over `defaultDriver()` + `JsonlLedger`, `reserve`,
`release`, `executeAction`).

What it contributes:

- **Port tree** (`portledger.ports` view in the Explorer) — scan results grouped
  by triage state (Claimed · alive / Claimed · idle / Squatters / Zombies); each
  port expands to its process, project, intent, and claimant details.
- **Status bar item** — live conflict count (`$(warning) PortLedger: N conflicts`,
  green `$(pass)` at zero); clicking it runs `portledger.refresh`.
- **Code lens on `.portledger.json`** — one lens per declared port showing live
  claimant status (`port 3000: claimed-alive · pid 4242 (node) · claims: alice/api`).
- **Commands** — `portledger.refresh`, `portledger.reserve` (port/project/why
  prompts, 8h default TTL), `portledger.release` (quick-pick over active
  intents), `portledger.kill` (squatters only, modal confirmation, SIGTERM →
  SIGKILL tree walk via core `executeAction`, recorded in the audit log).

Build and test:

```console
$ cd apps/vscode
$ npm run compile     # tsup -> dist/extension.js (CJS, vscode + core external)
$ npm test            # 10 tests against a mocked extension host
```

Tests run without a real VS Code instance: the `vscode` module is aliased to
`test/vscode-mock.ts` (see `apps/vscode/vitest.config.ts`), and the scan
pipeline is driven by a `FakeDriver` over the checked-in core fixtures, so no
real ports are touched. The activation test asserts the tree provider, status
bar, code lens provider, and all four commands are registered — and cleanly
disposed with the extension context.

## Roadmap

See `SENTRY-PLAN.md` for the full 14-step plan: intent ledger, claimants registry,
four-state triage, conflict matrix, kill/reassign actions with audit trail,
watch daemon, history/undo, and the VS Code plugin.
