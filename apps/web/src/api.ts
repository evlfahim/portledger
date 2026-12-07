/**
 * Typed client for the PortLedger localhost HTTP API.
 *
 * The dashboard never touches node primitives — every read/write goes
 * through these fetch wrappers against the `portledger serve` API.
 */
import type { Action, Conflict, PortRecord } from '@portledger/core';

export interface PortsResponse {
  scannedAt: string;
  driver: string;
  records: PortRecord[];
}

export interface ConflictsResponse {
  scannedAt: string;
  driver: string;
  conflicts: Conflict[];
}

export interface ConfirmTokenResponse {
  confirmToken: string;
}

export interface ActionResponse {
  action: Action;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function json<T>(res: Response): Promise<T> {
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      body !== null && typeof body === 'object' && 'error' in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${String(res.status)}`;
    throw new ApiError(res.status, message);
  }
  return body as T;
}

export function fetchPorts(baseUrl = ''): Promise<PortsResponse> {
  return fetch(`${baseUrl}/api/ports`).then((r) => json<PortsResponse>(r));
}

export function fetchConflicts(baseUrl = ''): Promise<ConflictsResponse> {
  return fetch(`${baseUrl}/api/conflicts`).then((r) => json<ConflictsResponse>(r));
}

export function fetchConfirmToken(baseUrl = ''): Promise<string> {
  return fetch(`${baseUrl}/api/confirm-token`).then(async (r) => {
    const body = await json<ConfirmTokenResponse>(r);
    return body.confirmToken;
  });
}

/**
 * POST an action. Two-step confirm is the caller's job (the UI requires an
 * explicit "confirm" click); this client only handles the transport and the
 * confirmation-token handshake the server requires.
 */
export async function postAction(
  payload: Record<string, unknown>,
  baseUrl = '',
): Promise<Action> {
  const res = await fetch(`${baseUrl}/api/actions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await json<ActionResponse>(res);
  return body.action;
}