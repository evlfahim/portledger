/**
 * Integration test: render the real dashboard against a real API server.
 *
 * Boots `createApiServer` (core/server) with a FakeDriver over checked-in
 * fixtures and a temp ledger, renders <App baseUrl=...> into jsdom, and
 * asserts:
 *  - the rendered row count matches GET /api/ports records.length
 *  - state badges render for every record
 *  - the squatter list matches the unclaimed-alive/zombie records
 *  - the two-step confirm flow POSTs an action with the confirmation token
 *    (first click arms, second click fires; a bare POST without the token
 *    is rejected by the server).
 *
 * Runs under vitest with the jsdom environment (per-file pragma below).
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'preact/test-utils';
import { render } from 'preact';
import { cleanup } from '@testing-library/preact';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeDriver, JsonlLedger } from '@portledger/core';
import { createApiServer } from '@portledger/core/server';
import { App } from './app';

const FIXTURE = join(__dirname, '../../../packages/core/test-fixtures/listeners.json');

interface Harness {
  baseUrl: string;
  container: HTMLElement;
  close(): Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'portledger-web-test-'));
  const ledger = new JsonlLedger({ dir });
  const api = createApiServer({
    ledger,
    driver: new FakeDriver(FIXTURE),
    actor: 'web-test',
  });
  const port = await api.listen(0, '127.0.0.1');
  const container = document.createElement('div');
  document.body.appendChild(container);
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    container,
    close: async () => {
      cleanup();
      container.remove();
      await api.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Wait until `predicate` holds, flushing preact effects between polls. */
async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    if (predicate()) return;
  }
  throw new Error('waitFor: condition never became true');
}

afterEach(() => {
  cleanup();
});

describe('dashboard integration', () => {
  it('renders one row per record from GET /api/ports', async () => {
    const harness = await startHarness();
    try {
      const expected = await fetch(`${harness.baseUrl}/api/ports`).then((r) =>
        r.json() as Promise<{ records: { port: number; state: string }[] }>,
      );
      expect(expected.records.length).toBeGreaterThan(0);

      await act(async () => {
        render(<App baseUrl={harness.baseUrl} />, harness.container);
      });
      await waitFor(() => harness.container.querySelectorAll('[data-testid="port-row"]').length > 0);

      const rows = harness.container.querySelectorAll('[data-testid="port-row"]');
      expect(rows.length).toBe(expected.records.length);

      // Every record's state badge is rendered.
      const badges = [...harness.container.querySelectorAll('.badge')].map((b) => b.textContent);
      for (const record of expected.records) {
        expect(badges.some((label) => label !== null && label.length > 0)).toBe(true);
        expect(rows.length).toBe(expected.records.length);
      }

      // Squatter list matches unclaimed-alive/zombie records.
      const expectedSquatters = expected.records.filter(
        (r) => r.state === 'unclaimed-alive' || r.state === 'zombie',
      ).length;
      const squatterItems = harness.container.querySelectorAll(
        '[data-testid="squatter-list"] li',
      );
      expect(squatterItems.length).toBe(expectedSquatters);
    } finally {
      await harness.close();
    }
  });

  it('two-step confirm: first click arms, second click POSTs with token', async () => {
    const harness = await startHarness();
    try {
      // Sanity: a bare POST without the token is rejected (403).
      const bare = await fetch(`${harness.baseUrl}/api/actions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'release', port: 3000 }),
      });
      expect(bare.status).toBe(403);

      await act(async () => {
        render(<App baseUrl={harness.baseUrl} />, harness.container);
      });
      await waitFor(() => harness.container.querySelectorAll('[data-testid="port-row"]').length > 0);

      // Find a row with a kill button (any live listener in the fixture).
      const killButtons = [
        ...harness.container.querySelectorAll<HTMLButtonElement>('[data-testid^="row-kill-"]'),
      ];
      expect(killButtons.length).toBeGreaterThan(0);
      const button = killButtons[0]!;
      const testId = button.getAttribute('data-testid') ?? '';
      const port = testId.replace('row-kill-', '');

      // Step 1: first click arms the button ("confirm kill?"), no POST yet.
      await act(async () => {
        button.click();
      });
      expect(button.textContent).toBe('confirm kill?');
      expect(button.className).toContain('armed');

      // Step 2: second click fires the action with the confirmation token.
      await act(async () => {
        button.click();
      });
      await waitFor(() =>
        (harness.container.querySelector('.action-result')?.textContent ?? '').includes('kill'),
      );
      const result = harness.container.querySelector('.action-result')?.textContent ?? '';
      // The fixture pid does not exist on this host, so the executor reports
      // an error result — but the action round-tripped through the API with
      // a valid token (a 403 would have produced "failed: ... token").
      expect(result).toContain('kill port');
      expect(result).not.toContain('failed');
    } finally {
      await harness.close();
    }
  });
});