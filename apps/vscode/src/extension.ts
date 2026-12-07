/**
 * PortLedger VS Code extension — a thin adapter over @portledger/core.
 *
 * Everything interesting (scan, triage, conflicts) happens in core; this
 * file only wires core results into VS Code UI primitives:
 *
 *  - a TreeDataProvider over scan results (ports grouped by triage state)
 *  - a status-bar item showing the live conflict count
 *  - a code lens on `.portledger.json` showing live claimant status
 *  - commands: refresh, reserve, release, kill (all with confirmation)
 *
 * The module never touches a port or a process directly — it calls
 * `scanPorts()` / `reserve()` / `release()` / `executeAction()` from core.
 */
import * as vscode from 'vscode';
import {
  JsonlLedger,
  defaultDriver,
  detectConflicts,
  executeAction,
  release,
  reserve,
  resolveProject,
  triage,
  version,
  type Claim,
  type Conflict,
  type PortRecord,
  type ScannerDriver,
} from '@portledger/core';

// ---------------------------------------------------------------------------
// Scan pipeline (mirrors the CLI's runScan, over core primitives)
// ---------------------------------------------------------------------------

export interface ScanResult {
  scannedAt: string;
  driver: string;
  records: PortRecord[];
  conflicts: Conflict[];
}

/**
 * Run the full core pipeline: scan listeners, attribute projects, triage
 * states, detect conflicts. Pure core calls — injectable driver for tests.
 */
export async function scanPorts(
  driver: ScannerDriver,
  ledger: JsonlLedger,
): Promise<ScanResult> {
  const listeners = await driver.scan();
  const intents = ledger.activeIntents();

  const claims = new Map<string, Claim>();
  const projectByPort = new Map<number, { name: string; repoRoot: string }>();
  for (const listener of listeners) {
    const cwd = listener.process?.cwd;
    if (!cwd) continue;
    const project = resolveProject(cwd);
    if (!project) continue;
    if (!projectByPort.has(listener.port)) {
      projectByPort.set(listener.port, {
        name: project.name,
        repoRoot: project.repoRoot,
      });
    }
    for (const claim of project.claims) {
      if (!claims.has(claim.source)) claims.set(claim.source, claim);
    }
  }

  const records = triage(listeners, intents, [...claims.values()]);
  for (const record of records) {
    const attribution = projectByPort.get(record.port);
    if (attribution) {
      record.project = attribution.name;
      record.repoRoot = attribution.repoRoot;
    }
  }
  return {
    scannedAt: new Date().toISOString(),
    driver: driver.name,
    records,
    conflicts: detectConflicts(records, intents),
  };
}

// ---------------------------------------------------------------------------
// Tree data provider
// ---------------------------------------------------------------------------

/** Tree node kinds. */
export type NodeKind = 'group' | 'port' | 'detail';

export class PortNode {
  constructor(
    readonly kind: NodeKind,
    readonly label: string,
    readonly description: string,
    /** Present on 'group' nodes: the triage state this group covers. */
    readonly state: string | null,
    /** Present on 'port' nodes: the underlying record. */
    readonly record: PortRecord | null,
  ) {}
}

/** Triage groups shown in the tree, in display order. */
export const GROUP_ORDER: ReadonlyArray<{ state: string; label: string }> = [
  { state: 'claimed-alive', label: 'Claimed · alive' },
  { state: 'claimed-idle', label: 'Claimed · idle' },
  { state: 'unclaimed-alive', label: 'Squatters (unclaimed)' },
  { state: 'zombie', label: 'Zombies' },
];

/**
 * TreeDataProvider over scan results. Ports are grouped by triage state;
 * each port node expands to its detail lines (process, project, claims).
 */
