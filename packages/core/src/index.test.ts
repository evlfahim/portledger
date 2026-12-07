import { describe, it, expect } from 'vitest';
import { health, version } from './index';

describe('@portledger/core scaffold', () => {
  it('exports a semver version string', () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('reports healthy core', () => {
    expect(health()).toEqual({ ok: true, version });
  });
});