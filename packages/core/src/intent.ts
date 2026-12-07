/**
 * Intent engine: reserve / release / TTL expiry, claimant matching, and the
 * four-state triage classifier.
 *
 * Pure over an injected JsonlLedger and Clock — no ports, no processes,
 * no fs of its own. Adapters (CLI, web, VS Code) call these same functions.
 *
 * Triage states (see PortState in types.ts):
 *   claimed-alive    an active intent matches a live listener
 *   claimed-idle     reserved by intent, nothing listening yet
 *   unclaimed-alive  a live listener with no intent ("squatter")
 *   zombie           alive longer than the zombie threshold with no intent
 *   free             nothing listening, no intent
 */
import type {
  Claim,
  Clock,
  Conflict,
  Intent,
  Listener,
  PortRecord,
  PortState,
} from './types';
import { systemClock } from './types';
import type { JsonlLedger } from './ledger';

/** Default zombie threshold: a listener alive >24h with no intent is a zombie. */
export const DEFAULT_ZOMBIE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface ReserveOptions {
  port: number;
  project: string;
  why: string;
  /** Time-to-live in milliseconds; null means "until released". */
  ttlMs: number | null;
  createdBy: string;
}

export interface TriageOptions {
  /** Injectable clock; default systemClock. */
  clock?: Clock;
  /** A listener alive longer than this with no intent is a zombie. */
  zombieAfterMs?: number;
}

