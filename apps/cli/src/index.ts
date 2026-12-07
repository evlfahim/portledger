#!/usr/bin/env node
/**
 * PortLedger CLI — thin adapter over @portledger/core.
 *
 * Commands: scan, ledger, reserve, release, conflicts, kill, reassign,
 * history, watch, undo. Every command accepts --json for machine output.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  JsonlLedger,
  LsofDriver,
  WindowsDriver,
  UnsupportedDriverError,
  defaultDriver,
  defaultProcessLister,
  executeAction,
  findFreePort,
  detectConflicts,
  reserve as reserveIntent,
  resolveProject,
  triage,
  version,
  type Action,
  type Claim,
  type Conflict,
  type Intent,
  type LedgerEntry,
  type Listener,
  type PortRecord,
  type ScannerDriver,
} from '@portledger/core';
import { createApiServer } from '@portledger/core/server';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  flags: Map<string, string | true>;
  positional: string[];
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags.set(arg.slice(2), next);
          i++;
        } else {
          flags.set(arg.slice(2), true);
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      flags.set(arg.slice(1), true);
    } else if (command === null) {
      command = arg;
    } else {
      positional.push(arg);
    }
  }
  return { command: command ?? '', flags, positional };
}

function flagStr(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function flagInt(flags: Map<string, string | true>, name: string): number | undefined {
  const v = flagStr(flags, name);
  if (v === undefined) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) ? n : undefined;
}

function hasFlag(flags: Map<string, string | true>, name: string): boolean {
  return flags.has(name);
}

// ---------------------------------------------------------------------------
// Shared context
// ---------------------------------------------------------------------------

interface CliContext {
  json: boolean;
  ledger: JsonlLedger;
  driver: ScannerDriver;
  actor: string;
}

function makeContext(flags: Map<string, string | true>): CliContext {
  const dir =
    flagStr(flags, 'ledger-dir') ??
    process.env['PORTLEDGER_DIR'] ??
    join(homedir(), '.portledger');
  return {
    json: hasFlag(flags, 'json'),
    ledger: new JsonlLedger({ dir }),
    driver: defaultDriver(),
    actor: process.env['USER'] ?? process.env['USERNAME'] ?? 'unknown',
  };
}

function out(ctx: CliContext, data: unknown, text: string): void {
  if (ctx.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (text !== '') {
    process.stdout.write(text + '\n');
  }
}

function fail(message: string, json: boolean): never {
  if (json) {
    process.stdout.write(JSON.stringify({ error: message }) + '\n');
  } else {
    process.stderr.write(`portledger: ${message}\n`);
  }
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Scan pipeline: listeners -> attribution -> triage -> conflicts
// ---------------------------------------------------------------------------

interface ScanResult {
  scannedAt: string;
  driver: string;
  records: PortRecord[];
  conflicts: Conflict[];
}

async function runScan(ctx: CliContext): Promise<ScanResult> {
  const listeners = await ctx.driver.scan();
  const intents = ctx.ledger.activeIntents();

  // Attribute each listener to a project and collect claims (deduped by
  // claims-file source so shared repos only contribute one claim each).
  const claims = new Map<string, Claim>();
  const projectByPort = new Map<number, { name: string; repoRoot: string }>();
  for (const listener of listeners) {
    const cwd = listener.process?.cwd;
    if (!cwd) continue;
    const project = resolveProject(cwd);
    if (!project) continue;
    if (!projectByPort.has(listener.port)) {
      projectByPort.set(listener.port, { name: project.name, repoRoot: project.repoRoot });
    }
    for (const claim of project.claims) {
      if (!claims.has(claim.source)) claims.set(claim.source, claim);
    }
  }
  const attributed = triage(listeners, intents, [...claims.values()]);
  for (const record of attributed) {
    const attribution = projectByPort.get(record.port);
    if (attribution) {
      record.project = attribution.name;
      record.repoRoot = attribution.repoRoot;
    }
  }
  const conflicts = detectConflicts(attributed, intents);
  return {
    scannedAt: new Date().toISOString(),
    driver: ctx.driver.name,
    records: attributed,
    conflicts,
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdScan(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const result = await runScan(ctx);
  out(ctx, result, formatScanTable(result));
}

function formatScanTable(result: ScanResult): string {
  const lines: string[] = [
    `portledger scan — driver ${result.driver} at ${result.scannedAt}`,
    '',
  ];
  if (result.records.length === 0) {
    lines.push('  (no listeners, no intents)');
    return lines.join('\n');
  }
  lines.push(
    '  PORT     STATE            PROJECT          PID    ADDRESS      WHY',
  );
  for (const r of result.records) {
    const why = r.intentId ? '' : '';
    lines.push(
      `  ${String(r.port).padEnd(8)} ${r.state.padEnd(16)} ${(r.project ?? '-').padEnd(16)} ` +
        `${String(r.process?.pid ?? '-').padEnd(6)} ${r.address.padEnd(12)} ${why}`.trimEnd(),
    );
  }
  if (result.conflicts.length > 0) {
    lines.push('', `  ${String(result.conflicts.length)} conflict(s) — run "portledger conflicts"`);
  }
  return lines.join('\n');
}

async function cmdLedger(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const read = ctx.ledger.read();
  const port = flagInt(args.flags, 'port');
  let entries = read.entries;
  if (port !== undefined) {
    entries = entries.filter((e) => {
      if (e.payload.type === 'intent.reserved') return e.payload.intent.port === port;
      if (e.payload.type === 'intent.released') {
        const releasedId = e.payload.intentId;
        const intents = ctx.ledger.read().entries.filter(
          (x) => x.payload.type === 'intent.reserved' && x.payload.intent.id === releasedId,
        );
        return intents.some(
          (x) => x.payload.type === 'intent.reserved' && x.payload.intent.port === port,
        );
      }
      if (e.payload.type === 'action.executed') return e.payload.action.port === port;
      return false;
    });
  }
  const kind = flagStr(args.flags, 'kind');
  if (kind) entries = entries.filter((e) => e.kind === kind);

  if (ctx.json) {
    out(ctx, { path: read.path, corrupt: read.corrupt, entries }, '');
    return;
  }
  const lines = [`ledger: ${read.path}`, `entries: ${String(entries.length)}  corrupt: ${String(read.corrupt.length)}`, ''];
  for (const e of entries) {
    lines.push(`  #${String(e.seq).padStart(4)} ${e.at}  ${e.kind}`);
    const detail = describeEntry(e);
    if (detail) lines.push(`         ${detail}`);
  }
  if (read.corrupt.length > 0) {
    lines.push('', `  ${String(read.corrupt.length)} corrupt line(s) tolerated:`);
    for (const c of read.corrupt) lines.push(`    line ${String(c.line)}: ${c.reason}`);
  }
  out(ctx, '', lines.join('\n'));
}

function describeEntry(e: LedgerEntry): string {
  switch (e.payload.type) {
    case 'intent.reserved': {
      const i = e.payload.intent;
      return `port ${String(i.port)} project=${i.project} why="${i.why}" ttl=${i.ttlMs === null ? 'none' : String(i.ttlMs)} by=${i.createdBy}`;
    }
    case 'intent.released':
      return `intent ${e.payload.intentId} released`;
    case 'claim.declared':
      return `${e.payload.claim.project} claims ${e.payload.claim.ports.join(',')}`;
    case 'action.executed': {
      const a = e.payload.action;
      return `${a.type} ${a.result}${a.dryRun ? ' (dry-run)' : ''}: ${a.detail}`;
    }
    case 'event.drift':
      return `${e.payload.drift.kind} on port ${String(e.payload.drift.port)}: ${e.payload.drift.detail}`;
    case 'meta':
      return e.payload.message;
  }
}

async function cmdReserve(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const port = flagInt(args.flags, 'port') ?? Number.parseInt(args.positional[0] ?? '', 10);
  const project = flagStr(args.flags, 'project');
  const why = flagStr(args.flags, 'why');
  const ttl = flagStr(args.flags, 'ttl');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`reserve requires a valid port (got ${args.positional[0] ?? flagStr(args.flags, 'port') ?? 'none'})`, ctx.json);
  }
  if (!project) fail('reserve requires --project', ctx.json);
  if (!why) fail('reserve requires --why (the intent)', ctx.json);
  const ttlMs = ttl === undefined ? null : parseTtl(ttl);
  if (ttl !== undefined && ttlMs === null) fail(`invalid --ttl "${ttl}" (e.g. 8h, 30m, 45s, 1d)`, ctx.json);
  try {
    const intent = reserveIntent(ctx.ledger, {
      port,
      project,
      why,
      ttlMs,
      createdBy: ctx.actor,
    });
    out(
      ctx,
      intent,
      `reserved port ${String(intent.port)} for ${intent.project} — "${intent.why}" (id ${intent.id})`,
    );
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), ctx.json);
  }
}

/** Parse "8h", "30m", "45s", "1d", or a bare number of seconds. */
function parseTtl(ttl: string): number | null {
  const m = /^(\d+)(ms|s|m|h|d)?$/.exec(ttl.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1] ?? '0', 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  switch (m[2]) {
    case 'ms': return n;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
    case 'd': return n * 86_400_000;
    default: return n * 1000;
  }
}

