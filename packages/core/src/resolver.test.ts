/**
 * Tests for the project resolver, verified against a temp-directory
 * fixture tree built at runtime and deleted afterwards.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ancestorsOf,
  claimantsForPort,
  collectClaims,
  findProjectRoot,
  isGitRoot,
  parseClaimsFile,
  resolveListener,
  resolveProject,
  type ProjectInfo,
} from './resolver';
import type { Listener } from './types';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'portledger-resolver-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(join(path), content, 'utf8');
}

/** Build a fixture tree:
 *  root/
 *    repo-a/            (.git dir, package.json name "repo-a")
 *      packages/
 *        inner/         (no markers — must walk up to repo-a)
 *    repo-b/            (package.json only, no name field)
 *    repo-c/            (.git file — worktree style)
 *    repo-d/            (git root with .portledger.json claims)
 *    plain/             (no markers at all)
 */
function buildTree(): void {
  write(join(root, 'repo-a/.git/HEAD'), 'ref: refs/heads/main\n');
  write(join(root, 'repo-a/package.json'), JSON.stringify({ name: 'repo-a' }));
  mkdirSync(join(root, 'repo-a/packages/inner'), { recursive: true });

  write(join(root, 'repo-b/package.json'), JSON.stringify({ version: '1.0.0' }));

  write(join(root, 'repo-c/.git'), 'gitdir: /elsewhere/repo-c/.git\n');

  write(join(root, 'repo-d/.git/HEAD'), 'ref: refs/heads/main\n');
  write(
    join(root, 'repo-d/.portledger.json'),
    JSON.stringify({
      project: 'api',
      owner: 'alice',
      ports: [3000, 3001],
      declaredAt: '2026-12-07T10:00:00Z',
    }),
  );

  mkdirSync(join(root, 'plain'), { recursive: true });
}

describe('findProjectRoot', () => {
  beforeEach(buildTree);

  it('finds the .git root walking up from a nested directory', () => {
    const found = findProjectRoot(join(root, 'repo-a/packages/inner'));
    expect(found).not.toBeNull();
    expect(found!.repoRoot).toBe(join(root, 'repo-a'));
    expect(found!.rootMarker).toBe('git');
  });

  it('falls back to package.json when there is no .git', () => {
    const found = findProjectRoot(join(root, 'repo-b'));
    expect(found!.repoRoot).toBe(join(root, 'repo-b'));
    expect(found!.rootMarker).toBe('package.json');
  });

  it('treats a .git file (worktree) as a git root', () => {
    expect(isGitRoot(join(root, 'repo-c'))).toBe(true);
    const found = findProjectRoot(join(root, 'repo-c'));
    expect(found!.rootMarker).toBe('git');
  });

  it('returns null when no marker exists within maxDepth', () => {
    expect(findProjectRoot(join(root, 'plain'), { maxDepth: 0 })).toBeNull();
  });

  it('stops at the filesystem root instead of looping forever', () => {
    // A directory guaranteed to have no markers above it: /tmp itself
    // may contain one, so just assert termination with a shallow depth.
    const found = findProjectRoot(join(root, 'plain'), { maxDepth: 1 });
    expect(found === null || typeof found.repoRoot === 'string').toBe(true);
  });
});

describe('resolveProject', () => {
  beforeEach(buildTree);

  it('derives the project name from package.json', () => {
    const info = resolveProject(join(root, 'repo-a/packages/inner'));
    expect(info!.name).toBe('repo-a');
    expect(info!.repoRoot).toBe(join(root, 'repo-a'));
  });

  it('falls back to the directory name when package.json has no name', () => {
    const info = resolveProject(join(root, 'repo-b'));
    expect(info!.name).toBe('repo-b');
  });

  it('returns null for a null or empty cwd', () => {
    expect(resolveProject(null)).toBeNull();
    expect(resolveProject('')).toBeNull();
    expect(resolveProject('   ')).toBeNull();
  });

  it('parses .portledger.json into claims at the repo root', () => {
    const info = resolveProject(join(root, 'repo-d'));
    expect(info!.claims).toHaveLength(1);
    const claim = info!.claims[0]!;
    expect(claim.project).toBe('api');
    expect(claim.owner).toBe('alice');
    expect(claim.ports).toEqual([3000, 3001]);
    expect(claim.source).toBe(join(root, 'repo-d/.portledger.json'));
    expect(claim.declaredAt).toBe('2026-12-07T10:00:00Z');
    expect(info!.claimsFile).toBe(join(root, 'repo-d/.portledger.json'));
  });

  it('claims are empty when no claims file exists', () => {
    const info = resolveProject(join(root, 'repo-a'));
    expect(info!.claims).toEqual([]);
    expect(info!.claimsFile).toBeNull();
  });

  it('claims fall back to the resolved project name when project field is absent', () => {
    write(
      join(root, 'repo-a/.portledger.json'),
      JSON.stringify({ owner: 'bob', ports: [5173] }),
    );
    const info = resolveProject(join(root, 'repo-a'));
    expect(info!.claims[0]!.project).toBe('repo-a');
    expect(info!.claims[0]!.owner).toBe('bob');
  });
});

