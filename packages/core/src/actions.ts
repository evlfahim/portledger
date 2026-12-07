/**
 * Action executor: the "end in an action" half of PortLedger.
 *
 * - kill:     process-tree walk + SIGTERM -> SIGKILL escalation with timeout
 * - reassign: scan a port range for the next free port and rewrite a target
 *             config file (.env etc.) with a `.bak` backup, behind --dry-run
 * - release:  release an intent via the intent engine
 * - undo:     reverse the last release by re-reserving its intent
 *
 * Every executed (or dry-run) action is appended to the ledger as an
 * `action.executed` event, forming the audit trail.
 *
 * Process listing is injectable (ProcessLister) so tests never depend on a
 * specific OS tool; the default is POSIX `ps -eo pid=,ppid=` (PowerShell on
 * Windows). Port checks use real TCP binds, so no scanner driver is needed.
 */
import { spawn, execFile } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import type { Action, ActionType, Clock, Listener } from './types';
import { systemClock } from './types';
import type { JsonlLedger } from './ledger';
import { release as releaseIntent } from './intent';

const execFileAsync = promisify(execFile);

/** A minimal process-table row: pid and its parent. */
export interface ProcessRow {
  pid: number;
  ppid: number;
}

/** Injectable process-table source (defaults to `ps` on POSIX, PS on Windows). */
export type ProcessLister = () => Promise<ProcessRow[]>;

/** Default POSIX process lister via `ps -eo pid=,ppid=`. */
export const posixProcessLister: ProcessLister = async () => {
  if (process.platform === 'win32') {
    throw new Error(
      'posixProcessLister is not available on Windows; use windowsProcessLister',
    );
  }
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=']);
  const rows: ProcessRow[] = [];
  for (const line of stdout.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 2) continue;
    const pid = Number.parseInt(cols[0] ?? '', 10);
    const ppid = Number.parseInt(cols[1] ?? '', 10);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) {
      rows.push({ pid, ppid });
    }
  }
  return rows;
};

/** Windows process lister via PowerShell Get-CimInstance. */
export const windowsProcessLister: ProcessLister = async () => {
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
  ]);
  const parsed: unknown = JSON.parse(stdout);
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const out: ProcessRow[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    const pid = Number(row['ProcessId']);
    const ppid = Number(row['ParentProcessId']);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) {
      out.push({ pid, ppid });
    }
  }
  return out;
};

/** Pick the process lister matching the host OS. */
export function defaultProcessLister(): ProcessLister {
  return process.platform === 'win32' ? windowsProcessLister : posixProcessLister;
}

/**
 * Walk the process tree rooted at `rootPid` (inclusive) using a process
 * table. Returns the pids to signal, ordered leaves-first so children die
 * before their parents.
 */
export function collectProcessTree(
  rootPid: number,
  table: readonly ProcessRow[],
): number[] {
  const childrenOf = new Map<number, number[]>();
  for (const row of table) {
    const list = childrenOf.get(row.ppid);
    if (list) list.push(row.pid);
    else childrenOf.set(row.ppid, [row.pid]);
  }
  const ordered: number[] = [];
  const seen = new Set<number>();
  const visit = (pid: number): void => {
    if (seen.has(pid)) return; // cycle guard
    seen.add(pid);
    for (const child of childrenOf.get(pid) ?? []) visit(child);
    ordered.push(pid); // post-order: leaves first
  };
  visit(rootPid);
  return ordered;
}

/**
 * True when a pid exists (signal 0 probe).
 *
 * Note: a pid we spawned stays a zombie until reaped, and signal 0 succeeds
 * on zombies — so callers that spawn children must also reap them (or pass
 * `isAlive`) or the probe will report the dead child as alive forever.
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface KillOptions {
  /** Grace period after SIGTERM before escalating to SIGKILL. Default 3000ms. */
  graceMs?: number;
  /** How long to wait for SIGKILL to take effect. Default 2000ms. */
  forceWaitMs?: number;
  /** Injectable process lister; default matches the host OS. */
  listProcesses?: ProcessLister;
  /** Poll interval while waiting for exit. Default 50ms. */
  pollMs?: number;
  /**
   * Liveness probe override. Tests that spawn children should supply one
   * that also reaps them, since signal 0 succeeds on unreaped zombies.
   */
  isAlive?: (pid: number) => boolean;
  /**
   * Pids that must never be signalled (e.g. the caller's own process and
   * its ancestors). They are filtered out of the process tree before any
   * signal is sent, so a CLI can safely kill a listener that happens to be
   * an ancestor of itself without self-terminating.
   */
  excludePids?: readonly number[];
}

