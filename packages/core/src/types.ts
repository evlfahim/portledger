/**
 * Core domain types for PortLedger.
 *
 * Pure data definitions only — no DOM, no HTTP, no CLI, no fs.
 * Every adapter (CLI, web dashboard, VS Code extension) speaks these types.
 */

/** Injectable clock so core logic is deterministic under test. */
export interface Clock {
  now(): number;
}

/** Wall-clock implementation used by adapters in production. */
export const systemClock: Clock = { now: () => Date.now() };

export type Protocol = 'tcp' | 'udp';

/** A process as observed by a ScannerDriver. */
export interface ProcessInfo {
  pid: number;
  ppid: number | null;
  name: string;
  cmdline: string[];
  cwd: string | null;
  /** ISO-8601 timestamp of process start, when the OS reports it. */
  startedAt: string | null;
}

/**
 * Four-state triage plus the trivial states:
 * - claimed-alive:   an active intent matches a live listener
 * - claimed-idle:    reserved by intent, nothing listening yet
 * - unclaimed-alive: a live listener with no intent ("squatter")
 * - zombie:          alive longer than the zombie threshold with no intent
 * - free:            nothing listening, no intent
 */
export type PortState =
  | 'claimed-alive'
  | 'claimed-idle'
  | 'unclaimed-alive'
  | 'zombie'
  | 'free';

/**
 * A raw listener as reported by a ScannerDriver, before attribution
 * (project resolution, intent matching, triage happen in later layers).
 */
export interface Listener {
  port: number;
  protocol: Protocol;
  /** Bind address, e.g. "127.0.0.1", "0.0.0.0", "::". "*" is normalized to "0.0.0.0". */
  address: string;
  pid: number;
  /** Process details when the platform driver can supply them. */
  process: ProcessInfo | null;
}

/**
 * Platform-specific port scanner. The core `scan()` function is pure over
 * this interface; adapters inject the driver matching the host OS (or a
 * FakeDriver backed by JSON fixtures in tests).
 */
export interface ScannerDriver {
  /** Human-readable driver name, e.g. "lsof" or "windows-nettcp". */
  readonly name: string;
  /** True when this driver can run on the current platform. */
  isSupported(): boolean;
  /** Snapshot of all TCP listeners. Resolves to [] when nothing listens. */
  scan(): Promise<Listener[]>;
}

/** One listening (or reserved) port, fully attributed. */
export interface PortRecord {
  port: number;
  protocol: Protocol;
  /** Bind address, e.g. "127.0.0.1" or "0.0.0.0". */
  address: string;
  /** The listening process, or null for claimed-idle / free ports. */
  process: ProcessInfo | null;
  /** Project name resolved from the process cwd (git root / package.json). */
  project: string | null;
  /** Absolute repo root resolved from the process cwd. */
  repoRoot: string | null;
  state: PortState;
  /** Id of the Intent that claims this port, if any. */
  intentId: string | null;
  /** Everyone who declares a claim on this port (from .portledger.json files). */
  claimants: Claim[];
  firstSeenAt: string;
  lastSeenAt: string;
}

export type IntentStatus = 'active' | 'released' | 'expired';

/** A recorded reservation: the *why*, not just the *what*. */
export interface Intent {
  id: string;
  port: number;
  project: string;
  why: string;
  /** Time-to-live in milliseconds; null means "until released". */
  ttlMs: number | null;
  createdAt: string;
  createdBy: string;
  status: IntentStatus;
  /** ISO timestamp when the intent was released or expired, if applicable. */
  resolvedAt: string | null;
}

/** A declaration read from a repo's `.portledger.json`. */
export interface Claim {
  project: string;
  /** Who declared it (git user, OS user, or explicit owner field). */
  owner: string;
  ports: number[];
  /** Absolute path of the .portledger.json the claim came from. */
  source: string;
  /** ISO timestamp from the claims file, if present. */
  declaredAt: string | null;
}

export type ConflictKind = 'port-collision' | 'squatter' | 'zombie';

/** A resolved conflict with suggested remediation. */
export interface Conflict {
  port: number;
  kind: ConflictKind;
  claimants: Claim[];
  /** Project suggested to win the port, or null when unclaimed. */
  suggestedWinner: string | null;
  /** Next-free port from the configurable range, or null if none found. */
  suggestedPort: number | null;
}

export type ActionType = 'kill' | 'reassign' | 'release' | 'undo';

/** An executed (or dry-run) action, recorded for the audit trail. */
export interface Action {
  id: string;
  type: ActionType;
  port: number | null;
  project: string | null;
  dryRun: boolean;
  at: string;
  actor: string;
  result: 'ok' | 'error' | 'pending';
  detail: string;
}

/** Drift event emitted by watch mode. */
export interface DriftEvent {
  kind: 'new-squatter' | 'expired-intent' | 'claim-satisfied' | 'listener-gone';
  port: number;
  detail: string;
  at: string;
}

/** Discriminated union of everything that can be appended to the ledger. */
export type LedgerEvent =
  | { type: 'intent.reserved'; intent: Intent }
  | { type: 'intent.released'; intentId: string; releasedAt: string }
  | { type: 'claim.declared'; claim: Claim }
  | { type: 'action.executed'; action: Action }
  | { type: 'event.drift'; drift: DriftEvent }
  | { type: 'meta'; message: string };

export type LedgerEventKind = LedgerEvent['type'];

/** One line of the JSONL ledger file. */
export interface LedgerEntry {
  /** Schema version of this entry (see SCHEMA_VERSION). */
  v: number;
  /** Monotonically increasing sequence number within the file. */
  seq: number;
  /** ISO-8601 timestamp of when the entry was appended. */
  at: string;
  kind: LedgerEventKind;
  payload: LedgerEvent;
}

/** A line that could not be parsed, kept for diagnostics. */
export interface CorruptLine {
  /** 1-based line number in the file. */
  line: number;
  /** Raw content of the line. */
  raw: string;
  /** Why it failed. */
  reason: string;
}