import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FakeDriver,
  LsofDriver,
  UnsupportedDriverError,
  WindowsDriver,
  defaultDriver,
  normalizeAddress,
  parseLsofLine,
  parseLsofOutput,
  parseWindowsOutput,
} from './scanner';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures');

describe('lsof parsing (fixture-backed)', () => {
  const output = readFileSync(join(fixtures, 'lsof-listen.txt'), 'utf8');

  it('parses every listener row from the fixture', () => {
    const listeners = parseLsofOutput(output);
    expect(listeners).toHaveLength(4);
  });

  it('extracts port, address, pid and process name per row', () => {
    const listeners = parseLsofOutput(output);
    const byPort = new Map(listeners.map((l) => [l.port, l]));

    const api = byPort.get(3000);
    expect(api).toBeDefined();
    expect(api!.address).toBe('127.0.0.1');
    expect(api!.pid).toBe(4242);
    expect(api!.protocol).toBe('tcp');
    expect(api!.process?.name).toBe('node');

    const squatter = byPort.get(80);
    expect(squatter!.address).toBe('0.0.0.0'); // "*" normalized
    expect(squatter!.pid).toBe(8080);
    expect(squatter!.process?.name).toBe('nginx');
  });

  it('handles IPv6 bracketed addresses', () => {
    const listeners = parseLsofOutput(output);
    const vite = listeners.find((l) => l.port === 5173);
    expect(vite!.address).toBe('::1');
  });

  it('skips the header line and blank lines', () => {
    expect(parseLsofLine('COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME')).toBeNull();
    expect(parseLsofLine('')).toBeNull();
    expect(parseLsofLine('   ')).toBeNull();
  });

  it('returns null for garbage rows', () => {
    expect(parseLsofLine('node\tabc\talice\t23u\tIPv4\t0\t0\tTCP 127.0.0.1:3000 (LISTEN)')).toBeNull();
    expect(parseLsofLine('node\t1\talice\t23u\tIPv4\t0\t0\tTCP not-a-port')).toBeNull();
  });

  it('normalizes wildcard addresses', () => {
    expect(normalizeAddress('*')).toBe('0.0.0.0');
    expect(normalizeAddress('127.0.0.1')).toBe('127.0.0.1');
  });
});

describe('windows parsing (fixture-backed)', () => {
  const json = readFileSync(join(fixtures, 'windows-listen.json'), 'utf8');

  it('parses all rows from the fixture', () => {
    const listeners = parseWindowsOutput(json);
    expect(listeners).toHaveLength(3);
    expect(listeners.map((l) => l.port).sort((a, b) => a - b)).toEqual([445, 3000, 7000]);
  });

  it('normalizes the IPv6 wildcard and keeps pids', () => {
    const listeners = parseWindowsOutput(json);
    const smb = listeners.find((l) => l.port === 445);
    expect(smb!.address).toBe('0.0.0.0');
    expect(smb!.pid).toBe(4);
    expect(smb!.process).not.toBeNull();
  });

  it('accepts a single object (PowerShell unwraps one-element arrays)', () => {
    const single = parseWindowsOutput(
      JSON.stringify({ LocalPort: 8080, LocalAddress: '127.0.0.1', OwningProcess: 77 }),
    );
    expect(single).toHaveLength(1);
    expect(single[0]!.port).toBe(8080);
  });

  it('returns [] on invalid JSON instead of throwing', () => {
    expect(parseWindowsOutput('not json at all')).toEqual([]);
  });
});

describe('FakeDriver', () => {
  it('reads listeners from a checked-in JSON fixture', async () => {
    const driver = new FakeDriver(join(fixtures, 'listeners.json'));
    expect(driver.isSupported()).toBe(true);
    const listeners = await driver.scan();
    expect(listeners).toHaveLength(2);
    const api = listeners.find((l) => l.port === 3000);
    expect(api!.address).toBe('127.0.0.1');
    expect(api!.process?.cwd).toBe('/tmp/api');
    expect(api!.process?.cmdline).toEqual(['node', 'server.js']);
  });

  it('rejects fixtures with the wrong shape', async () => {
    const driver = new FakeDriver(join(fixtures, 'bad-shape.json'));
    await expect(driver.scan()).rejects.toThrow(/Listener\[\]/);
  });
});

describe('platform drivers', () => {
  it('LsofDriver is supported on darwin/linux only', () => {
    const driver = new LsofDriver();
    const expected = process.platform === 'darwin' || process.platform === 'linux';
    expect(driver.isSupported()).toBe(expected);
  });

  it('WindowsDriver degrades gracefully on non-Windows hosts', async () => {
    const driver = new WindowsDriver();
    if (process.platform === 'win32') {
      expect(driver.isSupported()).toBe(true);
    } else {
      expect(driver.isSupported()).toBe(false);
      await expect(driver.scan()).rejects.toThrow(UnsupportedDriverError);
      await expect(driver.scan()).rejects.toThrow(/not supported on platform/);
    }
  });

  it('defaultDriver picks the host-appropriate driver', () => {
    const driver = defaultDriver();
    expect(driver.name).toBe(process.platform === 'win32' ? 'windows-nettcp' : 'lsof');
  });
});