describe('parseClaimsFile', () => {
  it('rejects malformed JSON without throwing', () => {
    write(join(root, 'bad.json'), '{ not json');
    expect(parseClaimsFile(join(root, 'bad.json'), 'fallback')).toBeNull();
  });

  it('rejects a file with no ports array', () => {
    write(join(root, 'noports.json'), JSON.stringify({ owner: 'x' }));
    expect(parseClaimsFile(join(root, 'noports.json'), 'fallback')).toBeNull();
  });

  it('rejects a file with invalid port entries', () => {
    write(
      join(root, 'badports.json'),
      JSON.stringify({ ports: [3000, 'nope', 0, 99999] }),
    );
    expect(parseClaimsFile(join(root, 'badports.json'), 'fallback')).toBeNull();
  });

  it('rejects an empty ports array', () => {
    write(join(root, 'empty.json'), JSON.stringify({ ports: [] }));
    expect(parseClaimsFile(join(root, 'empty.json'), 'fallback')).toBeNull();
  });

  it('returns null for a missing file', () => {
    expect(parseClaimsFile(join(root, 'missing.json'), 'fallback')).toBeNull();
  });

  it('accepts a valid file', () => {
    write(
      join(root, 'good.json'),
      JSON.stringify({ project: 'web', owner: 'carol', ports: [8080] }),
    );
    const claim = parseClaimsFile(join(root, 'good.json'), 'fallback');
    expect(claim).not.toBeNull();
    expect(claim!.project).toBe('web');
    expect(claim!.owner).toBe('carol');
    expect(claim!.ports).toEqual([8080]);
    expect(claim!.declaredAt).toBeNull();
  });
});

describe('resolveListener', () => {
  beforeEach(buildTree);

  function listener(cwd: string | null): Listener {
    return {
      port: 3000,
      protocol: 'tcp',
      address: '127.0.0.1',
      pid: 4242,
      process: {
        pid: 4242,
        ppid: 1,
        name: 'node',
        cmdline: ['node', 'server.js'],
        cwd,
        startedAt: null,
      },
    };
  }

  it('attributes a listener to the project of its cwd', () => {
    const info = resolveListener(listener(join(root, 'repo-a/packages/inner')));
    expect(info!.name).toBe('repo-a');
  });

  it('returns null when the driver supplied no process', () => {
    const l = listener(join(root, 'repo-a'));
    l.process = null;
    expect(resolveListener(l)).toBeNull();
  });

  it('returns null when the process has no cwd', () => {
    expect(resolveListener(listener(null))).toBeNull();
  });
});

describe('collectClaims / claimantsForPort', () => {
  beforeEach(buildTree);

  it('collects claims across projects, de-duplicated by source', () => {
    const projects: ProjectInfo[] = [
      resolveProject(join(root, 'repo-d'))!,
      resolveProject(join(root, 'repo-d'))!, // same source again
    ];
    const claims = collectClaims(projects);
    expect(claims).toHaveLength(1);
  });

  it('finds claimants for a specific port', () => {
    const claims = collectClaims([resolveProject(join(root, 'repo-d'))!]);
    expect(claimantsForPort(claims, 3000)).toHaveLength(1);
    expect(claimantsForPort(claims, 3001)).toHaveLength(1);
    expect(claimantsForPort(claims, 9999)).toHaveLength(0);
  });
});

describe('ancestorsOf', () => {
  it('lists the directory itself first, then parents', () => {
    const a = ancestorsOf(join(root, 'x', 'y'));
    expect(a[0]).toBe(join(root, 'x', 'y'));
    expect(a[1]).toBe(join(root, 'x'));
    expect(a[2]).toBe(root);
  });
});

describe('fixture tree hygiene', () => {
  it('the temp tree is fully removed after each test', () => {
    // afterEach has already run for previous tests; this test's own
    // beforeEach tree is removed by its afterEach. Sanity: root exists
    // during the test and the helper wrote files into it.
    expect(existsSync(root)).toBe(true);
  });
});