export class PortTreeProvider
  implements vscode.TreeDataProvider<PortNode>
{
  private result: ScanResult = {
    scannedAt: '',
    driver: '',
    records: [],
    conflicts: [],
  };

  private readonly emitter = new vscode.EventEmitter<PortNode | undefined>();
  readonly onDidChangeTreeData: vscode.Event<PortNode | undefined> =
    this.emitter.event;

  /** Replace the scan result and refresh the tree. */
  update(result: ScanResult): void {
    this.result = result;
    this.emitter.fire(undefined);
  }

  getTreeItem(element: PortNode): vscode.TreeItem {
    const collapsible =
      element.kind === 'group'
        ? vscode.TreeItemCollapsibleState.Expanded
        : element.kind === 'port'
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, collapsible);
    item.description = element.description;
    if (element.kind === 'port' && element.record !== null) {
      item.contextValue = `port:${element.record.state}`;
      item.tooltip = describeRecord(element.record);
    }
    return item;
  }

  getChildren(element?: PortNode): PortNode[] {
    if (element === undefined) {
      // Root: one group node per triage state that has records.
      const groups: PortNode[] = [];
      for (const group of GROUP_ORDER) {
        const count = this.result.records.filter(
          (r) => r.state === group.state,
        ).length;
        if (count > 0) {
          groups.push(
            new PortNode(
              'group',
              group.label,
              `${String(count)} port${count === 1 ? '' : 's'}`,
              group.state,
              null,
            ),
          );
        }
      }
      return groups;
    }
    if (element.kind === 'group' && element.state !== null) {
      return this.result.records
        .filter((r) => r.state === element.state)
        .map((record) => new PortNode('port', `:${String(record.port)}`, describeRecord(record), null, record));
    }
    if (element.kind === 'port' && element.record !== null) {
      return detailNodes(element.record);
    }
    return [];
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

function describeRecord(record: PortRecord): string {
  const parts: string[] = [`port ${String(record.port)} (${record.state})`];
  if (record.process !== null) {
    parts.push(`pid ${String(record.process.pid)} ${record.process.name}`);
  }
  if (record.project !== null) parts.push(`project ${record.project}`);
  for (const claim of record.claimants) {
    parts.push(`claim: ${claim.owner}/${claim.project}`);
  }
  return parts.join(' · ');
}

function detailNodes(record: PortRecord): PortNode[] {
  const nodes: PortNode[] = [];
  if (record.process !== null) {
    nodes.push(
      new PortNode(
        'detail',
        `pid ${String(record.process.pid)}`,
        record.process.name,
        null,
        null,
      ),
    );
  }
  if (record.project !== null) {
    nodes.push(new PortNode('detail', 'project', record.project, null, null));
  }
  if (record.intentId !== null) {
    nodes.push(
      new PortNode('detail', 'intent', record.intentId, null, null),
    );
  }
  for (const claim of record.claimants) {
    nodes.push(
      new PortNode(
        'detail',
        `claim ${claim.owner}`,
        claim.project,
        null,
        null,
      ),
    );
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Status bar
// ---------------------------------------------------------------------------

export class ConflictStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100,
    );
    this.item.command = 'portledger.refresh';
    this.item.tooltip = 'PortLedger — click to refresh the port tree';
  }

  /** Update the label from the latest scan result. */
  update(result: ScanResult): void {
    const count = result.conflicts.length;
    if (count === 0) {
      this.item.text = '$(pass) PortLedger: no conflicts';
      this.item.backgroundColor = undefined;
    } else {
      this.item.text = `$(warning) PortLedger: ${String(count)} conflict${count === 1 ? '' : 's'}`;
      this.item.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.warningBackground',
      );
    }
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
  }
}

// ---------------------------------------------------------------------------
// Code lens on .portledger.json
// ---------------------------------------------------------------------------

/**
 * Code lens provider for `.portledger.json`: shows live claimant status
 * per declared port (who is listening, whether an intent backs it).
 */
export class ClaimsFileCodeLensProvider implements vscode.CodeLensProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses: vscode.Event<void> = this.emitter.event;

  private result: ScanResult | null = null;

  update(result: ScanResult): void {
    this.result = result;
    this.emitter.fire();
  }

  provideCodeLenses(
    document: vscode.TextDocument,
  ): vscode.CodeLens[] {
    if (!document.fileName.endsWith('.portledger.json')) return [];
    if (this.result === null) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(document.getText());
    } catch {
      return [];
    }
    if (typeof parsed !== 'object' || parsed === null) return [];
    const ports = (parsed as { ports?: unknown }).ports;
    if (!Array.isArray(ports)) return [];

    const lenses: vscode.CodeLens[] = [];
    const text = document.getText();
    for (const entry of ports) {
      if (typeof entry !== 'number') continue;
      const record = this.result.records.find((r) => r.port === entry);
      const offset = text.indexOf(String(entry));
      if (offset < 0) continue;
      const pos = document.positionAt(offset);
      const range = new vscode.Range(pos, pos);
      lenses.push(
        new vscode.CodeLens(range, {
          title: describePortLens(record, entry),
          command: 'portledger.refresh',
        }),
      );
    }
    return lenses;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Pure helper: the lens label for one declared port. Exported for tests. */
