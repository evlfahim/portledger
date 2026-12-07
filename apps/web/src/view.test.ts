/**
 * Unit tests for the pure dashboard view helpers (apps/web/src/view.ts).
 *
 * These run in plain node (no jsdom): the components are thin wrappers over
 * these functions, so testing them here covers the data shaping the UI does.
 */
import { describe, expect, it } from 'vitest';
import type { Conflict, PortRecord, PortState } from '@portledger/core';
import {
  CONFLICT_CELL,
  STATE_BADGE,
  buildHeatmap,
  isSquatter,
  killPayload,
  processSummary,
  releasePayload,
  sortRecords,
} from './view';

function record(port: number, state: PortState, overrides: Partial<PortRecord> = {}): PortRecord {
  return {
    port,
    protocol: 'tcp',
    address: '127.0.0.1',
    process: {
      pid: 4242,
      ppid: 1,
      name: 'node',
      cmdline: ['node', 'server.js'],
      cwd: '/tmp/repo',
      startedAt: null,
    },
    project: 'demo',
    repoRoot: '/tmp/repo',
    state,
    intentId: null,
    claimants: [],
    firstSeenAt: new Date(0).toISOString(),
    lastSeenAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function conflict(port: number, kind: Conflict['kind']): Conflict {
  return {
    port,
    kind,
    claimants: [],
    suggestedWinner: null,
    suggestedPort: port + 1,
  };
}

describe('STATE_BADGE', () => {
  it('covers every triage state with a label and class', () => {
    const states: PortState[] = [
      'claimed-alive',
      'claimed-idle',
      'unclaimed-alive',
      'zombie',
      'free',
    ];
    for (const state of states) {
      const badge = STATE_BADGE[state];
      expect(badge).toBeDefined();
      expect(badge.label.length).toBeGreaterThan(0);
      expect(badge.className).toContain('badge');
    }
  });
});

describe('CONFLICT_CELL', () => {
  it('covers every conflict kind', () => {
    const kinds: Conflict['kind'][] = ['port-collision', 'squatter', 'zombie'];
    for (const kind of kinds) {
      const cell = CONFLICT_CELL[kind];
      expect(cell).toBeDefined();
      expect(cell.className).toContain('heat');
    }
  });
});

describe('isSquatter', () => {
  it('flags unclaimed-alive and zombie records only', () => {
    expect(isSquatter(record(3000, 'unclaimed-alive'))).toBe(true);
    expect(isSquatter(record(3001, 'zombie'))).toBe(true);
    expect(isSquatter(record(3002, 'claimed-alive'))).toBe(false);
    expect(isSquatter(record(3003, 'claimed-idle'))).toBe(false);
    expect(isSquatter(record(3004, 'free'))).toBe(false);
  });
});

describe('buildHeatmap', () => {
  it('maps ports to conflicts and returns sorted port list', () => {
    const conflicts = [conflict(5173, 'squatter'), conflict(3000, 'port-collision')];
    const { byPort, ports } = buildHeatmap(conflicts);
    expect(ports).toEqual([3000, 5173]);
    expect(byPort.get(3000)?.kind).toBe('port-collision');
    expect(byPort.get(5173)?.kind).toBe('squatter');
  });

  it('returns an empty heatmap for no conflicts', () => {
    const { byPort, ports } = buildHeatmap([]);
    expect(ports).toEqual([]);
    expect(byPort.size).toBe(0);
  });
});

describe('sortRecords', () => {
  it('puts squatters and zombies first, then by port', () => {
    const records = [
      record(5173, 'claimed-alive'),
      record(3000, 'unclaimed-alive'),
      record(4000, 'zombie'),
      record(8080, 'claimed-idle'),
    ];
    const sorted = sortRecords(records);
    expect(sorted.map((r) => r.port)).toEqual([3000, 4000, 5173, 8080]);
  });

  it('does not mutate the input array', () => {
    const records = [record(2, 'free'), record(1, 'zombie')];
    sortRecords(records);
    expect(records.map((r) => r.port)).toEqual([2, 1]);
  });
});

describe('action payloads', () => {
  it('kill payload carries port and pid', () => {
    const payload = killPayload(record(3000, 'unclaimed-alive'));
    expect(payload).toEqual({ type: 'kill', port: 3000, pid: 4242 });
  });

  it('release payload carries port and intentId', () => {
    const payload = releasePayload(record(3000, 'claimed-alive', { intentId: 'int_1' }));
    expect(payload).toEqual({ type: 'release', port: 3000, intentId: 'int_1' });
  });
});

describe('processSummary', () => {
  it('renders an em dash when there is no process', () => {
    expect(processSummary(record(3000, 'claimed-idle', { process: null }))).toBe('—');
  });

  it('includes pid and command line', () => {
    const summary = processSummary(record(3000, 'claimed-alive'));
    expect(summary).toContain('4242');
    expect(summary).toContain('node server.js');
  });

  it('truncates very long command lines', () => {
    const long = 'x'.repeat(100);
    const summary = processSummary(
      record(3000, 'claimed-alive', {
        process: { pid: 1, ppid: 0, name: 'node', cmdline: [long], cwd: null, startedAt: null },
      }),
    );
    expect(summary.length).toBeLessThan(100);
    expect(summary).toContain('…');
  });
});