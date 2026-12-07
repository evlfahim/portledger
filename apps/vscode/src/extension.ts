import * as vscode from 'vscode';
import { version } from '@portledger/core';

/**
 * PortLedger VS Code extension entry point.
 * TreeDataProvider, status bar, and code lens land in step 13.
 */
export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.setStatusBarMessage(`PortLedger v${version} — core loaded`, 5000),
  );
}

export function deactivate(): void {
  // nothing to clean up yet
}