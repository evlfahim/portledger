/**
 * Mocked `vscode` module for extension tests.
 *
 * Aliased over the real `vscode` package via vitest's resolve.alias so the
 * extension can be activated without a real VS Code instance. The exported
 * `__mocks__` helpers let tests inspect what was registered.
 */

type Handler = (...args: unknown[]) => unknown;

export const registeredCommands = new Map<string, Handler>();
export const registeredTreeProviders = new Map<string, unknown>();
export const registeredCodeLensProviders: Array<{
  selector: unknown;
  provider: unknown;
}> = [];
export const statusBarItems: MockStatusBarItem[] = [];

export class MockStatusBarItem {
  text = '';
  tooltip = '';
  command: string | undefined;
  backgroundColor: unknown;
  shown = false;
  disposed = false;
  show(): void {
    this.shown = true;
  }
  dispose(): void {
    this.disposed = true;
  }
}

export class MockTreeItem {
  label: string;
  collapsibleState: number;
  description: string | undefined;
  tooltip: string | undefined;
  contextValue: string | undefined;
  constructor(label: string, collapsibleState: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

export class MockCodeLens {
  constructor(
    public range: unknown,
    public command?: { title: string; command: string },
  ) {}
}

export class MockRange {
  constructor(
    public start: unknown,
    public end: unknown,
  ) {}
}

export class MockDisposable {
  constructor(private readonly call: () => void) {}
  dispose(): void {
    this.call();
  }
}

export class MockEventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];
  readonly event = (listener: (value: T) => void): { dispose: () => void } => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((l) => l !== listener);
      },
    };
  };
  fire(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export const EventEmitter = MockEventEmitter;
export const TreeItem = MockTreeItem;
export const CodeLens = MockCodeLens;
export const Range = MockRange;
export const Disposable = MockDisposable;

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
};

export const StatusBarAlignment = { Left: 1, Right: 2 };

export class ThemeColor {
  constructor(public id: string) {}
}

export const window = {
  createStatusBarItem: () => {
    const item = new MockStatusBarItem();
    statusBarItems.push(item);
    return item;
  },
  registerTreeDataProvider: (id: string, provider: unknown) => {
    registeredTreeProviders.set(id, provider);
    return new MockDisposable(() => registeredTreeProviders.delete(id));
  },
  showErrorMessage: () => undefined,
  showInformationMessage: () => undefined,
  showWarningMessage: async () => undefined,
  showInputBox: async () => undefined,
  showQuickPick: async () => undefined,
  setStatusBarMessage: () => new MockDisposable(() => {}),
};

export const commands = {
  registerCommand: (id: string, handler: Handler) => {
    registeredCommands.set(id, handler);
    return new MockDisposable(() => registeredCommands.delete(id));
  },
};

export const languages = {
  registerCodeLensProvider: (selector: unknown, provider: unknown) => {
    registeredCodeLensProviders.push({ selector, provider });
    return new MockDisposable(() => {
      const i = registeredCodeLensProviders.findIndex(
        (entry) => entry.provider === provider,
      );
      if (i >= 0) registeredCodeLensProviders.splice(i, 1);
    });
  },
};