async function cmdRelease(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const id = flagStr(args.flags, 'id') ?? args.positional[0];
  if (!id) fail('release requires an intent id (positional or --id)', ctx.json);
  // Route through executeAction so the release is recorded in the audit
  // trail and can be reversed with `undo`.
  const action = await executeAction(
    'release',
    { intentId: id },
    { ledger: ctx.ledger, actor: ctx.actor },
  );
  if (action.result === 'error') {
    fail(action.detail, ctx.json);
  }
  out(ctx, action, `${action.result}: ${action.detail}`);
}

async function cmdConflicts(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const result = await runScan(ctx);
  out(ctx, result.conflicts, formatConflicts(result.conflicts));
}

function formatConflicts(conflicts: readonly Conflict[]): string {
  if (conflicts.length === 0) return 'no conflicts detected';
  const lines = [`${String(conflicts.length)} conflict(s):`, ''];
  for (const c of conflicts) {
    lines.push(
      `  port ${String(c.port)}  [${c.kind}]` +
        (c.suggestedWinner ? `  winner: ${c.suggestedWinner}` : '') +
        (c.suggestedPort ? `  next free: ${String(c.suggestedPort)}` : ''),
    );
    for (const claim of c.claimants) {
      lines.push(`    claim: ${claim.project} by ${claim.owner} (${claim.source})`);
    }
  }
  return lines.join('\n');
}

