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
```

Example:

```console
$ node apps/cli/dist/index.js scan --json
{
  "scannedAt": "2026-12-07T08:17:00.000Z",
  "driver": "lsof",
  "records": [ { "port": 4399, "state": "unclaimed+alive", "process": { "pid": 17751, "name": "node" }, ... } ],
  "conflicts": []
}
```

Safety note on `kill`: the CLI computes its own pid plus every ancestor pid
and passes them as `excludePids` to the core kill executor, so a listener
that happens to be an ancestor of the CLI can never cause the CLI to
self-terminate mid-action.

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