/**
 * PortLedger dashboard — Preact adapter over the localhost HTTP API.
 *
 * Sections:
 *  - Port table with state badges (one row per PortRecord)
 *  - Conflict heatmap (one cell per conflicting port)
 *  - Squatter list (unclaimed-alive + zombie records)
 *  - Action buttons (kill / release) with a two-step confirm:
 *    click -> button flips to "confirm?" -> second click POSTs the action
 *    with the confirmation token fetched from GET /api/confirm-token.
 */
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { version } from '@portledger/core';
import type { Conflict, PortRecord } from '@portledger/core';
import {
  ApiError,
  fetchConflicts,
  fetchConfirmToken,
  fetchPorts,
  postAction,
} from './api';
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

interface DashboardState {
  records: PortRecord[];
  conflicts: Conflict[];
  scannedAt: string | null;
  driver: string | null;
  loading: boolean;
  error: string | null;
  lastActionResult: string | null;
}

const initialState: DashboardState = {
  records: [],
  conflicts: [],
  scannedAt: null,
  driver: null,
  loading: true,
  error: null,
  lastActionResult: null,
};

export interface AppProps {
  /**
   * Base URL of the PortLedger API server. Defaults to the page origin when
   * the dashboard is served from the API host, or to `window.PORTLEDGER_API`
   * when running from a different origin (e.g. `vite preview` during dev).
   */
  baseUrl?: string;
}

function defaultBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  const override = (window as unknown as { PORTLEDGER_API?: unknown }).PORTLEDGER_API;
  if (typeof override === 'string' && override !== '') return override;
  return window.location?.origin ?? '';
}