async function cmdKill(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const port = flagInt(args.flags, 'port') ?? Number.parseInt(args.positional[0] ?? '', 10);
  const pid = flagInt(args.flags, 'pid');
  const dryRun = hasFlag(args.flags, 'dry-run');
  if (!Number.isInteger(port) && pid === undefined) {
    fail('kill requires a port or --pid', ctx.json);
  }
  let listeners: Listener[] = [];
  if (pid === undefined) {
    try {
      listeners = await ctx.driver.scan();
    } catch (err) {
      fail(driverErrorMessage(err), ctx.json);
    }
  }
  if (dryRun) {
    const target = listeners.find((l) => l.port === port);
    const detail = target
      ? `would kill pid ${String(target.pid)} (${target.process?.name ?? 'unknown'}) on port ${String(port)}`
      : `no listener on port ${String(port)} — nothing to kill`;
    out(ctx, { dryRun: true, port: port ?? null, detail }, detail);
    return;
  }
  const action = await executeAction(
    'kill',
    { pid, port: Number.isInteger(port) ? port : undefined, listeners },
    {
      ledger: ctx.ledger,
      actor: ctx.actor,
      listProcesses: defaultProcessLister(),
      // Never signal ourselves or our ancestors: if the listener happens to
      // be an ancestor of this CLI process, the tree walk would otherwise
      // SIGTERM the CLI mid-flight.
      excludePids: selfAndAncestors(),
    },
  );
  out(ctx, action, `${action.result}: ${action.detail}`);
  if (action.result === 'error') process.exit(1);
}

/**
 * This process's pid plus every ancestor pid, read from the process table.
 * Used to protect the CLI from killing itself during a tree walk.
 */
function selfAndAncestors(): number[] {
  const chain: number[] = [process.pid];
  try {
    const table = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
    const parentOf = new Map<number, number>();
    for (const line of table.split('\n')) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 2) continue;
      const pid = Number.parseInt(cols[0] ?? '', 10);
      const ppid = Number.parseInt(cols[1] ?? '', 10);
      if (Number.isInteger(pid) && Number.isInteger(ppid)) parentOf.set(pid, ppid);
    }
    let cur = process.pid;
    const seen = new Set<number>([cur]);
    for (;;) {
      const parent = parentOf.get(cur);
      if (parent === undefined || seen.has(parent)) break;
      seen.add(parent);
      chain.push(parent);
      cur = parent;
    }
  } catch {
    // ps unavailable: at least protect ourselves.
  }
  return chain;
}

