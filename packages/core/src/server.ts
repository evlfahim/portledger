/**
 * Localhost HTTP API server — the adapter layer the web dashboard talks to.
 *
 * This module is deliberately NOT part of the pure core (`index.ts`): it
 * imports node:http, so it lives beside the core and is exported from its
 * own entry point (`@portledger/core/server`). The pure core stays free of
 * HTTP primitives; the CLI, dashboard, and VS Code extension remain thin
 * adapters over the same pure functions.
 *
 * Endpoints:
 *   GET  /api/ports      -> { scannedAt, driver, records }
 *   GET  /api/conflicts  -> { scannedAt, driver, conflicts }
 *   POST /api/actions    -> { action }   (requires confirmation token)
 *   GET  /api/audit      -> { entries }  (audit-log tail)
 *
 * Security:
 *   - Binds to 127.0.0.1 only.
 *   - POST /api/actions requires a confirmation token: the client must
 *     first GET /api/confirm-token (read by any local process, but the
 *     token is regenerated on every server start), then send it back as
 *     `X-Confirm-Token` or in the JSON body. This two-step handshake makes
 *     destructive actions (kill/reassign) impossible to fire from a
 *     drive-by request (e.g. a malicious web page cannot read the token
 *     cross-origin, and simple requests cannot set custom headers).
 *   - Every executed action is appended to the ledger audit trail via
 *     executeAction; rejected requests are recorded as `meta` entries.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type {
  Action,
  ActionType,
  Claim,
  Conflict,
  Listener,
  PortRecord,
  ScannerDriver,
} from './types';
import { detectConflicts, triage } from './intent';
// NOTE: JsonlLedger is imported from './ledger' (not re-exported through
// './index') so tsup keeps a single declaration chunk shared with the main
// entry point. Re-exporting it via index would fork two structurally
// identical but nominally incompatible class declarations in the .d.ts
// output, breaking consumers that pass a JsonlLedger to createApiServer.
import type { JsonlLedger } from './ledger';
import { executeAction } from './actions';
import { resolveProject } from './resolver';

/** Maximum accepted request body size (bytes). */
const MAX_BODY_BYTES = 64 * 1024;

export interface ApiServerOptions {
  /** Ledger backing intents and the audit trail. Required. */
  ledger: JsonlLedger;
  /** Scanner driver used for /api/ports and /api/conflicts. Required. */
  driver: ScannerDriver;
  /** Who performed actions initiated over HTTP. Default "http-api". */
  actor?: string;
  /**
   * Pids never signalled by kill actions issued through the API (e.g. the
   * server process itself and its ancestors).
   */
  excludePids?: readonly number[];
  /**
   * Override the confirmation token (tests). Default: random 32-hex chars
   * generated at server start.
   */
  confirmToken?: string;
}

export interface ApiServer {
  /** The underlying node:http server (for tests / lifecycle control). */
  server: Server;
  /** The confirmation token required by POST /api/actions. */
  readonly confirmToken: string;
  /** Start listening. Pass port 0 for an ephemeral port. */
  listen(port: number, host?: string): Promise<number>;
  /** Stop the server and wait for it to close. */
  close(): Promise<void>;
}

/** The scan pipeline shared by /api/ports and /api/conflicts. */
export interface ScanSnapshot {
  scannedAt: string;
  driver: string;
  records: PortRecord[];
  conflicts: Conflict[];
}

