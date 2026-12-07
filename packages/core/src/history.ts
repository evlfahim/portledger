/**
 * History queries: "who has been holding port 5173 this week" answered with
 * per-project time-on-port over a date range.
 *
 * Pure over a JsonlLedger — no ports, no processes, no fs of its own. The
 * CLI (`portledger history`), the web dashboard, and the VS Code extension
 * all call these same functions.
 *
 * A "holding" is the interval between an intent's reservation and its
 * release. Intents that were never released count as held until `now`
 * (or until the query's `until` bound, whichever is earlier).
 */
import type { Clock, Intent } from './types';
import { systemClock } from './types';
import type { JsonlLedger } from './ledger';

/** One continuous period during which an intent held a port. */
export interface Holding {
  intentId: string;
  port: number;
  project: string;
  why: string;
  /** Epoch ms when the intent was reserved. */
  startMs: number;
  /** Epoch ms when it was released, or null while still active. */
  endMs: number | null;
}

/** Per-project aggregate over the queried window. */
export interface ProjectHistory {
  project: string;
  /** Total milliseconds held within the window. */
  msOnPort: number;
  /** Number of intents counted. */
  intents: number;
}

export interface HistoryQueryOptions {
  /** Restrict to one port. Default: all ports. */
  port?: number;
  /** Inclusive lower bound (epoch ms). Default: no lower bound. */
  sinceMs?: number;
  /** Inclusive upper bound (epoch ms). Default: now. */
  untilMs?: number;
  /** Injectable clock; default systemClock. */
  clock?: Clock;
}

/**
 * Reconstruct every intent holding interval from the ledger event stream.
 *
 * An intent is held from `createdAt` until its `intent.released` entry, or
 * until `now` when it was never released. TTL-expired intents (active in the
 * stream but past their TTL) count as held until reservation + ttlMs.
 */
export function queryHoldings(
  ledger: JsonlLedger,
  options: HistoryQueryOptions = {},
): Holding[] {
  const clock = options.clock ?? systemClock;
  const nowMs = clock.now();
  const entries = ledger.read().entries;

  // Latest known state per intent id: reserved, then released (if ever).
  interface Tracked {
    intent: Intent;
    releasedAtMs: number | null;
  }
  const tracked = new Map<string, Tracked>();
  for (const entry of entries) {
    if (entry.payload.type === 'intent.reserved') {
      tracked.set(entry.payload.intent.id, {
        intent: entry.payload.intent,
        releasedAtMs: null,
      });
    } else if (entry.payload.type === 'intent.released') {
      const t = tracked.get(entry.payload.intentId);
      if (t) {
        t.releasedAtMs = Date.parse(entry.payload.releasedAt);
      }
    }
  }

  const holdings: Holding[] = [];
  for (const t of tracked.values()) {
    if (options.port !== undefined && t.intent.port !== options.port) continue;
    const startMs = Date.parse(t.intent.createdAt);
    if (Number.isNaN(startMs)) continue;
    let endMs: number | null;
    if (t.releasedAtMs !== null && !Number.isNaN(t.releasedAtMs)) {
      endMs = t.releasedAtMs;
    } else if (t.intent.ttlMs !== null) {
      // Never explicitly released: TTL expiry is the effective end.
      endMs = Math.min(startMs + t.intent.ttlMs, nowMs);
    } else {
      endMs = null; // still held
    }
    holdings.push({
      intentId: t.intent.id,
      port: t.intent.port,
      project: t.intent.project,
      why: t.intent.why,
      startMs,
      endMs,
    });
  }
  holdings.sort((a, b) => a.startMs - b.startMs);
  return holdings;
}

/**
 * Per-project time-on-port over a date range.
 *
 * Holdings are clipped to [sinceMs, untilMs] before summing, so a project
 * that held a port before the window only gets credit for the overlap.
 * Results are sorted by total time descending.
 */
export function projectHistory(
  ledger: JsonlLedger,
  options: HistoryQueryOptions = {},
): ProjectHistory[] {
  const clock = options.clock ?? systemClock;
  const untilMs = options.untilMs ?? clock.now();
  const sinceMs = options.sinceMs;

  const byProject = new Map<string, { ms: number; intents: number }>();
  for (const h of queryHoldings(ledger, options)) {
    const start = Math.max(h.startMs, sinceMs ?? Number.NEGATIVE_INFINITY);
    const end = Math.min(h.endMs ?? untilMs, untilMs);
    const ms = Math.max(0, end - start);
    if (ms === 0) continue; // no overlap with the window
    const cur = byProject.get(h.project) ?? { ms: 0, intents: 0 };
    cur.ms += ms;
    cur.intents += 1;
    byProject.set(h.project, cur);
  }
  return [...byProject.entries()]
    .map(([project, v]) => ({ project, msOnPort: v.ms, intents: v.intents }))
    .sort((a, b) => b.msOnPort - a.msOnPort);
}

/**
 * "Who has been holding port P this week": the full holding list for one
 * port, newest first, plus the per-project aggregate.
 */
export interface PortHistoryResult {
  port: number;
  holdings: Holding[];
  byProject: ProjectHistory[];
}

export function portHistory(
  ledger: JsonlLedger,
  port: number,
  options: HistoryQueryOptions = {},
): PortHistoryResult {
  const holdings = queryHoldings(ledger, { ...options, port });
  return {
    port,
    holdings: [...holdings].reverse(),
    byProject: projectHistory(ledger, { ...options, port }),
  };
}