/** Reserve an intent: validate, append to the ledger, return the Intent. */
export function reserve(
  ledger: JsonlLedger,
  options: ReserveOptions,
): Intent {
  const { port, project, why, ttlMs, createdBy } = options;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for reservation: ${String(port)}`);
  }
  if (project.trim() === '') {
    throw new Error('Reservation requires a non-empty project name');
  }
  if (why.trim() === '') {
    throw new Error('Reservation requires a non-empty "why" (the intent)');
  }
  if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new Error('ttlMs must be a positive number or null');
  }
  const entry = ledger.reserveIntent({ port, project, why, ttlMs, createdBy });
  if (entry.payload.type !== 'intent.reserved') {
    throw new Error('Ledger failed to record the reservation');
  }
  return entry.payload.intent;
}

/**
 * Release an intent by id. Returns the updated intent, or null when the id
 * is unknown or already released.
 */
export function release(
  ledger: JsonlLedger,
  intentId: string,
): Intent | null {
  const before = ledger.activeIntents();
  const target = before.find((i) => i.id === intentId);
  if (target === undefined) return null;
  ledger.releaseIntent(intentId);
  return { ...target, status: 'released', resolvedAt: new Date().toISOString() };
}

/** True when an intent's TTL has elapsed relative to `nowMs`. */
export function isIntentExpired(intent: Intent, nowMs: number): boolean {
  if (intent.status !== 'active') return true;
  if (intent.ttlMs === null) return false;
  const created = Date.parse(intent.createdAt);
  if (Number.isNaN(created)) return true;
  return nowMs - created > intent.ttlMs;
}

/** Active intents that claim a given port. */
export function intentsForPort(
  intents: readonly Intent[],
  port: number,
): Intent[] {
  return intents.filter((intent) => intent.port === port);
}

/**
 * Claimant matching: which declared claims (from .portledger.json files)
 * cover a given port.
 */
export function matchClaimants(
  claims: readonly Claim[],
  port: number,
): Claim[] {
  return claims.filter((claim) => claim.ports.includes(port));
}

/**
 * Classify a single port into one of the five states.
 *
 * @param port            the port number
 * @param listener        the live listener on this port, or null
 * @param intents         active intents (already TTL-filtered)
 * @param zombieAfterMs   how long a listener must be alive to be a zombie
 * @param nowMs           current time in epoch ms
 */
export function classifyPort(
  port: number,
  listener: Listener | null,
  intents: readonly Intent[],
  zombieAfterMs: number = DEFAULT_ZOMBIE_AFTER_MS,
  nowMs: number = Date.now(),
): PortState {
  const matching = intentsForPort(intents, port);
  if (listener !== null) {
    if (matching.length > 0) return 'claimed-alive';
    const startedAt = listener.process?.startedAt ?? null;
    if (startedAt !== null) {
      const started = Date.parse(startedAt);
      if (!Number.isNaN(started) && nowMs - started > zombieAfterMs) {
        return 'zombie';
      }
    }
    return 'unclaimed-alive';
  }
  if (matching.length > 0) return 'claimed-idle';
  return 'free';
}

/**
 * Build fully-attributed PortRecords from a listener snapshot, the active
 * intents, and the collected claims. One record per port that has a
 * listener or an intent; claims are attached to matching records.
 */
export function triage(
  listeners: readonly Listener[],
  intents: readonly Intent[],
  claims: readonly Claim[],
  options: TriageOptions = {},
): PortRecord[] {
  const clock = options.clock ?? systemClock;
  const zombieAfterMs = options.zombieAfterMs ?? DEFAULT_ZOMBIE_AFTER_MS;
  const nowMs = clock.now();

  const ports = new Set<number>();
  for (const listener of listeners) ports.add(listener.port);
  for (const intent of intents) ports.add(intent.port);

  const records: PortRecord[] = [];
  for (const port of [...ports].sort((a, b) => a - b)) {
    const portListeners = listeners.filter((l) => l.port === port);
    const first = portListeners[0] ?? null;
    const matching = intentsForPort(intents, port);
    const state = classifyPort(port, first, intents, zombieAfterMs, nowMs);
    const nowIso = new Date(nowMs).toISOString();
    records.push({
      port,
      protocol: first?.protocol ?? 'tcp',
      address: first?.address ?? '0.0.0.0',
      process: first?.process ?? null,
      project: null, // attribution happens in the resolver layer (step 4+)
      repoRoot: null,
      state,
      intentId: matching[0]?.id ?? null,
      claimants: matchClaimants(claims, port),
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
    });
  }
  return records;
}

/**
 * Conflict detection over triaged records.
 *
 * - port-collision: an active intent and a declared claim disagree about
 *   who owns the port (different projects), or two claims from different
 *   projects target the same port.
 * - squatter: a live listener with no intent.
 * - zombie: a listener alive past the threshold with no intent.
 *
 * suggestedWinner is the intent's project when an intent exists, else the
 * earliest-declared claimant's project. suggestedPort is null here; the
 * reassign action (step 6) fills it in from a scanned port range.
 */
export function detectConflicts(
  records: readonly PortRecord[],
  intents: readonly Intent[],
): Conflict[] {
  const conflicts: Conflict[] = [];
  for (const record of records) {
    const intent =
      record.intentId !== null
        ? intents.find((i) => i.id === record.intentId)
        : undefined;
    const claimProjects = new Set(
      record.claimants.map((c) => c.project),
    );

    if (record.state === 'zombie') {
      conflicts.push({
        port: record.port,
        kind: 'zombie',
        claimants: record.claimants,
        suggestedWinner: null,
        suggestedPort: null,
      });
      continue;
    }
    if (record.state === 'unclaimed-alive') {
      conflicts.push({
        port: record.port,
        kind: 'squatter',
        claimants: record.claimants,
        suggestedWinner: null,
        suggestedPort: null,
      });
      continue;
    }
    if (record.state === 'claimed-alive' || record.state === 'claimed-idle') {
      const intentProject = intent?.project ?? null;
      const disagrees =
        intentProject !== null &&
        [...claimProjects].some((p) => p !== intentProject);
      const multiClaim =
        claimProjects.size > 1 ||
        (intentProject !== null && claimProjects.size > 0 && record.claimants.length > 1);
      if (disagrees || multiClaim) {
        conflicts.push({
          port: record.port,
          kind: 'port-collision',
          claimants: record.claimants,
          suggestedWinner: intentProject ?? earliestClaimant(record.claimants)?.project ?? null,
          suggestedPort: null,
        });
      }
    }
  }
  return conflicts;
}

function earliestClaimant(
  claimants: readonly Claim[],
): Claim | null {
  let best: Claim | null = null;
  for (const claim of claimants) {
    if (claim.declaredAt === null) continue;
    if (best === null || best.declaredAt === null) {
      if (best === null) best = claim;
      continue;
    }
    if (Date.parse(claim.declaredAt) < Date.parse(best.declaredAt)) {
      best = claim;
    }
  }
  return best;
}