export interface KillResult {
  /** Pids that were signalled, in signal order. */
  killed: number[];
  /** True when SIGTERM was not enough and SIGKILL was required. */
  escalated: boolean;
  /** True when the root pid is gone after the escalation window. */
  gone: boolean;
}

/**
 * Kill a process tree: SIGTERM every member (leaves first), wait `graceMs`
 * for the root to exit, then SIGKILL any survivors and wait `forceWaitMs`.
 */
export async function killProcessTree(
  rootPid: number,
  options: KillOptions = {},
): Promise<KillResult> {
  const graceMs = options.graceMs ?? 3000;
  const forceWaitMs = options.forceWaitMs ?? 2000;
  const pollMs = options.pollMs ?? 50;
  const listProcesses = options.listProcesses ?? defaultProcessLister();
  const isAlive = options.isAlive ?? pidAlive;

  const table = await listProcesses();
  const tree = collectProcessTree(rootPid, table);
  const excluded = new Set(options.excludePids ?? []);
  const targets = tree.filter((pid) => !excluded.has(pid));

  for (const pid of targets) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      // ESRCH: already gone — fine. Anything else: skip this pid.
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isAlive(rootPid)) {
      return { killed: targets, escalated: false, gone: true };
    }
    await sleep(pollMs);
  }

  // Escalate: SIGKILL every survivor.
  const survivors = targets.filter((pid) => isAlive(pid));
  for (const pid of survivors) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  const forceDeadline = Date.now() + forceWaitMs;
  while (Date.now() < forceDeadline) {
    if (!isAlive(rootPid)) {
      return { killed: targets, escalated: true, gone: true };
    }
    await sleep(pollMs);
  }
  return { killed: targets, escalated: true, gone: !isAlive(rootPid) };
}

/** True when nothing is listening on `host:port` (real TCP bind probe). */
export async function isPortFree(
  port: number,
  host = '127.0.0.1',
): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

/**
 * Scan a port range [start, end] and return the first free port, or null
 * when the whole range is occupied.
 */
export async function findFreePort(
  start: number,
  end: number,
  host = '127.0.0.1',
): Promise<number | null> {
  for (let port = start; port <= end; port++) {
    if (await isPortFree(port, host)) return port;
  }
  return null;
}

export interface RewriteOptions {
  /** When true, compute everything but touch no files. Default false. */
  dryRun?: boolean;
  /** Backup suffix. Default ".bak". */
  backupSuffix?: string;
}

export interface RewriteResult {
  /** Path of the config file. */
  configFile: string;
  /** Path of the backup file (null on dry-run). */
  backupPath: string | null;
  /** Old port replaced. */
  fromPort: number;
  /** New port written. */
  toPort: number;
  /** Full rewritten content (also what was written to disk). */
  content: string;
  /** Number of replacements made. */
  replacements: number;
  dryRun: boolean;
}

/**
 * Rewrite a config file (e.g. `.env`) replacing every standalone occurrence
 * of `fromPort` with `toPort`. A `.bak` copy of the original is written
 * before the first modification. Dry-run touches nothing.
 */
export async function rewriteConfigFile(
  configFile: string,
  fromPort: number,
  toPort: number,
  options: RewriteOptions = {},
): Promise<RewriteResult> {
  const dryRun = options.dryRun ?? false;
  const backupSuffix = options.backupSuffix ?? '.bak';
  if (!existsSync(configFile)) {
    throw new Error(`Config file not found: ${configFile}`);
  }
  const original = readFileSync(configFile, 'utf8');
  // Word-boundary replacement so PORT=3000 matches but PORT=30000 does not.
  const pattern = new RegExp(`\\b${fromPort}\\b`, 'g');
  const replacements = (original.match(pattern) ?? []).length;
  const content = original.replace(pattern, String(toPort));

  let backupPath: string | null = null;
  if (!dryRun) {
    backupPath = `${configFile}${backupSuffix}`;
    copyFileSync(configFile, backupPath);
    writeFileSync(configFile, content, 'utf8');
  }
  return {
    configFile,
    backupPath,
    fromPort,
    toPort,
    content,
    replacements,
    dryRun,
  };
}

/**
 * Parameters accepted by executeAction. Fields are optional per action type
 * and validated inside executeAction (kill needs pid or port+listeners,
 * reassign needs port+configFile, release needs intentId, undo needs none).
 */