export function describePortLens(
  record: PortRecord | undefined,
  port: number,
): string {
  if (record === undefined) return `port ${String(port)}: not seen in scan`;
  const listeners =
    record.process !== null
      ? `pid ${String(record.process.pid)} (${record.process.name})`
      : 'nothing listening';
  const claimants =
    record.claimants.length > 0
      ? record.claimants.map((c) => `${c.owner}/${c.project}`).join(', ')
      : 'no declared claimants';
  return `port ${String(port)}: ${record.state} · ${listeners} · claims: ${claimants}`;
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

/** Where the ledger lives, matching the CLI default. */
function ledgerDir(): string {
  return (
    process.env['PORTLEDGER_DIR'] ??
    `${process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.'}/.portledger`
  );
}

export function activate(context: vscode.ExtensionContext): void {
  const ledger = new JsonlLedger({ dir: ledgerDir() });
  const driver = defaultDriver();

  const provider = new PortTreeProvider();
  const statusBar = new ConflictStatusBar();
  const lensProvider = new ClaimsFileCodeLensProvider();

  context.subscriptions.push(
    provider,
    statusBar,
    lensProvider,
    vscode.window.registerTreeDataProvider('portledger.ports', provider),
    vscode.languages.registerCodeLensProvider(
      { language: 'json', pattern: '**/.portledger.json' },
      lensProvider,
    ),
  );

  async function refresh(): Promise<void> {
    try {
      const result = await scanPorts(driver, ledger);
      provider.update(result);
      statusBar.update(result);
      lensProvider.update(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`PortLedger scan failed: ${message}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('portledger.refresh', refresh),
    vscode.commands.registerCommand('portledger.reserve', async () => {
      const portInput = await vscode.window.showInputBox({
        prompt: 'Port to reserve',
        validateInput: (v) =>
          /^\d+$/.test(v) ? undefined : 'Enter a numeric port',
      });
      if (portInput === undefined) return;
      const project = await vscode.window.showInputBox({
        prompt: 'Project name',
      });
      if (project === undefined) return;
      const why = await vscode.window.showInputBox({
        prompt: 'Why is this port reserved? (the intent)',
      });
      if (why === undefined) return;
      const actor = process.env['USER'] ?? process.env['USERNAME'] ?? 'vscode';
      const intent = reserve(ledger, {
        port: Number.parseInt(portInput, 10),
        project,
        why,
        ttlMs: 8 * 60 * 60 * 1000, // 8h default TTL
        createdBy: actor,
      });
      vscode.window.showInformationMessage(
        `Reserved port ${portInput} for ${project} (${intent.id})`,
      );
      await refresh();
    }),
    vscode.commands.registerCommand('portledger.release', async () => {
      const intents = ledger.activeIntents();
      if (intents.length === 0) {
        vscode.window.showInformationMessage('No active intents to release');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        intents.map((i) => ({
          label: `:${String(i.port)} ${i.project}`,
          description: i.why,
          intent: i,
        })),
      );
      if (picked === undefined) return;
      release(ledger, picked.intent.id);
      vscode.window.showInformationMessage(
        `Released intent ${picked.intent.id}`,
      );
      await refresh();
    }),
    vscode.commands.registerCommand('portledger.kill', async () => {
      const squatters = (await scanPorts(driver, ledger)).records.filter(
        (r) => r.state === 'unclaimed-alive' || r.state === 'zombie',
      );
      if (squatters.length === 0) {
        vscode.window.showInformationMessage('No squatters to kill');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        squatters.map((r) => ({
          label: `:${String(r.port)}`,
          description:
            r.process !== null
              ? `pid ${String(r.process.pid)} ${r.process.name}`
              : r.state,
          record: r,
        })),
      );
      if (picked === undefined) return;
      const confirm = await vscode.window.showWarningMessage(
        `Kill port ${String(picked.record.port)}?`,
        { modal: true, detail: 'This sends SIGTERM then SIGKILL to the process tree.' },
        'Kill',
      );
      if (confirm !== 'Kill') return;
      const actor = process.env['USER'] ?? process.env['USERNAME'] ?? 'vscode';
      const listeners = await driver.scan();
      const action = await executeAction(
        'kill',
        { port: picked.record.port, listeners },
        { ledger, actor },
      );
      vscode.window.showInformationMessage(
        `Kill ${action.type} on port ${String(picked.record.port)}: ${action.result}`,
      );
      await refresh();
    }),
  );

  // Initial scan + periodic refresh.
  void refresh();
  const interval = setInterval(() => void refresh(), 30_000);
  context.subscriptions.push(new vscode.Disposable(() => clearInterval(interval)));
}

export function deactivate(): void {
  // All disposables are tracked via context.subscriptions.
}