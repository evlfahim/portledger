/**
 * Mocked-extension-host tests for the PortLedger VS Code extension.
 *
 * The `vscode` module is aliased to test/vscode-mock.ts (see vitest.config.ts)
 * so the extension can be activated and exercised without a real VS Code
 * instance. The scan pipeline is driven by a FakeDriver over the checked-in
 * fixtures, so no real ports are touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeDriver, JsonlLedger, type Listener } from '@portledger/core';
import {
  registeredCommands,
  registeredCodeLensProviders,
  registeredTreeProviders,
  statusBarItems,
  type MockStatusBarItem,
} from '../test/vscode-mock';

import {
  activate,
  ClaimsFileCodeLensProvider,
  ConflictStatusBar,
  describePortLens,
  GROUP_ORDER,
  PortNode,
  PortTreeProvider,
  scanPorts,
  type ScanResult,
} from './extension';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FIXTURES = join(__dirname, '..', '..', '..', 'packages', 'core', 'test-fixtures');

function makeListener(overrides: Partial<Listener> = {}): Listener {
  return {
    port: 3000,
    protocol: 'tcp',
    address: '127.0.0.1',
    pid: 4242,
    process: {
      pid: 4242,
      ppid: 1,
      name: 'node',
      cmdline: ['node', 'server.js'],
      cwd: null,
      startedAt: null,
    },
    ...overrides,
  };
}

let ledgerDir: string;
let ledger: JsonlLedger;

beforeEach(() => {
  ledgerDir = mkdtempSync(join(tmpdir(), 'portledger-vscode-'));
  ledger = new JsonlLedger({ dir: ledgerDir });
  registeredCommands.clear();
  registeredTreeProviders.clear();
  registeredCodeLensProviders.length = 0;
  statusBarItems.length = 0;
});

afterEach(() => {
  rmSync(ledgerDir, { recursive: true, force: true });
});

function makeContext() {
  const subscriptions: Array<{ dispose: () => void }> = [];
  return { subscriptions };
}

// ---------------------------------------------------------------------------
// scanPorts over the core pipeline
// ---------------------------------------------------------------------------

describe('scanPorts (core pipeline over a FakeDriver)', () => {
  it('triages fixture listeners and detects a squatter conflict', async () => {
    const driver = new FakeDriver(join(FIXTURES, 'listeners.json'));
    const result = await scanPorts(driver, ledger);

    expect(result.driver).toBe('fake');
    expect(result.records.map((r) => r.port)).toEqual([3000, 5173]);
    // No intents in a fresh ledger: both listeners are unclaimed squatters.
    for (const record of result.records) {
      expect(record.state).toBe('unclaimed-alive');
    }
    expect(result.conflicts).toHaveLength(2);
    expect(result.conflicts.every((c) => c.kind === 'squatter')).toBe(true);
  });

  it('flags a port as claimed-alive once an intent is reserved', async () => {
    ledger.reserveIntent({
      port: 3000,
      project: 'api',
      why: 'dev server',
      ttlMs: null,
      createdBy: 'alice',
    });
    const driver = new FakeDriver(join(FIXTURES, 'listeners.json'));
    const result = await scanPorts(driver, ledger);

    const port3000 = result.records.find((r) => r.port === 3000);
    expect(port3000?.state).toBe('claimed-alive');
    expect(port3000?.intentId).not.toBeNull();
    // 5173 is still a squatter.
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]?.port).toBe(5173);
  });
});

// ---------------------------------------------------------------------------
// TreeDataProvider
// ---------------------------------------------------------------------------

describe('PortTreeProvider', () => {
  it('groups records by triage state at the root', () => {
    const provider = new PortTreeProvider();
    provider.update({
      scannedAt: new Date().toISOString(),
      driver: 'fake',
      records: [
        {
          port: 3000,
          protocol: 'tcp',
          address: '127.0.0.1',
          process: makeListener().process,
          project: 'api',
          repoRoot: null,
          state: 'claimed-alive',
          intentId: 'i-1',
          claimants: [],
          firstSeenAt: '',
          lastSeenAt: '',
        },
        {
          port: 5173,
          protocol: 'tcp',
          address: '0.0.0.0',
          process: null,
          project: null,
          repoRoot: null,
          state: 'unclaimed-alive',
          intentId: null,
          claimants: [],
          firstSeenAt: '',
          lastSeenAt: '',
        },
      ],
      conflicts: [],
    });

    const groups = provider.getChildren();
    expect(groups.map((g) => g.state)).toEqual([
      'claimed-alive',
      'unclaimed-alive',
    ]);
    expect(groups[0]?.label).toBe('Claimed · alive');

    const ports = provider.getChildren(groups[0]);
    expect(ports).toHaveLength(1);
    expect(ports[0]?.label).toBe(':3000');
    expect(ports[0]?.record?.project).toBe('api');

    const details = provider.getChildren(ports[0]);
    expect(details.map((d) => d.label)).toContain('project');
    expect(details.map((d) => d.label)).toContain('intent');
  });

  it('produces TreeItems with context values per state', () => {
    const provider = new PortTreeProvider();
    const node = new PortNode(
      'port',
      ':3000',
      'desc',
      null,
      {
        port: 3000,
        protocol: 'tcp',
        address: '127.0.0.1',
        process: null,
        project: null,
        repoRoot: null,
        state: 'zombie',
        intentId: null,
        claimants: [],
        firstSeenAt: '',
        lastSeenAt: '',
      },
    );
    const item = provider.getTreeItem(node);
    expect(item.contextValue).toBe('port:zombie');
  });
});

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

describe('ConflictStatusBar', () => {
  it('shows the conflict count and hides the warning color at zero', () => {
    const bar = new ConflictStatusBar();
    const empty: ScanResult = {
      scannedAt: '',
      driver: 'fake',
      records: [],
      conflicts: [],
    };
    bar.update(empty);
    expect(bar['item'].text).toContain('no conflicts');
    expect((bar['item'] as unknown as MockStatusBarItem).shown).toBe(true);

    bar.update({
      ...empty,
      conflicts: [
        {
          port: 3000,
          kind: 'squatter',
          claimants: [],
          suggestedWinner: null,
          suggestedPort: null,
        },
        {
          port: 5173,
          kind: 'zombie',
          claimants: [],
          suggestedWinner: null,
          suggestedPort: null,
        },
      ],
    });
    expect(bar['item'].text).toBe('$(warning) PortLedger: 2 conflicts');
    expect(bar['item'].backgroundColor).toBeDefined();
    bar.dispose();
    expect((bar['item'] as unknown as MockStatusBarItem).disposed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Code lens
// ---------------------------------------------------------------------------

describe('ClaimsFileCodeLensProvider', () => {
  function makeDocument(fileName: string, text: string) {
    return {
      fileName,
      getText: () => text,
      positionAt: (offset: number) => ({ line: 0, character: offset }),
    };
  }

  it('produces one lens per declared port with live status', () => {
    const provider = new ClaimsFileCodeLensProvider();
    provider.update({
      scannedAt: '',
      driver: 'fake',
      records: [
        {
          port: 3000,
          protocol: 'tcp',
          address: '127.0.0.1',
          process: makeListener().process,
          project: 'api',
          repoRoot: null,
          state: 'claimed-alive',
          intentId: 'i-1',
          claimants: [
            {
              project: 'api',
              owner: 'alice',
              ports: [3000],
              source: '/repo/.portledger.json',
              declaredAt: null,
            },
          ],
          firstSeenAt: '',
          lastSeenAt: '',
        },
      ],
      conflicts: [],
    });

    const doc = makeDocument(
      '/repo/.portledger.json',
      JSON.stringify({ project: 'api', owner: 'alice', ports: [3000, 3001] }),
    );
    const lenses = provider.provideCodeLenses(doc as never);
    expect(lenses).toHaveLength(2);
    expect(lenses[0]?.command?.title).toContain('claimed-alive');
    expect(lenses[0]?.command?.title).toContain('alice/api');
    expect(lenses[1]?.command?.title).toContain('not seen in scan');
  });

  it('ignores documents that are not .portledger.json', () => {
    const provider = new ClaimsFileCodeLensProvider();
    provider.update({
      scannedAt: '',
      driver: 'fake',
      records: [],
      conflicts: [],
    });
    const doc = makeDocument('/repo/package.json', '{"ports":[3000]}');
    expect(provider.provideCodeLenses(doc as never)).toHaveLength(0);
  });

  it('describePortLens is a pure function over records', () => {
    expect(describePortLens(undefined, 3000)).toBe('port 3000: not seen in scan');
    const label = describePortLens(
      {
        port: 3000,
        protocol: 'tcp',
        address: '127.0.0.1',
        process: makeListener().process,
        project: 'api',
        repoRoot: null,
        state: 'unclaimed-alive',
        intentId: null,
        claimants: [],
        firstSeenAt: '',
        lastSeenAt: '',
      },
      3000,
    );
    expect(label).toContain('unclaimed-alive');
    expect(label).toContain('pid 4242');
    expect(label).toContain('no declared claimants');
  });
});

// ---------------------------------------------------------------------------
// Activation against the mocked extension host
// ---------------------------------------------------------------------------

describe('activate (mocked extension host)', () => {
  it('registers the tree, status bar, code lens, and commands', () => {
    const context = makeContext();
    activate(context as never);

    expect(registeredTreeProviders.has('portledger.ports')).toBe(true);
    expect(registeredCodeLensProviders).toHaveLength(1);
    expect(registeredCommands.has('portledger.refresh')).toBe(true);
    expect(registeredCommands.has('portledger.reserve')).toBe(true);
    expect(registeredCommands.has('portledger.release')).toBe(true);
    expect(registeredCommands.has('portledger.kill')).toBe(true);
    expect(statusBarItems).toHaveLength(1);

    // Cleanup: disposing the context disposes everything registered.
    for (const sub of context.subscriptions) sub.dispose();
    expect(registeredCommands.size).toBe(0);
    expect(registeredTreeProviders.size).toBe(0);
    expect(registeredCodeLensProviders).toHaveLength(0);
    expect((statusBarItems[0] as MockStatusBarItem).disposed).toBe(true);
  });

  it('group order matches the documented triage states', () => {
    expect(GROUP_ORDER.map((g) => g.state)).toEqual([
      'claimed-alive',
      'claimed-idle',
      'unclaimed-alive',
      'zombie',
    ]);
  });
});