async function cmdReassign(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const port = flagInt(args.flags, 'port') ?? Number.parseInt(args.positional[0] ?? '', 10);
  const configFile = flagStr(args.flags, 'config') ?? flagStr(args.flags, 'file');
  const rangeStart = flagInt(args.flags, 'range-start') ?? 3000;
  const rangeEnd = flagInt(args.flags, 'range-end') ?? 3099;
  const dryRun = hasFlag(args.flags, 'dry-run');
  if (!Number.isInteger(port)) fail('reassign requires a port', ctx.json);
  if (!configFile) fail('reassign requires --config <file>', ctx.json);
  const action = await executeAction(
    'reassign',
    {
      port,
      configFile,
      rangeStart,
      rangeEnd,
      dryRun,
    },
    { ledger: ctx.ledger, actor: ctx.actor },
  );
  out(ctx, action, `${action.result}: ${action.detail}`);
  if (action.result === 'error') process.exit(1);
}

async function cmdHistory(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const port = flagInt(args.flags, 'port') ?? Number.parseInt(args.positional[0] ?? '', 10);
  const since = flagStr(args.flags, 'since');
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const read = ctx.ledger.read();

  // Build per-project time-on-port from intent lifecycle events.
  interface Holding { project: string; intentId: string; start: number; end: number; why: string }
  const holdings: Holding[] = [];
  const open = new Map<string, { project: string; start: number; why: string }>();
  for (const e of read.entries) {
    if (e.payload.type === 'intent.reserved') {
      const i = e.payload.intent;
      if (port !== undefined && i.port !== port) continue;
      open.set(i.id, { project: i.project, start: Date.parse(i.createdAt), why: i.why });
    } else if (e.payload.type === 'intent.released') {
      const o = open.get(e.payload.intentId);
      if (o) {
        holdings.push({ ...o, intentId: e.payload.intentId, end: Date.parse(e.payload.releasedAt) });
        open.delete(e.payload.intentId);
      }
    }
  }
  const now = Date.now();
  for (const o of open.values()) {
    holdings.push({ ...o, intentId: '(active)', end: now });
  }
  const filtered = Number.isNaN(sinceMs)
    ? holdings
    : holdings.filter((h) => h.end >= sinceMs);

  const byProject = new Map<string, { ms: number; intents: number }>();
  for (const h of filtered) {
    const cur = byProject.get(h.project) ?? { ms: 0, intents: 0 };
    cur.ms += Math.max(0, h.end - h.start);
    cur.intents += 1;
    byProject.set(h.project, cur);
  }
  const summary = [...byProject.entries()]
    .map(([project, v]) => ({ project, msOnPort: v.ms, intents: v.intents }))
    .sort((a, b) => b.msOnPort - a.msOnPort);

  if (ctx.json) {
    out(ctx, { port: port ?? null, since: since ?? null, holdings: filtered, byProject: summary }, '');
    return;
  }
  const lines = [
    port !== undefined ? `history for port ${String(port)}:` : 'history (all ports):',
    '',
  ];
  if (summary.length === 0) {
    lines.push('  no recorded intent history');
  }
  for (const s of summary) {
    lines.push(`  ${s.project.padEnd(20)} ${formatDuration(s.msOnPort).padEnd(12)} ${String(s.intents)} intent(s)`);
  }
  out(ctx, '', lines.join('\n'));
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m${String(s % 60)}s`;
  const h = Math.floor(m / 60);
  return `${String(h)}h${String(m % 60)}m`;
}

async function cmdUndo(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const actionId = flagStr(args.flags, 'id');
  const action = await executeAction(
    'undo',
    actionId ? { actionId } : {},
    { ledger: ctx.ledger, actor: ctx.actor },
  );
  out(ctx, action, `${action.result}: ${action.detail}`);
  if (action.result === 'error') process.exit(1);
}

async function cmdWatch(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const intervalMs = (flagInt(args.flags, 'interval') ?? 5) * 1000;
  // --once may be stored as boolean true or as a string value.
  const onceFlag = args.flags.get('once');
  const iterations = onceFlag !== undefined ? 1 : Infinity;
  let previous = new Set<number>();
  let round = 0;
  for (;;) {
    round++;
    let listeners: Listener[];
    try {
      listeners = await ctx.driver.scan();
    } catch (err) {
      fail(driverErrorMessage(err), ctx.json);
      return;
    }
    const current = new Set(listeners.map((l) => l.port));
    const intents = ctx.ledger.activeIntents();
    const intentPorts = new Set(intents.map((i) => i.port));

    for (const port of current) {
      if (!previous.has(port) && !intentPorts.has(port)) {
        const l = listeners.find((x) => x.port === port);
        ctx.ledger.append({
          type: 'event.drift',
          drift: {
            kind: 'new-squatter',
            port,
            detail: `new listener pid ${String(l?.pid ?? '?')} (${l?.process?.name ?? 'unknown'}) with no intent`,
            at: new Date().toISOString(),
          },
        });
        if (!ctx.json) process.stdout.write(`[drift] new squatter on port ${String(port)}\n`);
      }
    }
    for (const intent of intents) {
      if (!current.has(intent.port)) {
        // claimed-idle is normal; only flag when it was previously alive
        if (previous.has(intent.port)) {
          ctx.ledger.append({
            type: 'event.drift',
            drift: {
              kind: 'listener-gone',
              port: intent.port,
              detail: `listener gone on reserved port ${String(intent.port)} (${intent.project})`,
              at: new Date().toISOString(),
            },
          });
          if (!ctx.json) process.stdout.write(`[drift] listener gone on reserved port ${String(intent.port)}\n`);
        }
      }
    }
    previous = current;
    if (round >= iterations) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (ctx.json) out(ctx, { watchedRounds: round }, '');
}

function driverErrorMessage(err: unknown): string {
  if (err instanceof UnsupportedDriverError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Usage & dispatch
// ---------------------------------------------------------------------------

const USAGE = `portledger ${version} — local-first port ledger

Usage: portledger <command> [options]

Commands:
  scan                          snapshot every listener, attributed and triaged
  ledger                        show the intent/audit ledger
  reserve <port>                record an intent: --project --why [--ttl 8h]
  release <id>                  release an intent by id
  conflicts                     detect collisions, squatters, zombies
  kill <port>                   kill the listener on a port (--pid, --dry-run)
  reassign <port>               find a free port and rewrite --config <file>
  history [port]                per-project time-on-port (--since <iso-date>)
  watch                         poll for drift (--interval <sec>, --once)
  undo                          reverse the last release
  serve                         localhost HTTP API for the dashboard (--port)

Global flags:
  --json                        machine-readable output (every command)
  --ledger-dir <dir>            ledger directory (default ~/.portledger)
  --version, -v                 print version
`;

// ---------------------------------------------------------------------------
// serve — localhost HTTP API (thin adapter over @portledger/core/server)
// ---------------------------------------------------------------------------

async function cmdServe(ctx: CliContext, args: ParsedArgs): Promise<void> {
  const port = flagInt(args.flags, 'port') ?? 3123;
  const api = createApiServer({
    ledger: ctx.ledger,
    driver: ctx.driver,
    actor: ctx.actor,
    // Never let an API-issued kill signal the CLI/server process or its
    // ancestors.
    excludePids: ancestorPids(process.pid),
  });
  const bound = await api.listen(port, '127.0.0.1');
  out(
    ctx,
    { url: `http://127.0.0.1:${String(bound)}`, confirmToken: api.confirmToken },
    `PortLedger API listening on http://127.0.0.1:${String(bound)}\nconfirm token: ${api.confirmToken}`,
  );
  const shutdown = (): void => {
    void api.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

/** The pid plus every ancestor pid (for excludePids safety). */
function ancestorPids(startPid: number): number[] {
  const pids: number[] = [startPid];
  let current = startPid;
  for (let depth = 0; depth < 32; depth++) {
    let ppid = 0;
    try {
      const stat = execFileSync('ps', ['-o', 'ppid=', '-p', String(current)], {
        encoding: 'utf8',
      });
      ppid = Number.parseInt(stat.trim(), 10);
    } catch {
      break;
    }
    if (!Number.isInteger(ppid) || ppid <= 1 || pids.includes(ppid)) break;
    pids.push(ppid);
    current = ppid;
  }
  return pids;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === '' || args.command === 'help' || hasFlag(args.flags, 'help')) {
    process.stdout.write(USAGE);
    return;
  }
  if (args.command === 'version' || hasFlag(args.flags, 'version')) {
    process.stdout.write(version + '\n');
    return;
  }
  const ctx = makeContext(args.flags);
  switch (args.command) {
    case 'scan': await cmdScan(ctx, args); break;
    case 'ledger': await cmdLedger(ctx, args); break;
    case 'reserve': await cmdReserve(ctx, args); break;
    case 'release': await cmdRelease(ctx, args); break;
    case 'conflicts': await cmdConflicts(ctx, args); break;
    case 'kill': await cmdKill(ctx, args); break;
    case 'reassign': await cmdReassign(ctx, args); break;
    case 'history': await cmdHistory(ctx, args); break;
    case 'watch': await cmdWatch(ctx, args); break;
    case 'undo': await cmdUndo(ctx, args); break;
    case 'serve': await cmdServe(ctx, args); break;
    default:
      fail(`unknown command "${args.command}" — try "portledger help"`, ctx.json);
  }
}

main().catch((err) => {
  process.stderr.write(`portledger: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});