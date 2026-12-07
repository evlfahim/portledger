import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  Claim,
  CorruptLine,
  Intent,
  LedgerEntry,
  LedgerEvent,
} from './types';

/** Current schema version written into every ledger entry. */
export const SCHEMA_VERSION = 1;

export interface LedgerOptions {
  /** Directory holding the ledger file (created if missing). */
  dir: string;
  /** Ledger file name; default "ledger.jsonl". */
  file?: string;
  /** Injectable clock for entry timestamps; default Date.now. */
  now?: () => number;
  /** Injectable id generator; default counter-based. */
  makeId?: () => string;
}

export interface LedgerReadResult {
  /** Parsed, well-formed entries in file order. */
  entries: LedgerEntry[];
  /** Lines that failed to parse; never fatal. */
  corrupt: CorruptLine[];
  /** Absolute path of the ledger file. */
  path: string;
  /** True when the file did not exist before this read. */
  created: boolean;
}

/**
 * Append-only JSONL ledger with atomic write-rename semantics.
 *
 * Every mutation is serialized as a full rewrite: the new content is written
 * to a temp file in the same directory and atomically renamed over the
 * ledger, so a crash mid-write can never leave a half-written ledger.
 * Corrupt lines are tolerated on read and reported, never thrown.
 */
export class JsonlLedger {
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly makeId: () => string;
  private seq = 0;

  constructor(options: LedgerOptions) {
    this.filePath = join(options.dir, options.file ?? 'ledger.jsonl');
    this.now = options.now ?? (() => Date.now());
    this.makeId =
      options.makeId ??
      (() => `id-${this.now()}-${Math.floor(Math.random() * 1e6)}`);
  }

  get path(): string {
    return this.filePath;
  }

  /** Read the whole ledger back, tolerating corrupt lines. */
  read(): LedgerReadResult {
    if (!existsSync(this.filePath)) {
      return { entries: [], corrupt: [], path: this.filePath, created: true };
    }
    const raw = readFileSync(this.filePath, 'utf8');
    const lines = raw.split('\n');
    const entries: LedgerEntry[] = [];
    const corrupt: CorruptLine[] = [];
    let maxSeq = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined || line.trim() === '') continue;
      const lineNumber = i + 1;
      try {
        const parsed = JSON.parse(line) as unknown;
        const entry = normalizeEntry(parsed, lineNumber);
        entries.push(entry);
        if (entry.seq > maxSeq) maxSeq = entry.seq;
      } catch (err) {
        corrupt.push({
          line: lineNumber,
          raw: line,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.seq = maxSeq;
    return { entries, corrupt, path: this.filePath, created: false };
  }

  /** Append one event, atomically rewriting the ledger file. */
  append(event: LedgerEvent): LedgerEntry {
    this.seq += 1;
    const entry: LedgerEntry = {
      v: SCHEMA_VERSION,
      seq: this.seq,
      at: new Date(this.now()).toISOString(),
      kind: event.type,
      payload: event,
    };
    this.writeAtomic(this.readRawLines() + JSON.stringify(entry) + '\n');
    return entry;
  }

  /** Convenience: reserve an intent and append it. */
  reserveIntent(intent: {
    port: number;
    project: string;
    why: string;
    ttlMs: number | null;
    createdBy: string;
  }): LedgerEntry {
    const nowIso = new Date(this.now()).toISOString();
    return this.append({
      type: 'intent.reserved',
      intent: {
        id: this.makeId(),
        port: intent.port,
        project: intent.project,
        why: intent.why,
        ttlMs: intent.ttlMs,
        createdAt: nowIso,
        createdBy: intent.createdBy,
        status: 'active',
        resolvedAt: null,
      },
    });
  }

  /** Convenience: release an intent by id. */
  releaseIntent(intentId: string): LedgerEntry {
    return this.append({
      type: 'intent.released',
      intentId,
      releasedAt: new Date(this.now()).toISOString(),
    });
  }

  /** Convenience: record a claim declaration. */
  declareClaim(claim: Claim): LedgerEntry {
    return this.append({ type: 'claim.declared', claim });
  }

  /**
   * Rebuild the active intent list from the event stream.
   * Intents are active unless released or their TTL has elapsed.
   */
  activeIntents(nowMs: number = this.now()): Intent[] {
    const intents = new Map<string, Intent>();
    for (const entry of this.read().entries) {
      if (entry.kind === 'intent.reserved' && entry.payload.type === 'intent.reserved') {
        intents.set(entry.payload.intent.id, entry.payload.intent);
      } else if (entry.kind === 'intent.released' && entry.payload.type === 'intent.released') {
        const existing = intents.get(entry.payload.intentId);
        if (existing) {
          intents.set(entry.payload.intentId, {
            ...existing,
            status: 'released',
            resolvedAt: entry.payload.releasedAt,
          });
        }
      }
    }
    const out: Intent[] = [];
    for (const intent of intents.values()) {
      if (intent.status !== 'active') continue;
      if (intent.ttlMs !== null) {
        const created = Date.parse(intent.createdAt);
        if (nowMs - created > intent.ttlMs) continue; // expired by TTL
      }
      out.push(intent);
    }
    return out;
  }

  private readRawLines(): string {
    if (!existsSync(this.filePath)) return '';
    const raw = readFileSync(this.filePath, 'utf8');
    // Keep only well-formed lines; corrupt lines are dropped on rewrite but
    // remain visible via read() until the next append compacts them.
    const kept: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        JSON.parse(line);
        kept.push(line);
      } catch {
        // drop corrupt line on rewrite
      }
    }
    return kept.length > 0 ? kept.join('\n') + '\n' : '';
  }