export function App({ baseUrl = defaultBaseUrl() }: AppProps) {
  const [state, setState] = useState<DashboardState>(initialState);
  // Two-step confirm: the key is `${port}:${action}`, the value is true once
  // the user has armed the button and is waiting for the confirming click.
  const [armed, setArmed] = useState<Record<string, boolean>>({});

  const refresh = useCallback(async () => {
    try {
      const [ports, conflicts] = await Promise.all([
        fetchPorts(baseUrl),
        fetchConflicts(baseUrl),
      ]);
      setState((prev) => ({
        ...prev,
        records: ports.records,
        conflicts: conflicts.conflicts,
        scannedAt: ports.scannedAt,
        driver: ports.driver,
        loading: false,
        error: null,
      }));
    } catch (err) {
      setState((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  /**
   * Two-step confirm handler. First click arms the button; the second click
   * (while armed) fetches the confirmation token and POSTs the action.
   */
  const handleAction = useCallback(
    async (
      key: string,
      payload: Record<string, unknown>,
      label: string,
    ): Promise<void> => {
      if (!armed[key]) {
        setArmed((prev) => ({ ...prev, [key]: true }));
        // Disarm after 4 seconds so a stray second click much later can't fire.
        setTimeout(() => {
          setArmed((prev) => {
            const next = { ...prev };
            delete next[key];
            return next;
          });
        }, 4000);
        return;
      }
      setArmed((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      try {
        const confirmToken = await fetchConfirmToken(baseUrl);
        const action = await postAction({ ...payload, confirmToken }, baseUrl);
        setState((prev) => ({
          ...prev,
          lastActionResult: `${label}: ${action.result} — ${action.detail}`,
        }));
        await refresh();
      } catch (err) {
        setState((prev) => ({
          ...prev,
          lastActionResult: `${label} failed: ${
            err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err)
          }`,
        }));
      }
    },
    [armed, baseUrl, refresh],
  );

  const sorted = useMemo(() => sortRecords(state.records), [state.records]);
  const squatters = useMemo(() => sorted.filter(isSquatter), [sorted]);
  const heatmap = useMemo(() => buildHeatmap(state.conflicts), [state.conflicts]);

  return (
    <main class="dashboard">
      <header>
        <h1>PortLedger</h1>
        <p class="subtitle">
          local-first port ledger — core v{version}
          {state.driver !== null ? (
            <span class="driver"> · driver: {state.driver}</span>
          ) : null}
          {state.scannedAt !== null ? (
            <span class="scanned"> · scanned {new Date(state.scannedAt).toLocaleTimeString()}</span>
          ) : null}
        </p>
        <button type="button" class="refresh" onClick={() => void refresh()}>
          Refresh
        </button>
      </header>

      {state.error !== null ? (
        <p class="error" role="alert">
          API unreachable: {state.error} — is <code>portledger serve</code> running?
        </p>
      ) : null}

      {state.lastActionResult !== null ? (
        <p class="action-result" role="status">
          {state.lastActionResult}
        </p>
      ) : null}

      <section class="panel" aria-label="conflict heatmap">
        <h2>Conflict heatmap</h2>
        {heatmap.ports.length === 0 ? (
          <p class="empty">No conflicts detected.</p>
        ) : (
          <div class="heatmap" data-testid="heatmap">
            {heatmap.ports.map((port) => {
              const conflict = heatmap.byPort.get(port);
              if (!conflict) return null;
              const cell = CONFLICT_CELL[conflict.kind];
              return (
                <div
                  key={port}
                  class={cell.className}
                  title={`port ${String(port)}: ${conflict.kind} — winner: ${
                    conflict.suggestedWinner ?? 'none'
                  }, next free: ${conflict.suggestedPort ?? 'none'}`}
                >
                  <span class="heat-port">{String(port)}</span>
                  <span class="heat-icon">{cell.label}</span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section class="panel" aria-label="squatter list">
        <h2>Squatters &amp; zombies ({String(squatters.length)})</h2>
        {squatters.length === 0 ? (
          <p class="empty">Nobody is squatting. 🎉</p>
        ) : (
          <ul class="squatter-list" data-testid="squatter-list">
            {squatters.map((record) => (
              <li key={record.port}>
                <strong>{String(record.port)}</strong>{' '}
                {record.project !== null ? record.project : '(unknown project)'} —{' '}
                {processSummary(record)}
                <button
                  type="button"
                  class={armed[`kill:${String(record.port)}`] ? 'danger armed' : 'danger'}
                  data-testid={`kill-${String(record.port)}`}
                  onClick={() =>
                    void handleAction(
                      `kill:${String(record.port)}`,
                      killPayload(record),
                      `kill port ${String(record.port)}`,
                    )
                  }
                >
                  {armed[`kill:${String(record.port)}`] ? 'confirm kill?' : 'kill'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="panel" aria-label="port table">
        <h2>Ports ({String(sorted.length)})</h2>
        {state.loading ? (
          <p class="empty">Scanning…</p>
        ) : (
          <table data-testid="port-table">
            <thead>
              <tr>
                <th>Port</th>
                <th>State</th>
                <th>Project</th>
                <th>Process</th>
                <th>Claimants</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((record) => {
                const badge = STATE_BADGE[record.state];
                const killKey = `kill:${String(record.port)}`;
                const releaseKey = `release:${String(record.port)}`;
                return (
                  <tr key={`${String(record.port)}:${record.address}`} data-testid="port-row">
                    <td class="port-cell">{String(record.port)}</td>
                    <td>
                      <span class={badge.className}>{badge.label}</span>
                    </td>
                    <td>{record.project ?? '—'}</td>
                    <td class="process-cell">{processSummary(record)}</td>
                    <td>
                      {record.claimants.length === 0
                        ? '—'
                        : record.claimants
                            .map((c) => `${c.owner}@${c.project}`)
                            .join(', ')}
                    </td>
                    <td class="actions-cell">
                      {record.process !== null ? (
                        <button
                          type="button"
                          class={armed[killKey] ? 'danger armed' : 'danger'}
                          data-testid={`row-kill-${String(record.port)}`}
                          onClick={() =>
                            void handleAction(
                              killKey,
                              killPayload(record),
                              `kill port ${String(record.port)}`,
                            )
                          }
                        >
                          {armed[killKey] ? 'confirm kill?' : 'kill'}
                        </button>
                      ) : null}
                      {record.intentId !== null ? (
                        <button
                          type="button"
                          class={armed[releaseKey] ? 'armed' : ''}
                          data-testid={`row-release-${String(record.port)}`}
                          onClick={() =>
                            void handleAction(
                              releaseKey,
                              releasePayload(record),
                              `release port ${String(record.port)}`,
                            )
                          }
                        >
                          {armed[releaseKey] ? 'confirm release?' : 'release'}
                        </button>
                      ) : null}
                      {record.process === null && record.intentId === null ? (
                        <span class="no-actions">—</span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}