/** Run the full attribution pipeline: listeners -> triage -> conflicts. */
export async function buildSnapshot(
  driver: ScannerDriver,
  ledger: JsonlLedger,
): Promise<ScanSnapshot> {
  const listeners = await driver.scan();
  const intents = ledger.activeIntents();

  // Attribute each listener to a project and collect claims (deduped by
  // claims-file source so shared repos only contribute one claim each).
  const claims = new Map<string, Claim>();
  const projectByPort = new Map<number, { name: string; repoRoot: string }>();
  for (const listener of listeners) {
    const cwd = listener.process?.cwd;
    if (!cwd) continue;
    const project = resolveProjectSafe(cwd);
    if (!project) continue;
    if (!projectByPort.has(listener.port)) {
      projectByPort.set(listener.port, { name: project.name, repoRoot: project.repoRoot });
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

function resolveProjectSafe(cwd: string) {
  try {
    return resolveProject(cwd);
  } catch {
    return null;
  }
}

/** POST /api/actions body shape. */
export interface ActionRequestBody {
  type: ActionType;
  /** kill: explicit pid. */
  pid?: number;
  /** kill: port whose listener should be killed. */
  port?: number;
  /** reassign: config file to rewrite. */
  configFile?: string;
  /** reassign: port-range bounds. */
  rangeStart?: number;
  rangeEnd?: number;
  /** release: intent to release. */
  intentId?: string;
  /** undo: explicit action id. */
  actionId?: string;
  /** reassign: dry-run. */
  dryRun?: boolean;
  /** Confirmation token (may also be sent as X-Confirm-Token header). */
  confirmToken?: string;
}

interface JsonError {
  error: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    // Local-only API: no CORS headers, so browsers cannot read responses
    // cross-origin.
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`Request body exceeds ${String(MAX_BODY_BYTES)} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(raw: string): Record<string, unknown> | JsonError {
  if (raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { error: 'Request body must be a JSON object' };
  } catch {
    return { error: 'Request body is not valid JSON' };
  }
}

function isActionType(value: unknown): value is ActionType {
  return value === 'kill' || value === 'reassign' || value === 'release' || value === 'undo';
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/**
 * Create (but do not start) the API server. Call `listen()` to bind.
 */
export function createApiServer(options: ApiServerOptions): ApiServer {
  const confirmToken = options.confirmToken ?? randomBytes(16).toString('hex');
  const actor = options.actor ?? 'http-api';

  const http = createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    try {
      // --- GET /api/ports -------------------------------------------------
      if (method === 'GET' && url.pathname === '/api/ports') {
        const snapshot = await buildSnapshot(options.driver, options.ledger);
        sendJson(res, 200, {
          scannedAt: snapshot.scannedAt,
          driver: snapshot.driver,
          records: snapshot.records,
        });
        return;
      }

      // --- GET /api/conflicts ----------------------------------------------
      if (method === 'GET' && url.pathname === '/api/conflicts') {
        const snapshot = await buildSnapshot(options.driver, options.ledger);
        sendJson(res, 200, {
          scannedAt: snapshot.scannedAt,
          driver: snapshot.driver,
          conflicts: snapshot.conflicts,
        });
        return;
      }

      // --- GET /api/confirm-token -------------------------------------------
      // Localhandshake: the dashboard fetches this first, then sends it back
      // on POST /api/actions. No CORS headers means browsers cannot read it.
      if (method === 'GET' && url.pathname === '/api/confirm-token') {
        sendJson(res, 200, { confirmToken });
        return;
      }

      // --- GET /api/audit ----------------------------------------------------
      if (method === 'GET' && url.pathname === '/api/audit') {
        const read = options.ledger.read();
        const audit = read.entries.filter(
          (e) => e.kind === 'action.executed' || e.kind === 'meta',
        );
        sendJson(res, 200, { path: read.path, entries: audit });
        return;
      }

      // --- POST /api/actions --------------------------------------------------
      if (method === 'POST' && url.pathname === '/api/actions') {
        const raw = await readBody(req);
        const body = parseJsonBody(raw);
        if ('error' in body) {
          sendJson(res, 400, { error: body.error });
          return;
        }
        const headerToken = req.headers['x-confirm-token'];
        const token =
          str(headerToken) ?? str(body['confirmToken']) ?? undefined;
        if (token !== confirmToken) {
          // Record the rejection in the audit trail, then refuse.
          options.ledger.append({
            type: 'meta',
            message: `api: rejected ${String(body['type'] ?? '?')} action (bad confirmation token)`,
          });
          sendJson(res, 403, {
            error:
              'Missing or invalid confirmation token. GET /api/confirm-token first, then send it as X-Confirm-Token.',
          });
          return;
        }
        const type = body['type'];
        if (!isActionType(type)) {
          sendJson(res, 400, {
            error: `Body requires "type" of kill|reassign|release|undo (got ${JSON.stringify(type) ?? 'none'})`,
          });
          return;
        }
        const params = {
          pid: num(body['pid']),
          port: num(body['port']),
          configFile: str(body['configFile']),
          rangeStart: num(body['rangeStart']),
          rangeEnd: num(body['rangeEnd']),
          intentId: str(body['intentId']),
          actionId: str(body['actionId']),
          dryRun: body['dryRun'] === true ? true : undefined,
        };
        // For kill-by-port we need a fresh listener snapshot to resolve the
        // port to a pid.
        let listeners: Listener[] = [];
        if (type === 'kill' && params.pid === undefined && params.port !== undefined) {
          try {
            listeners = await options.driver.scan();
          } catch (err) {
            sendJson(res, 500, {
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
        }
        const action: Action = await executeAction(
          type,
          { ...params, listeners },
          {
            ledger: options.ledger,
            actor,
            excludePids: options.excludePids,
          },
        );
        sendJson(res, action.result === 'error' ? 422 : 200, { action });
        return;
      }

      // --- Anything else ------------------------------------------------------
      sendJson(res, 404, { error: `No route for ${method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    server: http,
    confirmToken,
    listen(port: number, host = '127.0.0.1'): Promise<number> {
      return new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, host, () => {
          const address = http.address();
          const bound =
            typeof address === 'object' && address !== null
              ? address.port
              : port;
          resolve(bound);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        http.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}