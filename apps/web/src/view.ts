/**
 * Pure presentational helpers for the dashboard.
 *
 * No DOM, no fetch — just data shaping so the components stay thin and the
 * logic is unit-testable in node (no jsdom needed).
 */
import type { Conflict, ConflictKind, PortRecord, PortState } from '@portledger/core';

/** Badge label + CSS class for each triage state. */
export const STATE_BADGE: Record<PortState, { label: string; className: string }> = {
  'claimed-alive': { label: 'claimed · alive', className: 'badge claimed-alive' },
  'claimed-idle': { label: 'claimed · idle', className: 'badge claimed-idle' },
  'unclaimed-alive': { label: 'SQUATTER', className: 'badge unclaimed-alive' },
  zombie: { label: 'zombie', className: 'badge zombie' },
  free: { label: 'free', className: 'badge free' },
};

/** Heatmap cell label + CSS class for each conflict kind. */
export const CONFLICT_CELL: Record<ConflictKind, { label: string; className: string }> = {
  'port-collision': { label: '⚡', className: 'heat heat-collision' },
  squatter: { label: '☠', className: 'heat heat-squatter' },
  zombie: { label: '💀', className: 'heat heat-zombie' },
};

/** Ports whose state marks them as needing attention (squatters/zombies). */
export function isSquatter(record: PortRecord): boolean {
  return record.state === 'unclaimed-alive' || record.state === 'zombie';
}

/**
 * Build the conflict heatmap: a map of port -> conflict, plus the sorted
 * list of ports that have conflicts (for rendering order).
 */
export function buildHeatmap(
  conflicts: readonly Conflict[],
): { byPort: Map<number, Conflict>; ports: number[] } {
  const byPort = new Map<number, Conflict>();
  for (const conflict of conflicts) byPort.set(conflict.port, conflict);
  const ports = [...byPort.keys()].sort((a, b) => a - b);
  return { byPort, ports };
}

/**
 * Sort records for the table: attention-first (squatters, zombies), then
 * claimed, then by port number.
 */
export function sortRecords(records: readonly PortRecord[]): PortRecord[] {
  const rank: Record<PortState, number> = {
    'unclaimed-alive': 0,
    zombie: 1,
    'claimed-alive': 2,
    'claimed-idle': 3,
    free: 4,
  };
  return [...records].sort((a, b) => {
    const byRank = rank[a.state] - rank[b.state];
    if (byRank !== 0) return byRank;
    return a.port - b.port;
  });
}

/**
 * The action payload for the "kill" button on a port row.
 */
export function killPayload(record: PortRecord): Record<string, unknown> {
  return { type: 'kill', port: record.port, pid: record.process?.pid };
}

/**
 * The action payload for the "release" button on a claimed row.
 */
export function releasePayload(record: PortRecord): Record<string, unknown> {
  return { type: 'release', port: record.port, intentId: record.intentId ?? undefined };
}

/** Human-readable process summary for a row. */
export function processSummary(record: PortRecord): string {
  const proc = record.process;
  if (!proc) return '—';
  const cmd = proc.cmdline.length > 0 ? proc.cmdline.join(' ') : proc.name;
  const short = cmd.length > 60 ? `${cmd.slice(0, 57)}…` : cmd;
  return `${proc.name} (${String(proc.pid)}) — ${short}`;
}