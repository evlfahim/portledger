/**
 * Watch mode: poll a ScannerDriver on an interval, diff each snapshot against
 * the ledger's declared intents, and emit drift events:
 *
 * - new-squatter:    a listener appeared on a port with no intent
 * - expired-intent:  an active intent's TTL elapsed while watching
 * - claim-satisfied: an intent went from claimed-idle to claimed-alive
 * - listener-gone:   a listener on a reserved port disappeared
 *
 * Every drift event is appended to the ledger as an `event.drift` entry, so
 * the audit log records the full drift history.
 *
 * Pure over an injected ScannerDriver, JsonlLedger, Clock, and sleep function
 * — no timers of its own, no fs, no ports. Adapters (the CLI's `watch`
 * command) supply the real interval loop.
 */
import type { Clock, DriftEvent, Intent, Listener, ScannerDriver } from './types';
import { systemClock } from './types';
import type { JsonlLedger } from './ledger';
import { isIntentExpired } from './intent';

/**
 * One poll round's worth of state: the raw listener snapshot plus the set of
 * ports that had a listener in the previous round.
 */
export interface WatchSnapshot {
  listeners: Listener[];
  /** Ports that had a listener in the previous round (empty on round 0). */
  previousPorts: ReadonlySet<number>;
  /**
   * Ports already reported as drift in earlier rounds. A port only fires a
   * transition event once per continuous occupancy, so a long-running daemon
   * never re-emits the same squatter.
   */
  reportedPorts?: ReadonlySet<number>;
  /**
   * Intents that were active at the start of the watch. An intent that was
   * active then but is gone now (TTL elapsed, or released elsewhere) fires
   * exactly one expired-intent event.
   */
  knownIntents?: readonly Intent[];
}

/**
 * Pure diff: compare a snapshot against the ledger's active intents and
 * return the drift events for this round. No ledger writes happen here —
 * `runWatchRound` persists them.
 *
 * Rules (evaluated per round, so each transition fires exactly once):
 * - new-squatter:    port has a listener now, had none last round, and no
 *                    active intent claims it.
 * - claim-satisfied: port had no listener last round but has one now, and an
 *                    active intent claims it (the reservation came true).
 * - listener-gone:   port had a listener last round but has none now, and an
 *                    active intent claims it.
 * - expired-intent:  an active intent's TTL elapsed relative to the clock.
 */
export function diffSnapshot(
  snapshot: WatchSnapshot,
  intents: readonly Intent[],
  clock: Clock,
): DriftEvent[] {
  const nowMs = clock.now();
  const nowIso = new Date(nowMs).toISOString();
  const events: DriftEvent[] = [];

  const currentPorts = new Set<number>();
  for (const listener of snapshot.listeners) currentPorts.add(listener.port);
  const intentPorts = new Set(intents.map((i) => i.port));

  const reported = snapshot.reportedPorts ?? new Set<number>();
  for (const port of currentPorts) {
    if (snapshot.previousPorts.has(port)) continue; // not a transition
    if (reported.has(port)) continue; // already reported in an earlier round
    const listener = snapshot.listeners.find((l) => l.port === port);
    const pid = listener?.pid ?? 0;
    const name = listener?.process?.name ?? 'unknown';
    if (intentPorts.has(port)) {
      events.push({
        kind: 'claim-satisfied',
        port,
        detail: `listener pid ${String(pid)} (${name}) appeared on reserved port ${String(port)} — claim satisfied`,
        at: nowIso,
      });
    } else {
      events.push({
        kind: 'new-squatter',
        port,
        detail: `new listener pid ${String(pid)} (${name}) with no intent`,
        at: nowIso,
      });
    }
  }

  for (const port of snapshot.previousPorts) {
    if (currentPorts.has(port)) continue; // still listening
    if (!intentPorts.has(port)) continue; // unreserved ports going quiet are noise
    events.push({
      kind: 'listener-gone',
      port,
      detail: `listener gone on reserved port ${String(port)}`,
      at: nowIso,
    });
  }

  for (const intent of snapshot.knownIntents ?? []) {
    if (isIntentExpired(intent, nowMs)) {
      events.push({
        kind: 'expired-intent',
        port: intent.port,
        detail: `intent ${intent.id} (${intent.project}, "${intent.why}") TTL elapsed`,
        at: nowIso,
      });
    }
  }

  return events;
}

