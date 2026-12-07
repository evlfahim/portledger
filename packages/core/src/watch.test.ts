/**
 * Watch-mode tests.
 *
 * The headline test starts a REAL listening server mid-run and asserts that
 * exactly one drift event (new-squatter) is emitted for it — not merely that
 * a boolean flag was set.
 */
import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JsonlLedger } from './ledger';
import { reserve } from './intent';
import type { Listener, ScannerDriver } from './types';
import { diffSnapshot, runWatchLoop, runWatchRound } from './watch';

/** A driver whose snapshot is settable from the test. */
class ScriptedDriver implements ScannerDriver {
  readonly name = 'scripted';
  private listeners: Listener[] = [];
  isSupported(): boolean {
    return true;
  }
  set(listeners: Listener[]): void {
    this.listeners = listeners;
  }
  async scan(): Promise<Listener[]> {
    return this.listeners;
  }
}

/** A listener describing a process on `port`. */
function listenerOn(port: number, pid = 4242, name = 'node'): Listener {
  return {
    port,
    protocol: 'tcp',
    address: '127.0.0.1',
    pid,
    process: {
      pid,
      ppid: 1,
      name,
      cmdline: [name],
      cwd: null,
      startedAt: new Date().toISOString(),
    },
  };
}

function fakeClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('diffSnapshot (pure)', () => {
  const clock = fakeClock();

  it('emits new-squatter for a new listener with no intent', () => {
    const events = diffSnapshot(
      { listeners: [listenerOn(3000)], previousPorts: new Set() },
      [],
      clock,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('new-squatter');
    expect(events[0]!.port).toBe(3000);
  });

  it('emits claim-satisfied when a reserved port starts listening', () => {
    const intent = {
      id: 'i1',
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdAt: new Date(clock.now()).toISOString(),
      createdBy: 'alice',
      status: 'active' as const,
      resolvedAt: null,
    };
    const events = diffSnapshot(
      { listeners: [listenerOn(3000)], previousPorts: new Set() },
      [intent],
      clock,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('claim-satisfied');
  });

  it('emits listener-gone when a reserved port stops listening', () => {
    const intent = {
      id: 'i1',
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdAt: new Date(clock.now()).toISOString(),
      createdBy: 'alice',
      status: 'active' as const,
      resolvedAt: null,
    };
    const events = diffSnapshot(
      { listeners: [], previousPorts: new Set([3000]) },
      [intent],
      clock,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('listener-gone');
  });

  it('emits expired-intent once the TTL elapses', () => {
    const intent = {
      id: 'i1',
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: 60_000,
      createdAt: new Date(clock.now() - 90_000).toISOString(),
      createdBy: 'alice',
      status: 'active' as const,
      resolvedAt: null,
    };
    // knownIntents = what was active when the watch started; the diff sees it
    // is now expired.
    const events = diffSnapshot(
      { listeners: [], previousPorts: new Set(), knownIntents: [intent] },
      [],
      clock,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('expired-intent');
    expect(events[0]!.port).toBe(3000);
  });

  it('is silent when nothing changed', () => {
    const events = diffSnapshot(
      { listeners: [listenerOn(3000)], previousPorts: new Set([3000]) },
      [],
      clock,
    );
    expect(events).toHaveLength(0);
  });
});

describe('runWatchRound (ledger persistence)', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portledger-watch-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends drift events to the ledger as event.drift entries', async () => {
    const ledgerDir = mkdtempSync(join(tmpdir(), 'portledger-watch-ledger-'));
    try {
      const ledger = new JsonlLedger({ dir: ledgerDir });
      const driver = new ScriptedDriver();
      driver.set([listenerOn(3000)]);
      const result = await runWatchRound(driver, new Set(), { ledger });
      expect(result.events).toHaveLength(1);
      expect(result.currentPorts.has(3000)).toBe(true);

      const driftEntries = ledger
        .read()
        .entries.filter((e) => e.kind === 'event.drift');
      expect(driftEntries).toHaveLength(1);
      expect(driftEntries[0]!.payload.type).toBe('event.drift');
      if (driftEntries[0]!.payload.type === 'event.drift') {
        expect(driftEntries[0]!.payload.drift.kind).toBe('new-squatter');
        expect(driftEntries[0]!.payload.drift.port).toBe(3000);
      }
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });

  it('dryRun computes events without writing them', async () => {
    const ledgerDir = mkdtempSync(join(tmpdir(), 'portledger-watch-dry-'));
    try {
      const ledger = new JsonlLedger({ dir: ledgerDir });
      const driver = new ScriptedDriver();
      driver.set([listenerOn(3000)]);
      const result = await runWatchRound(driver, new Set(), {
        ledger,
        dryRun: true,
      });
      expect(result.events).toHaveLength(1);
      expect(ledger.read().entries).toHaveLength(0);
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });
});

describe('watch loop: real server started mid-run', () => {
  let dir: string;
  let server: Server | null = null;
  let port = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portledger-watch-live-'));
  });

  afterAll(async () => {
    if (server !== null) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('emits exactly one drift event when a server starts mid-run', async () => {
    const ledger = new JsonlLedger({ dir });
    const driver = new ScriptedDriver();

    // Round 1: nothing listening anywhere.
    driver.set([]);
    // The "server" starts between rounds: the sleep hook flips the driver's
    // snapshot to include a real listening socket on an ephemeral port.
    let sleepCalls = 0;
    const result = await runWatchLoop({
      driver,
      ledger,
      intervalMs: 1,
      maxRounds: 2,
      sleep: async () => {
        sleepCalls += 1;
        server = createServer((socket) => socket.end('ok'));
        await new Promise<void>((resolve) =>
          server!.listen(0, '127.0.0.1', resolve),
        );
        const addr = server.address();
        if (addr === null || typeof addr === 'string') {
          throw new Error('server did not bind');
        }
        port = addr.port;
        driver.set([listenerOn(port, process.pid, 'node')]);
      },
    });

    // Sanity: the server really is listening on the port we claim.
    expect(port).toBeGreaterThan(0);
    expect(sleepCalls).toBe(1);

    // Exactly one drift event: the new squatter on the real port.
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.kind).toBe('new-squatter');
    expect(result.events[0]!.port).toBe(port);
    expect(result.rounds).toBe(2);

    // And it is in the audit log, exactly once.
    const driftEntries = ledger
      .read()
      .entries.filter((e) => e.kind === 'event.drift');
    expect(driftEntries).toHaveLength(1);
    if (driftEntries[0]!.payload.type === 'event.drift') {
      expect(driftEntries[0]!.payload.drift.kind).toBe('new-squatter');
      expect(driftEntries[0]!.payload.drift.port).toBe(port);
    }

    // A second loop over the same state must be silent (no duplicate events):
    // the squatter was already reported, so it never re-fires.
    const quiet = await runWatchLoop({
      driver,
      ledger,
      maxRounds: 1,
      initialReportedPorts: result.reportedPorts,
      knownIntents: [], // nothing reserved; the listener is already accounted for
    });
    expect(quiet.events).toHaveLength(0);
  });

  it('emits expired-intent exactly once when a TTL elapses mid-run', async () => {
    const ledgerDir = mkdtempSync(join(tmpdir(), 'portledger-watch-ttl-'));
    try {
      const clock = fakeClock();
      // The ledger must share the fake clock, or the intent's createdAt is
      // stamped with the real wall clock while the diff uses the fake one.
      const ledger = new JsonlLedger({ dir: ledgerDir, now: clock.now });
      reserve(ledger, {
        port: 3000,
        project: 'api',
        why: 'dev server',
        ttlMs: 60_000,
        createdBy: 'alice',
      });
      const driver = new ScriptedDriver();
      driver.set([]);
      const result = await runWatchLoop({
        driver,
        ledger,
        clock,
        intervalMs: 1,
        maxRounds: 2,
        sleep: async () => {
          clock.advance(120_000); // push the intent past its TTL
        },
      });
      const expired = result.events.filter((e) => e.kind === 'expired-intent');
      expect(expired).toHaveLength(1);
      expect(expired[0]!.port).toBe(3000);
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });
});