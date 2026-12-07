/**
 * Project resolver: attribute a process cwd to a project.
 *
 * Walks up from a PID's cwd looking for `.git` (directory, or file for
 * worktrees/submodules) or `package.json`. The nearest `.git` wins as the
 * repo root; failing that, the nearest `package.json` does. The project
 * name comes from the package.json `name` field, falling back to the
 * repo-root directory name. An optional `.portledger.json` at the repo
 * root is parsed into Claim records.
 *
 * Pure over the filesystem — no ports, no processes, no network.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Claim, Listener, ProcessInfo } from './types';

/** Default name of the claims file inside a repo. */
export const CLAIMS_FILE = '.portledger.json';

/** How far up the tree we walk before giving up. */
export const DEFAULT_MAX_DEPTH = 32;

/** A cwd attributed to a project. */
export interface ProjectInfo {
  /** Project name: package.json `name`, else the repo-root directory name. */
  name: string;
  /** Absolute path of the repo root (`.git` root, else package.json dir). */
  repoRoot: string;
  /** What made this directory a root: "git" or "package.json". */
  rootMarker: 'git' | 'package.json';
  /** Absolute path of the .portledger.json claims file, if present. */
  claimsFile: string | null;
  /** Claims declared in that file (empty when absent or unparseable). */
  claims: Claim[];
}

export interface ResolveOptions {
  /** Maximum number of directories to walk up (default 32). */
  maxDepth?: number;
  /** Override the claims file name (default ".portledger.json"). */
  claimsFileName?: string;
}

/** Shape accepted inside a `.portledger.json` file. */
interface ClaimsFileShape {
  project?: unknown;
  owner?: unknown;
  ports?: unknown;
  declaredAt?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** True when `dir` looks like a git root (`.git` dir, or file for worktrees). */
export function isGitRoot(dir: string): boolean {
  const gitPath = join(dir, '.git');
  return isDirectory(gitPath) || isFile(gitPath);
}

/** True when `dir` contains a readable package.json. */
export function hasPackageJson(dir: string): boolean {
  return isFile(join(dir, 'package.json'));
}

/**
 * Walk up from `startDir` and return the project root markers found.
 * Returns null when neither `.git` nor `package.json` exists anywhere
 * within `maxDepth` levels.
 */
export function findProjectRoot(
  startDir: string,
  options: ResolveOptions = {},
): { repoRoot: string; rootMarker: 'git' | 'package.json' } | null {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  let dir = resolve(startDir);
  for (let depth = 0; depth <= maxDepth; depth++) {
    if (isGitRoot(dir)) return { repoRoot: dir, rootMarker: 'git' };
    if (hasPackageJson(dir)) return { repoRoot: dir, rootMarker: 'package.json' };
    const parent = dirname(dir);
    if (parent === dir) break; // filesystem root reached
    dir = parent;
  }
  return null;
}

/** Read the `name` field from a package.json, or null. */
export function readPackageName(dir: string): string | null {
  const pkgPath = join(dir, 'package.json');
  try {
    const raw = readFileSync(pkgPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isPlainObject(parsed)) {
      const name = parsed['name'];
      if (typeof name === 'string' && name.trim() !== '') return name.trim();
    }
  } catch {
    // unreadable or invalid package.json — fall back to directory name
  }
  return null;
}

/**
 * Parse a `.portledger.json` claims file into a Claim.
 *
 * Accepted shape (all fields except `ports` optional):
 *   { "project": "api", "owner": "alice", "ports": [3000, 3001],
 *     "declaredAt": "2026-12-07T10:00:00Z" }
 *
 * Returns null when the file is missing, unparseable, or has no valid
 * `ports` array. Never throws.
 */
export function parseClaimsFile(
  claimsPath: string,
  fallbackProject: string,
): Claim | null {
  let raw: string;
  try {
    raw = readFileSync(claimsPath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const shape = parsed as ClaimsFileShape;
  if (!Array.isArray(shape.ports)) return null;

  const ports: number[] = [];
  for (const entry of shape.ports) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1 || entry > 65535) {
      return null; // reject the whole file rather than half-trust it
    }
    ports.push(entry);
  }
  if (ports.length === 0) return null;

  const project =
    typeof shape.project === 'string' && shape.project.trim() !== ''
      ? shape.project.trim()
      : fallbackProject;
  const owner =
    typeof shape.owner === 'string' && shape.owner.trim() !== ''
      ? shape.owner.trim()
      : 'unknown';
  const declaredAt =
    typeof shape.declaredAt === 'string' && shape.declaredAt.trim() !== ''
      ? shape.declaredAt.trim()
      : null;

  return { project, owner, ports, source: claimsPath, declaredAt };
}

/**
 * Resolve a cwd to a project: repo root, project name, and any claims
 * declared in the repo's `.portledger.json`.
 *
 * Returns null when the cwd is null/empty or no project marker exists
 * within `maxDepth` levels above it.
 */
export function resolveProject(
  cwd: string | null,
  options: ResolveOptions = {},
): ProjectInfo | null {
  if (cwd === null || cwd.trim() === '') return null;
  const claimsFileName = options.claimsFileName ?? CLAIMS_FILE;

  const root = findProjectRoot(cwd, options);
  if (root === null) return null;

  const name = readPackageName(root.repoRoot) ?? basename(root.repoRoot);
  const claimsPath = join(root.repoRoot, claimsFileName);
  const claim = parseClaimsFile(claimsPath, name);

  return {
    name,
    repoRoot: root.repoRoot,
    rootMarker: root.rootMarker,
    claimsFile: claim !== null ? claimsPath : null,
    claims: claim !== null ? [claim] : [],
  };
}

/**
 * Attribute a Listener to a project using its process cwd.
 * Returns null when the driver gave no process or no cwd, or when the
 * cwd resolves to no project.
 */
export function resolveListener(
  listener: Listener,
  options: ResolveOptions = {},
): ProjectInfo | null {
  const process: ProcessInfo | null = listener.process;
  if (process === null) return null;
  return resolveProject(process.cwd, options);
}

/**
 * Collect every claim declared in a list of project roots (e.g. all
 * repos discovered during a scan), de-duplicated by source path.
 */
export function collectClaims(projects: readonly ProjectInfo[]): Claim[] {
  const seen = new Set<string>();
  const claims: Claim[] = [];
  for (const project of projects) {
    for (const claim of project.claims) {
      if (seen.has(claim.source)) continue;
      seen.add(claim.source);
      claims.push(claim);
    }
  }
  return claims;
}

/**
 * Which projects claim a given port, per the collected claims.
 * Used by the conflict resolver in later steps.
 */
export function claimantsForPort(claims: readonly Claim[], port: number): Claim[] {
  return claims.filter((claim) => claim.ports.includes(port));
}

/** Split a path into its ancestor directories, nearest first. Exported for tests. */
export function ancestorsOf(path: string): string[] {
  const result: string[] = [];
  let dir = resolve(path);
  result.push(dir);
  for (;;) {
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
    result.push(dir);
  }
  return result;
}

/** Re-exported so adapters can join paths consistently. */
export const pathSep = sep;