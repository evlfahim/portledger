import { connect, createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, afterEach, describe, expect, it } from 'vitest';
import { JsonlLedger } from './ledger';
import type { Claim, Intent, Listener } from './types';
import {
  DEFAULT_ZOMBIE_AFTER_MS,
  classifyPort,
  detectConflicts,
  isIntentExpired,
  matchClaimants,
  release,
  reserve,
  triage,
  intentsForPort,
} from './intent';

/** Fixed clock we can advance from tests. */
function fakeClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
  };
}

describe('intent engine: reserve / release / TTL', () => {
  let dir: string;
  let ledger: JsonlLedger;
  const clock = fakeClock();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'portledger-intent-'));
    ledger = new JsonlLedger({ dir, now: clock.now });
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    const file = join(dir, 'ledger.jsonl');
    rmSync(file, { force: true });
    ledger = new JsonlLedger({ dir, now: clock.now });
  });

  it('reserve records an active intent with the why', () => {
    const intent = reserve(ledger, {
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: 8 * 60 * 60 * 1000,
      createdBy: 'alice',
    });
    expect(intent.status).toBe('active');
    expect(intent.port).toBe(3000);
    expect(intent.why).toBe('dev server');
    expect(ledger.activeIntents(clock.now())).toHaveLength(1);
    expect(ledger.activeIntents(clock.now())[0]?.id).toBe(intent.id);
  });

  it('reserve rejects invalid ports, empty why, and bad ttl', () => {
    expect(() =>
      reserve(ledger, { port: 0, project: 'api', why: 'x', ttlMs: null, createdBy: 'a' }),
    ).toThrow(/Invalid port/);
    expect(() =>
      reserve(ledger, { port: 3000, project: 'api', why: '  ', ttlMs: null, createdBy: 'a' }),
    ).toThrow(/why/);
    expect(() =>
      reserve(ledger, { port: 3000, project: 'api', why: 'x', ttlMs: -5, createdBy: 'a' }),
    ).toThrow(/ttlMs/);
    expect(ledger.activeIntents(clock.now())).toHaveLength(0);
  });

  it('release removes the intent from the active set', () => {
    const intent = reserve(ledger, {
      port: 5173,
      project: 'web',
      why: 'vite dev',
      ttlMs: null,
      createdBy: 'bob',
    });
    const released = release(ledger, intent.id);
    expect(released?.status).toBe('released');
    expect(ledger.activeIntents(clock.now())).toHaveLength(0);
    // releasing again is a no-op
    expect(release(ledger, intent.id)).toBeNull();
  });

  it('TTL expiry: intent drops out of the active set after ttl elapses', () => {
    const intent = reserve(ledger, {
      port: 4000,
      project: 'api',
      why: 'nightly job',
      ttlMs: 60_000,
      createdBy: 'alice',
    });
    expect(isIntentExpired(intent, clock.now())).toBe(false);
    clock.advance(61_000);
    expect(isIntentExpired(intent, clock.now())).toBe(true);
    expect(ledger.activeIntents(clock.now())).toHaveLength(0);
    // before expiry it was there
    clock.set(Date.parse(intent.createdAt) + 30_000);
    expect(ledger.activeIntents(clock.now())).toHaveLength(1);
  });

  it('null ttl never expires', () => {
    const intent = reserve(ledger, {
      port: 4001,
      project: 'api',
      why: 'long-running',
      ttlMs: null,
      createdBy: 'alice',
    });
    clock.advance(10 * 24 * 60 * 60 * 1000);
    expect(isIntentExpired(intent, clock.now())).toBe(false);
    expect(ledger.activeIntents(clock.now())).toHaveLength(1);
  });

  it('intentsForPort matches by port only', () => {
    reserve(ledger, { port: 3000, project: 'api', why: 'a', ttlMs: null, createdBy: 'x' });
    reserve(ledger, { port: 3001, project: 'web', why: 'b', ttlMs: null, createdBy: 'x' });
    const active = ledger.activeIntents(clock.now());
    expect(intentsForPort(active, 3000)).toHaveLength(1);
    expect(intentsForPort(active, 3001)).toHaveLength(1);
    expect(intentsForPort(active, 9999)).toHaveLength(0);
  });
});

