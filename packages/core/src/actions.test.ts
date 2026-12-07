import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { JsonlLedger } from './ledger';
import {
  collectProcessTree,
  executeAction,
  findFreePort,
  isPortFree,
  killProcessTree,
  rewriteConfigFile,
  spawnDummyProcess,
  type ProcessRow,
} from './actions';

const tempDirs: string[] = [];
const dummies: Array<{ kill: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Spawn a reaping dummy child; auto-killed after each test. */
function spawnDummy(script = 'setInterval(() => {}, 1000)') {
  const dummy = spawnDummyProcess(script);
  dummies.push(dummy);
  return dummy;
}

afterEach(() => {
  for (const dummy of dummies) dummy.kill();
  dummies.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Start a real TCP server on an ephemeral port; returns the port. */
function listenEphemeral(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port =
        typeof address === 'object' && address !== null ? address.port : 0;
      resolve({
        port,
        close: () =>
          new Promise((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

describe('collectProcessTree', () => {
  it('walks descendants and orders leaves first', () => {
    const table: ProcessRow[] = [
      { pid: 1, ppid: 0 },
      { pid: 10, ppid: 1 },
      { pid: 20, ppid: 10 },
      { pid: 30, ppid: 20 },
      { pid: 40, ppid: 1 }, // unrelated sibling
    ];
    expect(collectProcessTree(10, table)).toEqual([30, 20, 10]);
  });

  it('survives cycles', () => {
    const table: ProcessRow[] = [
      { pid: 5, ppid: 6 },
      { pid: 6, ppid: 5 },
    ];
    expect(collectProcessTree(5, table)).toEqual([6, 5]);
  });

  it('returns just the root when it has no children', () => {
    expect(collectProcessTree(7, [{ pid: 7, ppid: 1 }])).toEqual([7]);
  });
});

describe('killProcessTree', () => {
  it('kills a spawned process and reports it gone', async () => {
    const dummy = spawnDummy();
    const result = await killProcessTree(dummy.pid, {
      graceMs: 2000,
      forceWaitMs: 1000,
    });
    expect(result.gone).toBe(true);
    expect(result.killed).toContain(dummy.pid);
    await dummy.exited; // reaped by the helper
  });

  it('escalates to SIGKILL for a process that ignores SIGTERM', async () => {
    // Child traps SIGTERM and refuses to die. The grace window must be long
    // enough for the node child to boot and install its handler first.
    const dummy = spawnDummy(
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)',
    );
    // Give the child time to boot and install its SIGTERM handler before
    // signalling, otherwise SIGTERM lands during boot and kills it anyway.
    await new Promise((resolve) => setTimeout(resolve, 800));
    const result = await killProcessTree(dummy.pid, {
      graceMs: 1500,
      forceWaitMs: 2000,
    });
    expect(result.escalated).toBe(true);
    expect(result.gone).toBe(true);
    await dummy.exited;
  });
});

describe('port probing', () => {
  it('detects a live listener as occupied and an unused port as free', async () => {
    const { port, close } = await listenEphemeral();
    expect(await isPortFree(port)).toBe(false);
    await close();
    expect(await isPortFree(port)).toBe(true);
  });

  it('findFreePort skips occupied ports and returns the first free one', async () => {
    const { port, close } = await listenEphemeral();
    const free = await findFreePort(port, port + 5);
    expect(free).toBe(port + 1);
    await close();
    expect(await findFreePort(port, port + 5)).toBe(port);
  });

  it('findFreePort returns null when the whole range is busy', async () => {
    const { port, close } = await listenEphemeral();
    expect(await findFreePort(port, port)).toBeNull();
    await close();
  });
});

describe('rewriteConfigFile', () => {
  it('rewrites the port and writes a .bak backup', async () => {
    const dir = makeTempDir('pl-rewrite-');
    const configFile = join(dir, '.env');
    writeFileSync(configFile, 'PORT=3000\nHOST=127.0.0.1\nBACKUP_PORT=3000\n');

    const result = await rewriteConfigFile(configFile, 3000, 3050);

    expect(result.replacements).toBe(2);
    expect(result.backupPath).toBe(`${configFile}.bak`);
    expect(existsSync(`${configFile}.bak`)).toBe(true);
    expect(readFileSync(configFile, 'utf8')).toBe(
      'PORT=3050\nHOST=127.0.0.1\nBACKUP_PORT=3050\n',
    );
    // Backup holds the original content.
    expect(readFileSync(`${configFile}.bak`, 'utf8')).toContain('PORT=3000');
  });

  it('does not match port substrings (3000 vs 30000)', async () => {
    const dir = makeTempDir('pl-rewrite-sub-');
    const configFile = join(dir, '.env');
    writeFileSync(configFile, 'A=3000\nB=30000\n');
    const result = await rewriteConfigFile(configFile, 3000, 4000);
    expect(result.replacements).toBe(1);
    expect(readFileSync(configFile, 'utf8')).toBe('A=4000\nB=30000\n');
  });

  it('dry-run touches nothing', async () => {
    const dir = makeTempDir('pl-rewrite-dry-');
    const configFile = join(dir, '.env');
    writeFileSync(configFile, 'PORT=3000\n');
    const result = await rewriteConfigFile(configFile, 3000, 4000, {
      dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(result.backupPath).toBeNull();
    expect(readFileSync(configFile, 'utf8')).toBe('PORT=3000\n');
    expect(existsSync(`${configFile}.bak`)).toBe(false);
  });

  it('throws when the config file is missing', async () => {
    const dir = makeTempDir('pl-rewrite-missing-');
    await expect(
      rewriteConfigFile(join(dir, 'nope.env'), 3000, 4000),
    ).rejects.toThrow(/not found/i);
  });
});

describe('executeAction (audit trail)', () => {
  it('kill: spawns a dummy server, kills it, port is free, audit entry recorded', async () => {
    const dir = makeTempDir('pl-kill-');
    const ledger = new JsonlLedger({ dir });

    // Real listening server in a child process; reports its port on stdout.
    const serverScript = `
      const net = require('node:net');
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        process.stdout.write(String(s.address().port) + '\\n');
        setInterval(() => {}, 1000);
      });
    `;
    const dummy = spawnDummyProcess(serverScript, { stdio: 'pipe' });
    dummies.push(dummy);
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('server did not report its port')),
        5000,
      );
      let buf = '';
      dummy.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        const p = Number.parseInt(buf.trim(), 10);
        if (Number.isInteger(p) && p > 0) {
          clearTimeout(timer);
          resolve(p);
        }
      });
    });
    expect(await isPortFree(port)).toBe(false);

    const action = await executeAction(
      'kill',
      { pid: dummy.pid, port },
      { ledger, actor: 'test' },
    );
    expect(action.result).toBe('ok');
    expect(action.type).toBe('kill');
    expect(action.detail).toContain(String(dummy.pid));

    // The port must now be free.
    await dummy.exited;
    expect(await isPortFree(port)).toBe(true);

    // Audit trail contains the action.
    const entries = ledger.read().entries;
    const recorded = entries.filter((e) => e.kind === 'action.executed');
    expect(recorded).toHaveLength(1);
    expect(
      recorded[0]?.payload.type === 'action.executed' &&
        recorded[0].payload.action.id,
    ).toBe(action.id);
  });

  it('kill: resolves pid from a listener snapshot when only a port is given', async () => {
    const dir = makeTempDir('pl-kill-port-');
    const ledger = new JsonlLedger({ dir });
    const dummy = spawnDummy();
    const { port, close } = await listenEphemeral();

    const action = await executeAction(
      'kill',
      {
        port,
        listeners: [
          {
            port,
            protocol: 'tcp',
            address: '127.0.0.1',
            pid: dummy.pid,
            process: null,
          },
        ],
      },
      { ledger, actor: 'test' },
    );
    expect(action.result).toBe('ok');
    await dummy.exited;
    await close();
  });

  it('kill: errors cleanly when no listener matches the port', async () => {
    const dir = makeTempDir('pl-kill-none-');
    const ledger = new JsonlLedger({ dir });
    const action = await executeAction('kill', { port: 1 }, { ledger });
    expect(action.result).toBe('error');
    expect(action.detail).toMatch(/no listener/i);
  });

  it('reassign: dry-run leaves files untouched; real run writes .bak', async () => {
    const dir = makeTempDir('pl-reassign-');
    const ledger = new JsonlLedger({ dir });
    const configFile = join(dir, '.env');
    writeFileSync(configFile, 'PORT=3000\n');

    const dry = await executeAction(
      'reassign',
      {
        port: 3000,
        configFile,
        rangeStart: 3000,
        rangeEnd: 3010,
        dryRun: true,
      },
      { ledger, actor: 'test' },
    );
    expect(dry.result).toBe('ok');
    expect(dry.dryRun).toBe(true);
    expect(readFileSync(configFile, 'utf8')).toBe('PORT=3000\n');
    expect(existsSync(`${configFile}.bak`)).toBe(false);

    const real = await executeAction(
      'reassign',
      { port: 3000, configFile, rangeStart: 3000, rangeEnd: 3010 },
      { ledger, actor: 'test' },
    );
    expect(real.result).toBe('ok');
    expect(existsSync(`${configFile}.bak`)).toBe(true);
    expect(readFileSync(configFile, 'utf8')).toMatch(/PORT=30\d\d/);
    expect(readFileSync(`${configFile}.bak`, 'utf8')).toBe('PORT=3000\n');
  });

  it('reassign: errors when the whole range is busy', async () => {
    const dir = makeTempDir('pl-reassign-busy-');
    const ledger = new JsonlLedger({ dir });
    const configFile = join(dir, '.env');
    writeFileSync(configFile, 'PORT=3000\n');
    const { port, close } = await listenEphemeral();

    const action = await executeAction(
      'reassign',
      { port: 3000, configFile, rangeStart: port, rangeEnd: port },
      { ledger },
    );
    expect(action.result).toBe('error');
    expect(action.detail).toMatch(/no free port/i);
    await close();
  });

  it('release + undo round-trip restores the intent', async () => {
    const dir = makeTempDir('pl-undo-');
    const ledger = new JsonlLedger({ dir });

    // Reserve an intent, then release it, then undo.
    const reserveEntry = ledger.reserveIntent({
      port: 5173,
      project: 'web',
      why: 'vite dev server',
      ttlMs: null,
      createdBy: 'test',
    });
    const intentId =
      reserveEntry.payload.type === 'intent.reserved'
        ? reserveEntry.payload.intent.id
        : '';
    expect(ledger.activeIntents().map((i) => i.id)).toContain(intentId);

    const released = await executeAction(
      'release',
      { intentId },
      { ledger, actor: 'test' },
    );
    expect(released.result).toBe('ok');
    expect(ledger.activeIntents()).toHaveLength(0);

    const undone = await executeAction('undo', {}, { ledger, actor: 'test' });
    expect(undone.result).toBe('ok');
    expect(undone.detail).toContain('re-reserved');
    const active = ledger.activeIntents();
    expect(active).toHaveLength(1);
    expect(active[0]?.port).toBe(5173);
    expect(active[0]?.project).toBe('web');
  });

  it('undo: errors when there is nothing to undo', async () => {
    const dir = makeTempDir('pl-undo-empty-');
    const ledger = new JsonlLedger({ dir });
    const action = await executeAction('undo', {}, { ledger });
    expect(action.result).toBe('error');
    expect(action.detail).toMatch(/no release actions to undo/i);
  });
});