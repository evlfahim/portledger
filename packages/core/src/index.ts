/**
 * @portledger/core — pure core logic.
 *
 * This package must never import DOM, HTTP, or CLI primitives.
 * CLI, web dashboard, and VS Code extension are thin adapters over
 * the pure functions exported here.
 */
export const version = '0.1.0';

export * from './types';
export * from './ledger';
export * from './scanner';
export * from './resolver';
export * from './intent';
export * from './actions';
export * from './watch';
export * from './history';

/** Placeholder for the pure scan API (implemented in step 3+). */
export interface CoreHealth {
  ok: boolean;
  version: string;
}

export function health(): CoreHealth {
  return { ok: true, version };
}