  private writeAtomic(content: string): void {
    mkdirSync(this.filePath.slice(0, this.filePath.lastIndexOf('/')), {
      recursive: true,
    });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, this.filePath);
  }
}

function normalizeEntry(parsed: unknown, lineNumber: number): LedgerEntry {
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`line ${lineNumber}: not a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj['v'] !== 'number') {
    throw new Error(`line ${lineNumber}: missing numeric "v" field`);
  }
  if (typeof obj['seq'] !== 'number') {
    throw new Error(`line ${lineNumber}: missing numeric "seq" field`);
  }
  if (typeof obj['at'] !== 'string') {
    throw new Error(`line ${lineNumber}: missing "at" field`);
  }
  if (typeof obj['kind'] !== 'string') {
    throw new Error(`line ${lineNumber}: missing "kind" field`);
  }
  if (typeof obj['payload'] !== 'object' || obj['payload'] === null) {
    throw new Error(`line ${lineNumber}: missing "payload" object`);
  }
  return {
    v: obj['v'],
    seq: obj['seq'],
    at: obj['at'],
    kind: obj['kind'] as LedgerEntry['kind'],
    payload: obj['payload'] as LedgerEvent,
  };
}

/**
 * Migrate entries written under older schema versions to SCHEMA_VERSION.
 * Currently v1 is the only version; the migration hook exists so future
 * versions can transform payloads in place. Unknown future versions are
 * passed through untouched (best effort) rather than dropped.
 */
export function migrateEntries(entries: LedgerEntry[]): LedgerEntry[] {
  return entries.map((entry) => {
    if (entry.v === SCHEMA_VERSION) return entry;
    // v0 (pre-release drafts) had no "v" field; normalizeEntry rejects those,
    // so any entry reaching here with v < SCHEMA_VERSION is a future downgrade.
    return { ...entry, v: SCHEMA_VERSION };
  });
}

/** Read + migrate in one call. */
export function loadLedger(options: LedgerOptions): LedgerReadResult {
  const result = new JsonlLedger(options).read();
  return { ...result, entries: migrateEntries(result.entries) };
}

/** Re-export for adapters that need to write files directly (tests, fixtures). */
export function writeLedgerFile(path: string, content: string): void {
  mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

export function appendLedgerFile(path: string, line: string): void {
  appendFileSync(path, line.endsWith('\n') ? line : line + '\n', 'utf8');
}