describe('claimant matching and classifier', () => {
  const claim = (project: string, ports: number[]): Claim => ({
    project,
    owner: `${project}-owner`,
    ports,
    source: `/repos/${project}/.portledger.json`,
    declaredAt: null,
  });

  const intent = (port: number, project: string, createdAt: string): Intent => ({
    id: `intent-${project}-${port}`,
    port,
    project,
    why: 'test',
    ttlMs: null,
    createdAt,
    createdBy: 'tester',
    status: 'active',
    resolvedAt: null,
  });

  const listener = (port: number, startedAt: string | null): Listener => ({
    port,
    protocol: 'tcp',
    address: '127.0.0.1',
    pid: 4242,
    process: {
      pid: 4242,
      ppid: null,
      name: 'node',
      cmdline: ['node', 'server.js'],
      cwd: null,
      startedAt,
    },
  });

  it('matchClaimants returns claims covering the port', () => {
    const claims = [claim('api', [3000, 3001]), claim('web', [5173])];
    expect(matchClaimants(claims, 3000)).toHaveLength(1);
    expect(matchClaimants(claims, 3001)).toHaveLength(1);
    expect(matchClaimants(claims, 5173)).toHaveLength(1);
    expect(matchClaimants(claims, 8080)).toHaveLength(0);
  });

  it('classifyPort: claimed-alive when intent matches a listener', () => {
    const now = 1_700_000_000_000;
    const state = classifyPort(
      3000,
      listener(3000, null),
      [intent(3000, 'api', new Date(now).toISOString())],
      DEFAULT_ZOMBIE_AFTER_MS,
      now,
    );
    expect(state).toBe('claimed-alive');
  });

  it('classifyPort: claimed-idle when intent exists but nothing listens', () => {
    const now = 1_700_000_000_000;
    const state = classifyPort(
      3000,
      null,
      [intent(3000, 'api', new Date(now).toISOString())],
      DEFAULT_ZOMBIE_AFTER_MS,
      now,
    );
    expect(state).toBe('claimed-idle');
  });

  it('classifyPort: unclaimed-alive for a fresh listener with no intent', () => {
    const now = 1_700_000_000_000;
    const state = classifyPort(
      3000,
      listener(3000, new Date(now - 60_000).toISOString()),
      [],
      DEFAULT_ZOMBIE_AFTER_MS,
      now,
    );
    expect(state).toBe('unclaimed-alive');
  });

  it('classifyPort: zombie when alive past threshold with no intent', () => {
    const now = 1_700_000_000_000;
    const state = classifyPort(
      3000,
      listener(3000, new Date(now - 25 * 60 * 60 * 1000).toISOString()),
      [],
      DEFAULT_ZOMBIE_AFTER_MS,
      now,
    );
    expect(state).toBe('zombie');
  });

  it('classifyPort: free when nothing listens and no intent', () => {
    expect(classifyPort(3000, null, [], DEFAULT_ZOMBIE_AFTER_MS, 1_700_000_000_000)).toBe('free');
  });

  it('triage builds one record per port with state, intentId, and claimants', () => {
    const now = 1_700_000_000_000;
    const nowIso = new Date(now).toISOString();
    const records = triage(
      [listener(3000, nowIso), listener(5173, nowIso)],
      [intent(3000, 'api', nowIso), intent(4000, 'jobs', nowIso)],
      [claim('api', [3000]), claim('web', [5173])],
      { clock: { now: () => now } },
    );
    const byPort = new Map(records.map((r) => [r.port, r]));
    expect([...byPort.keys()]).toEqual([3000, 4000, 5173]);
    expect(byPort.get(3000)?.state).toBe('claimed-alive');
    expect(byPort.get(3000)?.intentId).toBe('intent-api-3000');
    expect(byPort.get(3000)?.claimants.map((c) => c.project)).toEqual(['api']);
    expect(byPort.get(4000)?.state).toBe('claimed-idle');
    expect(byPort.get(4000)?.process).toBeNull();
    expect(byPort.get(5173)?.state).toBe('unclaimed-alive');
    expect(byPort.get(5173)?.claimants.map((c) => c.project)).toEqual(['web']);
  });
});