export interface WatchRoundOptions {
  /** Ledger to read intents from and append drift events to. Required. */
  ledger: JsonlLedger;
  /** Injectable clock for event timestamps and TTL checks. */
  clock?: Clock;
  /**
   * When true, drift events are computed but not appended to the ledger.
   * Default false.
   */
  dryRun?: boolean;
  /**
   * Ports already reported as drift in earlier rounds; they never re-fire.
   * Default: none.
   */
  reportedPorts?: ReadonlySet<number>;
  /**
   * Intents that were active at the start of the watch; intents that were
   * active then but are gone now fire exactly one expired-intent event.
   * Default: the ledger's currently-active intents.
   */
  knownIntents?: readonly Intent[];
}

export interface WatchRoundResult {
  /** Drift events detected this round (in detection order). */
  events: DriftEvent[];
  /** Ports that have a listener in this round's snapshot. */
  currentPorts: Set<number>;
  /** Ports already reported as drift (previous reports ∪ this round's). */
  reportedPorts: Set<number>;
}

/**
 * Run one watch round: scan, diff against the ledger's active intents, and
 * append each drift event to the ledger (unless dryRun).
 */
export async function runWatchRound(
  driver: ScannerDriver,
  previousPorts: ReadonlySet<number>,
  options: WatchRoundOptions,
): Promise<WatchRoundResult> {
  const clock = options.clock ?? systemClock;
  const listeners = await driver.scan();
  const intents = options.ledger.activeIntents(clock.now());
  const knownIntents = options.knownIntents ?? intents;
  const events = diffSnapshot(
    {
      listeners,
      previousPorts,
      reportedPorts: options.reportedPorts,
      knownIntents,
    },
    intents,
    clock,
  );

  if (!options.dryRun) {
    for (const drift of events) {
      options.ledger.append({ type: 'event.drift', drift });
    }
  }

  const currentPorts = new Set<number>();
  for (const listener of listeners) currentPorts.add(listener.port);
  const reportedPorts = new Set(options.reportedPorts ?? []);
  for (const event of events) reportedPorts.add(event.port);
  return { events, currentPorts, reportedPorts };
}

export interface WatchLoopOptions {
  driver: ScannerDriver;
  ledger: JsonlLedger;
  /** Poll interval in milliseconds. Default 5000. */
  intervalMs?: number;
  /** Injectable clock. */
  clock?: Clock;
  /** Injectable sleep; default setTimeout-based. */
  sleep?: (ms: number) => Promise<void>;
  /** Stop after this many rounds. Default: run forever. */
  maxRounds?: number;
  /** When true, drift events are computed but not appended. Default false. */
  dryRun?: boolean;
  /**
   * Ports already reported as drift before this loop started (e.g. restored
   * from the ledger on daemon restart). Default: none.
   */
  initialReportedPorts?: ReadonlySet<number>;
  /**
   * Intents that were active at the start of the watch; intents that were
   * active then but are gone now fire exactly one expired-intent event.
   * Default: the ledger's currently-active intents.
   */
  knownIntents?: readonly Intent[];
  /** Called for every drift event as it is detected (e.g. CLI printing). */
  onEvent?: (event: DriftEvent) => void;
}

export interface WatchLoopResult {
  /** Number of rounds completed. */
  rounds: number;
  /** Every drift event emitted across all rounds, in order. */
  events: DriftEvent[];
  /** Ports already reported as drift; feed back as initialReportedPorts. */
  reportedPorts: Set<number>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The watch daemon loop: poll the scanner every `intervalMs`, diff each
 * snapshot against the ledger, append drift events to the audit log, and
 * notify `onEvent`. Stops after `maxRounds` rounds (or runs forever).
 */
export async function runWatchLoop(
  options: WatchLoopOptions,
): Promise<WatchLoopResult> {
  const intervalMs = options.intervalMs ?? 5000;
  const sleep = options.sleep ?? defaultSleep;
  const maxRounds = options.maxRounds ?? Infinity;
  const clock = options.clock ?? systemClock;

  let previousPorts = new Set<number>();
  let reportedPorts = new Set(options.initialReportedPorts ?? []);
  const knownIntents =
    options.knownIntents ?? options.ledger.activeIntents(clock.now());
  const allEvents: DriftEvent[] = [];
  let rounds = 0;

  for (;;) {
    const result = await runWatchRound(options.driver, previousPorts, {
      ledger: options.ledger,
      clock,
      dryRun: options.dryRun,
      reportedPorts,
      knownIntents,
    });
    rounds += 1;
    for (const event of result.events) {
      allEvents.push(event);
      options.onEvent?.(event);
    }
    previousPorts = result.currentPorts;
    reportedPorts = result.reportedPorts;
    if (rounds >= maxRounds) break;
    await sleep(intervalMs);
  }

  return { rounds, events: allEvents, reportedPorts };
}