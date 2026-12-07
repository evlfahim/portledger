/**
 * Scanner drivers: one interface, three implementations.
 *
 * - LsofDriver:  macOS / Linux via `lsof -nP -iTCP -sTCP:LISTEN`
 * - WindowsDriver: Windows via PowerShell `Get-NetTCPConnection`
 * - FakeDriver:  reads checked-in JSON fixtures (tests, CI, demos)
 *
 * The parsing helpers are exported as pure functions so they can be unit
 * tested against fixture files without touching real ports.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Listener, ProcessInfo, ScannerDriver } from './types';

const execFileAsync = promisify(execFile);

/** Error thrown when a driver cannot run on the current platform. */
export class UnsupportedDriverError extends Error {
  constructor(driverName: string, platform: string) {
    super(
      `Scanner driver "${driverName}" is not supported on platform "${platform}". ` +
        `Use a driver matching the host OS (lsof on macOS/Linux, ` +
        `Get-NetTCPConnection on Windows) or a FakeDriver with fixtures.`,
    );
    this.name = 'UnsupportedDriverError';
  }
}

/** Normalize lsof's "*" and Windows' "::" wildcard bind addresses. */
export function normalizeAddress(address: string): string {
  if (address === '*' || address === '::') return '0.0.0.0';
  return address;
}

/**
 * Parse one line of `lsof -nP -iTCP -sTCP:LISTEN` output.
 *
 * Expected shape (tab-separated):
 *   command  pid  user  fd  type  size  node  name
 * e.g. "node  1234  alice  23u  IPv4  0t0  TCP 127.0.0.1:3000 (LISTEN)"
 *
 * Returns null for headers, blank lines, or unparseable rows.
 */
export function parseLsofLine(line: string): Listener | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Real lsof output is whitespace-aligned, not tab-separated: split on
  // runs of whitespace instead. The NAME column is everything after the
  // 8th field, so rejoin the tail.
  const cols = trimmed.split(/\s+/);
  if (cols.length < 8) return null;
  const command = cols[0] ?? '';
  if (command === 'COMMAND' || command.toLowerCase() === 'command') return null;
  const pid = Number.parseInt(cols[1] ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const name = cols.slice(7).join(' ');
  // NAME column looks like "TCP 127.0.0.1:3000 (LISTEN)" — drop the
  // leading protocol token.
  const nameParts = name.split(/\s+/);
  if (nameParts.length < 2) return null;
  const nameBody = nameParts.slice(1).join(' ');
  const match = /^(.+):(\d+)\s*\(LISTEN\)$/.exec(nameBody);
  if (!match) return null;
  const port = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const rawAddress = match[1] ?? '';
  // Strip surrounding brackets from IPv6 addresses: [::1] -> ::1
  const address = normalizeAddress(
    rawAddress.startsWith('[') && rawAddress.endsWith(']')
      ? rawAddress.slice(1, -1)
      : rawAddress,
  );
  const protocol = rawAddress.includes(':') && rawAddress.startsWith('[') ? 'tcp' : 'tcp';
  return {
    port,
    protocol,
    address,
    pid,
    process: {
      pid,
      ppid: null,
      name: command,
      cmdline: [],
      cwd: null,
      startedAt: null,
    },
  };
}

/** Parse full lsof output into listeners. */
export function parseLsofOutput(output: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of output.split('\n')) {
    const listener = parseLsofLine(line);
    if (listener) listeners.push(listener);
  }
  return listeners;
}

/** Shape of one Get-NetTCPConnection row as JSON via ConvertTo-Json. */
interface WindowsRow {
  LocalPort?: number | string;
  LocalAddress?: string;
  OwningProcess?: number | string;
  State?: string;
}

/**
 * Parse PowerShell `Get-NetTCPConnection -State Listen | ConvertTo-Json`
 * output into listeners. Accepts a single object or an array.
 */
export function parseWindowsOutput(json: string): Listener[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const rows: WindowsRow[] = Array.isArray(parsed)
    ? (parsed as WindowsRow[])
    : parsed && typeof parsed === 'object'
      ? [parsed as WindowsRow]
      : [];
  const listeners: Listener[] = [];
  for (const row of rows) {
    const port = Number(row.LocalPort);
    const pid = Number(row.OwningProcess);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (!Number.isInteger(pid) || pid <= 0) continue;
    listeners.push({
      port,
      protocol: 'tcp',
      address: normalizeAddress(String(row.LocalAddress ?? '0.0.0.0')),
      pid,
      process: {
        pid,
        ppid: null,
        name: '',
        cmdline: [],
        cwd: null,
        startedAt: null,
      },
    });
  }
  return listeners;
}

/**
 * macOS / Linux driver: `lsof -nP -iTCP -sTCP:LISTEN`.
 *
 * lsof exits non-zero with empty output when nothing matches; that is
 * treated as "no listeners", not an error.
 */
export class LsofDriver implements ScannerDriver {
  readonly name = 'lsof';

  isSupported(): boolean {
    return process.platform === 'darwin' || process.platform === 'linux';
  }

  async scan(): Promise<Listener[]> {
    if (!this.isSupported()) {
      throw new UnsupportedDriverError(this.name, process.platform);
    }
    let stdout: string;
    try {
      const result = await execFileAsync('lsof', [
        '-nP',
        '-iTCP',
        '-sTCP:LISTEN',
      ]);
      stdout = result.stdout;
    } catch (err) {
      const code = (err as { code?: number }).code;
      // lsof exits 1 when no processes match — not a failure.
      if (code === 1) return [];
      throw err;
    }
    return parseLsofOutput(stdout);
  }
}

/**
 * Windows driver: PowerShell `Get-NetTCPConnection -State Listen`.
 *
 * Degrades gracefully: on non-Windows hosts isSupported() returns false
 * and scan() throws UnsupportedDriverError with a clear message.
 */
export class WindowsDriver implements ScannerDriver {
  readonly name = 'windows-nettcp';

  isSupported(): boolean {
    return process.platform === 'win32';
  }

  async scan(): Promise<Listener[]> {
    if (!this.isSupported()) {
      throw new UnsupportedDriverError(this.name, process.platform);
    }
    const script =
      'Get-NetTCPConnection -State Listen | ' +
      'Select-Object LocalPort,LocalAddress,OwningProcess | ' +
      'ConvertTo-Json -Compress';
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ]);
    return parseWindowsOutput(stdout);
  }
}

/**
 * Fixture-backed driver for tests and demos. Reads a JSON file whose shape
 * is `{ listeners: Listener[] }` (or a bare Listener[] array) and returns
 * its contents. No real ports are touched.
 */
export class FakeDriver implements ScannerDriver {
  readonly name = 'fake';
  private readonly fixturePath: string;

  constructor(fixturePath: string) {
    this.fixturePath = fixturePath;
  }

  isSupported(): boolean {
    return true;
  }

  async scan(): Promise<Listener[]> {
    const raw = readFileSync(this.fixturePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const listeners = Array.isArray(parsed)
      ? parsed
      : (parsed as { listeners?: unknown }).listeners;
    if (!Array.isArray(listeners)) {
      throw new Error(
        `FakeDriver fixture ${this.fixturePath} must contain a Listener[] array or { listeners: [...] }`,
      );
    }
    return listeners as Listener[];
  }
}

/** Pick the driver matching the current host OS. */
export function defaultDriver(): ScannerDriver {
  return process.platform === 'win32' ? new WindowsDriver() : new LsofDriver();
}