describe('real listening server integration', () => {
  let dir: string;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'portledger-live-'));
    server = createServer((socket) => socket.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      throw new Error('server did not bind to a TCP port');
    }
    port = addr.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    rmSync(dir, { recursive: true, force: true });
  });

  /** A Listener describing the real server we just started. */
  function realListener(startedAt: string): Listener {
    return {
      port,
      protocol: 'tcp',
      address: '127.0.0.1',
      pid: process.pid,
      process: {
        pid: process.pid,
        ppid: process.ppid,
        name: 'node',
        cmdline: process.argv,
        cwd: process.cwd(),
        startedAt,
      },
    };
  }

  it('flags a real listener with no intent as unclaimed-alive, and detects a conflicting claim', async () => {
    // Sanity: the port really is listening (connect to it).
    const probe = await new Promise<number>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.end();
        resolve(port);
      });
      socket.on('error', reject);
    });
    expect(probe).toBe(port);

    const ledger = new JsonlLedger({ dir });
    const nowIso = new Date().toISOString();

    // 1. No intent reserved: the engine must flag the live port as a squatter.
    const records = triage([realListener(nowIso)], [], [], {});
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.port).toBe(port);
    expect(record.state).toBe('unclaimed-alive');
    expect(record.intentId).toBeNull();
    expect(record.process?.pid).toBe(process.pid);

    // 2. A claim from a *different* project conflicts with reality:
    //    detectConflicts must surface a squatter conflict on exactly this port.
    const conflicts = detectConflicts(records, []);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.port).toBe(port);
    expect(conflicts[0]!.kind).toBe('squatter');

    // 3. Now reserve an intent for the port from project "api", and declare a
    //    conflicting claim from project "web" — the engine must flag a
    //    port-collision naming both sides.
    const intent = reserve(ledger, {
      port,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    const webClaim: Claim = {
      project: 'web',
      owner: 'bob',
      ports: [port],
      source: '/repos/web/.portledger.json',
      declaredAt: nowIso,
    };
    const records2 = triage([realListener(nowIso)], ledger.activeIntents(), [webClaim], {});
    expect(records2[0]!.state).toBe('claimed-alive');
    expect(records2[0]!.intentId).toBe(intent.id);
    expect(records2[0]!.claimants.map((c) => c.project)).toEqual(['web']);

    const conflicts2 = detectConflicts(records2, ledger.activeIntents());
    expect(conflicts2).toHaveLength(1);
    expect(conflicts2[0]!.port).toBe(port);
    expect(conflicts2[0]!.kind).toBe('port-collision');
    expect(conflicts2[0]!.suggestedWinner).toBe('api');
    expect(conflicts2[0]!.claimants.map((c) => c.project)).toEqual(['web']);

    // 4. When the claim agrees with the intent, there is no conflict.
    const apiClaim: Claim = { ...webClaim, project: 'api', owner: 'alice' };
    const records3 = triage([realListener(nowIso)], ledger.activeIntents(), [apiClaim], {});
    expect(records3[0]!.state).toBe('claimed-alive');
    expect(detectConflicts(records3, ledger.activeIntents())).toHaveLength(0);

    // 5. Release the intent: the still-listening port becomes a squatter again.
    release(ledger, intent.id);
    const records4 = triage([realListener(nowIso)], ledger.activeIntents(), [], {});
    expect(records4[0]!.state).toBe('unclaimed-alive');
    expect(detectConflicts(records4, []).map((c) => c.kind)).toEqual(['squatter']);
  });

  it('flags a long-lived real listener as zombie when no intent exists', () => {
    const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const records = triage([realListener(longAgo)], [], [], {});
    expect(records[0]!.state).toBe('zombie');
    const conflicts = detectConflicts(records, []);
    expect(conflicts.map((c) => c.kind)).toEqual(['zombie']);
  });
});