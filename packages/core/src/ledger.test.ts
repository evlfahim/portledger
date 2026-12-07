import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JsonlLedger,
  loadLedger,
  migrateEntries,
  SCHEMA_VERSION,
  writeLedgerFile,
  appendLedgerFile,
} from './ledger';

let dir: string;
let clockMs: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'portledger-ledger-'));
  clockMs = 1_700_000_000_000;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const opts = () => ({ dir, now: () => clockMs });

describe('JsonlLedger', () => {
  it('writes a new ledger with a schema version field and reads it back', () => {
    const ledger = new JsonlLedger(opts());
    expect(existsSync(ledger.path)).toBe(false);

    const entry = ledger.reserveIntent({
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: 8 * 60 * 60 * 1000,
      createdBy: 'alice',
    });

    expect(entry.v).toBe(SCHEMA_VERSION);
    expect(entry.kind).toBe('intent.reserved');
    expect(entry.seq).toBe(1);
    expect(entry.at).toBe(new Date(clockMs).toISOString());

    const result = loadLedger(opts());
    expect(result.created).toBe(false);
    expect(result.corrupt).toEqual([]);
    expect(result.entries).toHaveLength(1);
    const read = result.entries[0]!;
    expect(read.payload).toEqual({
      type: 'intent.reserved',
      intent: {
        id: entry.payload.type === 'intent.reserved' ? entry.payload.intent.id : '',
        port: 3000,
        project: 'api',
        why: 'dev server',
        ttlMs: 8 * 60 * 60 * 1000,
        createdAt: new Date(clockMs).toISOString(),
        createdBy: 'alice',
        status: 'active',
        resolvedAt: null,
      },
    });
  });

  it('appends entries in order with increasing seq', () => {
    const ledger = new JsonlLedger(opts());
    ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev', ttlMs: null, createdBy: 'alice' });
    clockMs += 1000;
    ledger.reserveIntent({ port: 5173, project: 'web', why: 'vite', ttlMs: null, createdBy: 'bob' });
    ledger.releaseIntent('nonexistent');

    const result = loadLedger(opts());
    expect(result.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(result.entries.map((e) => e.kind)).toEqual([
      'intent.reserved',
      'intent.reserved',
      'intent.released',
    ]);
    // File is valid JSONL: every line parses.
    const lines = readFileSync(ledger.path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });

  it('uses atomic write-rename: no .tmp files left behind', () => {
    const ledger = new JsonlLedger(opts());
    ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev', ttlMs: null, createdBy: 'alice' });
    const leftovers = readFileSync(ledger.path, 'utf8');
    expect(leftovers).toContain('"kind":"intent.reserved"');
    // No temp files in the directory.
    const files = readdirSync(dir);
    expect(files.filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('tolerates corrupt lines on read without throwing', () => {
    const ledger = new JsonlLedger(opts());
    ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev', ttlMs: null, createdBy: 'alice' });
    // Inject a corrupt line and a blank line.
    appendLedgerFile(ledger.path, '{"broken": true');
    appendLedgerFile(ledger.path, '');
    appendLedgerFile(ledger.path, 'not json at all');

    const result = loadLedger(opts());
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.kind).toBe('intent.reserved');
    expect(result.corrupt).toHaveLength(2);
    expect(result.corrupt.map((c) => c.line)).toEqual([2, 4]);
    expect(result.corrupt[0]!.reason).toMatch(/JSON/);
  });

  it('drops corrupt lines on the next append (compaction)', () => {
    const ledger = new JsonlLedger(opts());
    ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev', ttlMs: null, createdBy: 'alice' });
    appendLedgerFile(ledger.path, '{{{garbage');
    ledger.reserveIntent({ port: 5173, project: 'web', why: 'vite', ttlMs: null, createdBy: 'bob' });

    const result = loadLedger(opts());
    expect(result.corrupt).toEqual([]);
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('migrates older-schema entries to the current version', () => {
    // Hand-write a v1 ledger, then simulate a future downgrade entry.
    const ledger = new JsonlLedger(opts());
    ledger.reserveIntent({ port: 3000, project: 'api', why: 'dev', ttlMs: null, createdBy: 'alice' });
    const futureEntry = {
      v: SCHEMA_VERSION + 1,
      seq: 2,
      at: new Date(clockMs).toISOString(),
      kind: 'meta',
      payload: { type: 'meta', message: 'future format' },
    };
    appendLedgerFile(ledger.path, JSON.stringify(futureEntry));

    const migrated = migrateEntries(loadLedger(opts()).entries);
    expect(migrated.every((e) => e.v === SCHEMA_VERSION)).toBe(true);
    expect(migrated).toHaveLength(2);
  });

  it('rejects entries missing required fields as corrupt', () => {
    writeLedgerFile(join(dir, 'ledger.jsonl'), JSON.stringify({ hello: 'world' }) + '\n');
    const result = loadLedger(opts());
    expect(result.entries).toEqual([]);
    expect(result.corrupt).toHaveLength(1);
    expect(result.corrupt[0]!.reason).toMatch(/missing numeric "v"/);
  });

  it('tracks active intents with TTL expiry and release', () => {
    const ledger = new JsonlLedger(opts());
    const entry = ledger.reserveIntent({
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: 60_000,
      createdBy: 'alice',
    });
    const intentId = entry.payload.type === 'intent.reserved' ? entry.payload.intent.id : '';

    // Still active within TTL.
    expect(ledger.activeIntents(clockMs + 30_000)).toHaveLength(1);
    // Expired past TTL.
    expect(ledger.activeIntents(clockMs + 61_000)).toHaveLength(0);

    ledger.releaseIntent(intentId);
    expect(ledger.activeIntents(clockMs)).toHaveLength(0);
  });
});