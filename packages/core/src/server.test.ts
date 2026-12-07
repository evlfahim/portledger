/**
 * HTTP API server tests: every endpoint is exercised against a real
 * localhost server with a FakeDriver and a temp-directory ledger.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JsonlLedger } from './ledger';
import { FakeDriver } from './scanner';
import { createApiServer, type ApiServer } from './server';
import { reserve } from './intent';
import { spawnDummyProcess } from './actions';

let dir: string;
let ledger: JsonlLedger;
let api: ApiServer;
let baseUrl: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'portledger-server-'));
  ledger = new JsonlLedger({ dir });
  const driver = new FakeDriver(join(import.meta.dirname, '..', 'test-fixtures', 'listeners.json'));
  api = createApiServer({
    ledger,
    driver,
    actor: 'test',
    confirmToken: 'test-token-123',
    excludePids: [process.pid],
  });
  const port = await api.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${String(port)}`;
});

afterAll(async () => {
  await api.close();
  rmSync(dir, { recursive: true, force: true });
});

async function getJson(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: await res.json() };
}

async function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('GET /api/ports', () => {
  it('returns triaged records from the fixture driver', async () => {
    const { status, body } = await getJson('/api/ports');
    expect(status).toBe(200);
    expect(typeof body.scannedAt).toBe('string');
    expect(Array.isArray(body.records)).toBe(true);
    expect(body.records.length).toBeGreaterThan(0);
    const ports = body.records.map((r: any) => r.port);
    expect(ports).toContain(3000);
    for (const r of body.records) {
      expect(r).toHaveProperty('state');
      expect(r).toHaveProperty('protocol');
    }
  });
});

describe('GET /api/conflicts', () => {
  it('returns a conflicts array', async () => {
    const { status, body } = await getJson('/api/conflicts');
    expect(status).toBe(200);
    expect(Array.isArray(body.conflicts)).toBe(true);
  });

  it('flags a squatter when a live listener has no intent', async () => {
    // Reserve nothing; the fixture has listeners, so at least one should be
    // unclaimed-alive unless an intent covers it.
    const { body } = await getJson('/api/conflicts');
    const kinds = body.conflicts.map((c: any) => c.kind);
    expect(kinds.some((k: string) => k === 'squatter' || k === 'zombie' || k === 'port-collision')).toBe(true);
  });
});

describe('POST /api/actions', () => {
  it('rejects requests without a confirmation token (403)', async () => {
    const { status, body } = await postJson('/api/actions', { type: 'release', intentId: 'nope' });
    expect(status).toBe(403);
    expect(body.error).toMatch(/token/i);
  });

  it('rejects a wrong token (403) and records the rejection in the audit log', async () => {
    const { status } = await postJson(
      '/api/actions',
      { type: 'release', intentId: 'nope', confirmToken: 'wrong' },
    );
    expect(status).toBe(403);
    const audit = await getJson('/api/audit');
    const rejected = audit.body.entries.some((e: any) =>
      e.kind === 'meta' && /rejected/.test(e.payload.message),
    );
    expect(rejected).toBe(true);
  });

  it('rejects a missing action type (400)', async () => {
    const { status, body } = await postJson('/api/actions', { confirmToken: 'test-token-123' });
    expect(status).toBe(400);
    expect(body.error).toMatch(/type/);
  });

  it('releases an intent with a valid token and writes the audit entry', async () => {
    const intent = reserve(ledger, {
      port: 4599,
      project: 'api-test',
      why: 'server test',
      ttlMs: null,
      createdBy: 'test',
    });
    const { status, body } = await postJson(
      '/api/actions',
      { type: 'release', intentId: intent.id, confirmToken: 'test-token-123' },
      { 'x-confirm-token': 'test-token-123' },
    );
    expect(status).toBe(200);
    expect(body.action.type).toBe('release');
    expect(body.action.result).toBe('ok');
    // Audit trail contains the action.
    const audit = await getJson('/api/audit');
    const found = audit.body.entries.some(
      (e: any) => e.kind === 'action.executed' && e.payload.action.id === body.action.id,
    );
    expect(found).toBe(true);
  });

  it('kills a real spawned server on an ephemeral port and frees it', async () => {
    const port = 45123;
    const server = spawnDummyProcess(
      `require('node:net').createServer().listen(${String(port)}, '127.0.0.1', () => { setInterval(() => {}, 1000); })`,
      { stdio: 'ignore' },
    );
    // Wait for the child to actually bind the port (connect probe).
    const net = await import('node:net');
    const bound = await new Promise<boolean>((resolve) => {
      const deadline = Date.now() + 5000;
      const tryConnect = (): void => {
        const sock = net.connect(port, '127.0.0.1');
        sock.once('connect', () => {
          sock.destroy();
          resolve(true);
        });
        sock.once('error', () => {
          sock.destroy();
          if (Date.now() > deadline) resolve(false);
          else setTimeout(tryConnect, 50);
        });
      };
      tryConnect();
    });
    expect(bound).toBe(true);

    const { status, body } = await postJson('/api/actions', {
      type: 'kill',
      pid: server.pid,
      confirmToken: 'test-token-123',
    });
    expect(status).toBe(200);
    expect(body.action.type).toBe('kill');
    expect(body.action.result).toBe('ok');
    await server.exited;
    // Port is free again: a fresh bind succeeds.
    await new Promise((r) => setTimeout(r, 100));
    const free = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => {
        probe.close(() => resolve(false));
      });
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(true));
      });
    });
    expect(free).toBe(true);
  }, 20000);
});

describe('GET /api/confirm-token', () => {
  it('returns the configured token', async () => {
    const { status, body } = await getJson('/api/confirm-token');
    expect(status).toBe(200);
    expect(body.confirmToken).toBe('test-token-123');
  });
});

describe('unknown routes', () => {
  it('404s', async () => {
    const { status, body } = await getJson('/api/nope');
    expect(status).toBe(404);
    expect(body.error).toMatch(/No route/);
  });
});