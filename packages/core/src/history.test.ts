import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:net';
import { JsonlLedger } from './ledger';
import { reserve, release } from './intent';
import { executeAction } from './actions';
import {
  projectHistory,
  portHistory,
  queryHoldings,
  type Holding,
} from './history';

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Start a real TCP server on an ephemeral port; returns the port. */
function listenReal(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      const addr = server.address();
      const port =
        typeof addr === 'object' && addr !== null ? addr.port : 0;
      resolve({ server, port });
    });
  });
}

afterEach(async () => {
  for (const server of servers) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Fake clock we can advance between ledger writes. */
function fakeClock(startMs: number) {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const T0 = Date.parse('2026-12-01T00:00:00Z');

describe('history: per-project time-on-port', () => {
  it('sums held time per project across a date range', () => {
    const dir = makeTempDir('pl-hist-');
    const clock = fakeClock(T0);
    const ledger = new JsonlLedger({ dir, now: clock.now });

    // api holds 3000 for 2h, then releases.
    const api = reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    clock.advance(2 * 60 * 60 * 1000);
    release(ledger, api.id);

    // web holds 5173 for 30m and is still active at query time.
    reserve(ledger, {
      port: 5173,
      project: 'web',
      why: 'vite',
      ttlMs: null,
      createdBy: 'bob',
    });
    clock.advance(30 * 60 * 1000);

    const summary = projectHistory(ledger, { clock });
    expect(summary).toHaveLength(2);
    // api held the longest (2h), web is still held (30m so far).
    expect(summary[0]?.project).toBe('api');
    expect(summary[0]?.msOnPort).toBe(2 * 60 * 60 * 1000);
    expect(summary[0]?.intents).toBe(1);
    expect(summary[1]?.project).toBe('web');
    expect(summary[1]?.msOnPort).toBe(30 * 60 * 1000);
  });

  it('clips holdings to the [since, until] window', () => {
    const dir = makeTempDir('pl-hist-clip-');
    const clock = fakeClock(T0);
    const ledger = new JsonlLedger({ dir, now: clock.now });

    // api holds from T0 for 10h, released at T0+10h.
    const api = reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    clock.advance(10 * 60 * 60 * 1000);
    release(ledger, api.id);

    // Query only the middle 2h of the holding.
    const summary = projectHistory(ledger, {
      clock,
      sinceMs: T0 + 2 * 60 * 60 * 1000,
      untilMs: T0 + 4 * 60 * 60 * 1000,
    });
    expect(summary).toHaveLength(1);
    expect(summary[0]?.msOnPort).toBe(2 * 60 * 60 * 1000);
  });

  it('excludes projects with no overlap with the window', () => {
    const dir = makeTempDir('pl-hist-out-');
    const clock = fakeClock(T0);
    const ledger = new JsonlLedger({ dir, now: clock.now });

    const api = reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    clock.advance(60 * 1000);
    release(ledger, api.id);

    // Window entirely after the holding ended.
    const summary = projectHistory(ledger, {
      clock,
      sinceMs: T0 + 10 * 60 * 1000,
    });
    expect(summary).toHaveLength(0);
  });

  it('counts TTL-expired intents as held until reservation + ttl', () => {
    const dir = makeTempDir('pl-hist-ttl-');
    const clock = fakeClock(T0);
    const ledger = new JsonlLedger({ dir, now: clock.now });

    reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'short-lived',
      ttlMs: 60 * 60 * 1000, // 1h
      createdBy: 'alice',
    });
    clock.advance(3 * 60 * 60 * 1000); // 3h later, intent long expired

    const summary = projectHistory(ledger, { clock });
    expect(summary).toHaveLength(1);
    expect(summary[0]?.msOnPort).toBe(60 * 60 * 1000);
  });

  it('portHistory answers "who held port P" with holdings + aggregate', () => {
    const dir = makeTempDir('pl-hist-port-');
    const clock = fakeClock(T0);
    const ledger = new JsonlLedger({ dir, now: clock.now });

    // alice holds 5173 for 1h, bob holds it for 2h after.
    const alice = reserve(ledger, {
      port: 5173,
      project: 'alice-api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    clock.advance(60 * 60 * 1000);
    release(ledger, alice.id);
    reserve(ledger, {
      port: 5173,
      project: 'bob-web',
      why: 'vite',
      ttlMs: null,
      createdBy: 'bob',
    });
    clock.advance(2 * 60 * 60 * 1000);

    const result = portHistory(ledger, 5173, { clock });
    expect(result.port).toBe(5173);
    expect(result.holdings).toHaveLength(2);
    // newest first
    expect(result.holdings[0]?.project).toBe('bob-web');
    expect(result.holdings[0]?.endMs).toBeNull(); // still active
    expect(result.byProject).toHaveLength(2);
    expect(result.byProject[0]?.project).toBe('bob-web');
    expect(result.byProject[0]?.msOnPort).toBe(2 * 60 * 60 * 1000);
    expect(result.byProject[1]?.project).toBe('alice-api');
    expect(result.byProject[1]?.msOnPort).toBe(60 * 60 * 1000);
  });

  it('queryHoldings filters by port and ignores other ports', () => {
    const dir = makeTempDir('pl-hist-filter-');
    const ledger = new JsonlLedger({ dir });
    reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'a',
      ttlMs: null,
      createdBy: 'x',
    });
    reserve(ledger, {
      port: 5173,
      project: 'web',
      why: 'b',
      ttlMs: null,
      createdBy: 'y',
    });
    const holdings: Holding[] = queryHoldings(ledger, { port: 5173 });
    expect(holdings).toHaveLength(1);
    expect(holdings[0]?.port).toBe(5173);
  });
});

describe('undo: round-trip reserve -> kill -> undo -> state restored', () => {
  it(
    'restores the reservation after a real server is killed',
    async () => {
    const dir = makeTempDir('pl-undo-rt-');
    const ledger = new JsonlLedger({ dir });

    // 1. Reserve an intent for a real ephemeral-port server.
    const { server, port } = await listenReal();
    const intent = reserve(ledger, {
      port,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'test',
    });
    expect(ledger.activeIntents().map((i) => i.id)).toContain(intent.id);
    // Close the in-process server; the kill test uses a child process.
    await new Promise<void>((resolve) => server.close(() => resolve()));

    // 2. Kill the real server via the action executor. The server runs in a
    //    child process so the kill is a genuine cross-process SIGTERM.
    const { spawn } = await import('node:child_process');
    const child = spawn(
      process.execPath,
      [
        '-e',
        'const net=require("net");const s=net.createServer();' +
          's.listen(' + String(port) + ', "127.0.0.1", () => {' +
          'process.stdout.write("up\\n");setInterval(()=>{},1000);});',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const childPid = child.pid as number;
    // Wait until the child reports it is listening.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('server child did not start')),
        5000,
      );
      child.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('up')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const killed = await executeAction(
      'kill',
      {
        pid: childPid,
        port,
        listeners: [
          { port, protocol: 'tcp', address: '127.0.0.1', pid: childPid, process: null },
        ],
      },
      { ledger, actor: 'test' },
    );
    expect(killed.result).toBe('ok');
    // The child is reaped by vitest's process handling; don't block on the
    // exit event (it may not fire under the test runner), just give it a
    // brief moment.
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 200);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });

    // 3. Release the intent (audited), then undo it.
    const released = await executeAction(
      'release',
      { intentId: intent.id },
      { ledger, actor: 'test' },
    );
    expect(released.result).toBe('ok');
    expect(ledger.activeIntents()).toHaveLength(0);

    const undone = await executeAction('undo', {}, { ledger, actor: 'test' });
    expect(undone.result).toBe('ok');
    expect(undone.detail).toContain('re-reserved');

    // 4. State restored: exactly one active intent, same port/project/why.
    const active = ledger.activeIntents();
    expect(active).toHaveLength(1);
    expect(active[0]?.port).toBe(port);
    expect(active[0]?.project).toBe('api');
    expect(active[0]?.why).toBe('dev server'); // original why preserved
    expect(active[0]?.createdBy).toBe('test');

    // 5. The audit trail shows the full round trip.
    const actions = ledger
      .read()
      .entries.filter((e) => e.payload.type === 'action.executed')
      .map((e) => (e.payload.type === 'action.executed' ? e.payload.action : null));
    expect(actions?.map((a) => a?.type)).toEqual(['kill', 'release', 'undo']);
    expect(actions?.[2]?.result).toBe('ok');
    },
    20000,
  );

  it('undo of a TTL intent preserves the ttl', async () => {
    const dir = makeTempDir('pl-undo-ttl-');
    const ledger = new JsonlLedger({ dir });
    const intent = reserve(ledger, {
      port: 4000,
      project: 'api',
      why: 'short-lived',
      ttlMs: 8 * 60 * 60 * 1000,
      createdBy: 'alice',
    });
    await executeAction('release', { intentId: intent.id }, { ledger });
    const undone = await executeAction('undo', {}, { ledger });
    expect(undone.result).toBe('ok');
    const active = ledger.activeIntents();
    expect(active).toHaveLength(1);
    expect(active[0]?.ttlMs).toBe(8 * 60 * 60 * 1000);
    expect(active[0]?.why).toBe('short-lived');
  });
});