export interface ActionParams {
  /** kill: explicit pid to kill (tree walk from this pid). */
  pid?: number;
  /** kill: port whose listener should be killed; resolved via `listeners`. */
  port?: number;
  /** kill: listener snapshot used to resolve `port` to a pid. */
  listeners?: readonly Listener[];
  /** reassign: config file to rewrite (e.g. .env, vite.config.ts). */
  configFile?: string;
  /** reassign: range to scan for the next free port. Default 3000-3099. */
  rangeStart?: number;
  rangeEnd?: number;
  /** Bind host for port probes. Default 127.0.0.1. */
  host?: string;
  /** release: intent to release. */
  intentId?: string;
  /** undo: explicit action id to undo; defaults to the most recent action. */
  actionId?: string;
  /** reassign: dry-run — compute everything, touch no files. */
  dryRun?: boolean;
}

export interface ActionExecutorOptions {
  /** Ledger to append the audit entry to. Required for executeAction. */
  ledger?: JsonlLedger;
  /** Who performed the action. Default "unknown". */
  actor?: string;
  clock?: Clock;
  listProcesses?: ProcessLister;
  /** Default bind host for port probes. Default "127.0.0.1". */
  host?: string;
  /** Pids never to signal during kill (e.g. the caller's own ancestors). */
  excludePids?: readonly number[];
}

/**
 * Execute one action, record it in the audit trail, and return the Action.
 *
 * - kill:     resolves pid (explicit or via listeners+port), kills the tree
 *             with SIGTERM -> SIGKILL escalation.
 * - reassign: finds the next free port in the range, rewrites the config
 *             file with a .bak backup (dry-run supported).
 * - release:  releases an intent.
 * - undo:     reverses the most recent release by re-reserving its intent.
 */
export async function executeAction(
  type: ActionType,
  params: ActionParams,
  options: ActionExecutorOptions = {},
): Promise<Action> {
  const clock = options.clock ?? systemClock;
  const actor = options.actor ?? 'unknown';
  const host = options.host ?? '127.0.0.1';
  const at = new Date(clock.now()).toISOString();
  const id = `act-${clock.now()}-${Math.floor(Math.random() * 1e6)}`;

  const record = (
    result: Action['result'],
    detail: string,
    port: number | null,
    project: string | null,
    dryRun: boolean,
  ): Action => {
    const action: Action = {
      id,
      type,
      port,
      project,
      dryRun,
      at,
      actor,
      result,
      detail,
    };
    options.ledger?.append({ type: 'action.executed', action });
    return action;
  };

  try {
    switch (type) {
      case 'kill': {
        let pid = params.pid;
        if (pid === undefined) {
          if (params.port === undefined) {
            throw new Error('kill requires either a pid or a port');
          }
          const listener = params.listeners?.find(
            (l) => l.port === params.port,
          );
          if (!listener) {
            throw new Error(
              `No listener found on port ${String(params.port)} in the provided snapshot`,
            );
          }
          pid = listener.pid;
        }
        const kill = await killProcessTree(pid, {
          listProcesses: options.listProcesses,
          excludePids: options.excludePids,
        });
        return kill.gone
          ? record(
              'ok',
              `killed pid ${String(pid)} (tree: ${kill.killed.join(',')})` +
                (kill.escalated ? ' [SIGKILL escalation]' : ''),
              params.port ?? null,
              null,
              false,
            )
          : record(
              'error',
              `pid ${String(pid)} survived SIGTERM+SIGKILL`,
              params.port ?? null,
              null,
              false,
            );
      }
      case 'reassign': {
        const dryRun = params.dryRun ?? false;
        if (params.port === undefined || params.configFile === undefined) {
          throw new Error('reassign requires port and configFile');
        }
        const start = params.rangeStart ?? 3000;
        const end = params.rangeEnd ?? 3099;
        const free = await findFreePort(start, end, host);
        if (free === null) {
          return record(
            'error',
            `no free port in range ${String(start)}-${String(end)}`,
            params.port,
            null,
            dryRun,
          );
        }
        const rewrite = await rewriteConfigFile(
          params.configFile,
          params.port,
          free,
          { dryRun },
        );
        return record(
          'ok',
          (dryRun ? 'would reassign ' : 'reassigned ') +
            `port ${String(params.port)} -> ${String(free)} in ${params.configFile}` +
            (dryRun
              ? ' (dry-run, no files touched)'
              : `; backup at ${rewrite.backupPath ?? 'none'}`) +
            `; ${String(rewrite.replacements)} replacement(s)`,
          params.port,
          null,
          dryRun,
        );
      }
      case 'release': {
        if (!options.ledger) {
          throw new Error('release requires a ledger');
        }
        if (params.intentId === undefined) {
          throw new Error('release requires an intentId');
        }
        const released = releaseIntent(options.ledger, params.intentId);
        return released === null
          ? record(
              'error',
              `unknown or already-released intent ${params.intentId}`,
              null,
              null,
              false,
            )
          : record(
              'ok',
              `released intent ${params.intentId} (${released.project}, port ${String(released.port)})`,
              released.port,
              released.project,
              false,
            );
      }
      case 'undo': {
        if (!options.ledger) {
          throw new Error('undo requires a ledger');
        }
        const entries = options.ledger.read().entries;
        const actions: Action[] = [];
        for (const entry of entries) {
          if (entry.payload.type === 'action.executed') {
            actions.push(entry.payload.action);
          }
        }
        // Without an explicit id, undo targets the most recent *release*
        // action — kills and reassigns are not reversible by re-reserving.
        const releases = actions.filter((a) => a.type === 'release');
        const target =
          params.actionId !== undefined
            ? actions.find((a) => a.id === params.actionId)
            : releases[releases.length - 1];
        if (!target) {
          return record(
            'error',
            params.actionId !== undefined
              ? `unknown action ${params.actionId}`
              : 'no release actions to undo',
            null,
            null,
            false,
          );
        }
        if (target.type !== 'release') {
          return record(
            'error',
            `undo currently supports release actions only (got ${target.type})`,
            target.port,
            target.project,
            false,
          );
        }
        // detail format: "released intent <id> (<project>, port <port>)"
        const m = /released intent (\S+) \(([^,]+), port (\d+)\)/.exec(
          target.detail,
        );
        if (!m) {
          return record(
            'error',
            `cannot parse release detail for undo: ${target.detail}`,
            target.port,
            target.project,
            false,
          );
        }
        const [, intentId, project, portStr] = m;
        // Restore the original reservation verbatim (why, ttl, author) so the
        // undo truly reverses the release rather than minting a new intent.
        const original = findIntent(options.ledger, intentId ?? '');
        const restored = options.ledger.reserveIntent({
          port: Number.parseInt(portStr ?? '0', 10),
          project: project ?? '',
          why: original?.why ?? 'restored by undo',
          ttlMs: original?.ttlMs ?? null,
          createdBy: original?.createdBy ?? actor,
        });
        return restored.payload.type === 'intent.reserved'
          ? record(
              'ok',
              `undid release of ${intentId}: re-reserved as ${restored.payload.intent.id}`,
              restored.payload.intent.port,
              restored.payload.intent.project,
              false,
            )
          : record('error', 'ledger failed to record the undo', null, null, false);
      }
      default: {
        const exhaustive: never = type;
        return record('error', `unknown action type ${String(exhaustive)}`, null, null, false);
      }
    }
  } catch (err) {
    return record(
      'error',
      err instanceof Error ? err.message : String(err),
      params.port ?? null,
      null,
      params.dryRun ?? false,
    );
  }
}

/**
 * Look up an intent (any status) by id from the ledger event stream.
 */
function findIntent(ledger: JsonlLedger, intentId: string) {
  for (const entry of ledger.read().entries) {
    if (
      entry.payload.type === 'intent.reserved' &&
      entry.payload.intent.id === intentId
    ) {
      return entry.payload.intent;
    }
  }
  return null;
}

/**
 * Spawn a dummy child process for tests. The returned object reaps the
 * child on exit (so signal-0 liveness probes don't see a zombie) and
 * exposes an `exited` promise.
 */
export function spawnDummyProcess(
  script: string,
  options: { stdio?: 'ignore' | 'pipe' } = {},
): {
  pid: number;
  exited: Promise<void>;
  kill: () => void;
  stdout: NodeJS.ReadableStream | null;
} {
  const child = spawn(process.execPath, ['-e', script], {
    stdio: options.stdio ?? 'ignore',
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
  });
  return {
    pid: child.pid as number,
    exited,
    stdout: child.stdout,
    kill: () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    },
  };
}

/** Convenience re-export so adapters can spawn dummy servers in tests. */
export function spawnDetached(command: string, args: readonly string[]): ReturnType<typeof spawn> {
  return spawn(command, args as string[], { stdio: ['ignore', 'pipe', 'pipe'] });
}