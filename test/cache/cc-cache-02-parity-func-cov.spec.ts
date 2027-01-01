/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readCoverage } from '../../src/coverage.js';
import { initProviderConfig, getProvider } from '../../src/evidence.js';
import { registerCachedProviders, clearCacheWarnings } from '../../src/cache.js';

// CC-CACHE-02: cached coverage path must preserve functionCoverage (FN/FNDA diagnostics).
// Uncached readCoverage() returns functionCoverage for LCOV with FN records;
// cached read path (registerCachedProviders -> provider.readCoverage) must return
// identical functionCoverage (WP2.4 parity contract).
describe('CC-CACHE-02 cache parity preserves functionCoverage', () => {
  let tempDir: string | undefined;
  let originalCwd: string;
  let originalCacheDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalCacheDir = process.env.CHECKCHANGE_CACHE_DIR;
    clearCacheWarnings();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalCacheDir === undefined) delete process.env.CHECKCHANGE_CACHE_DIR;
    else process.env.CHECKCHANGE_CACHE_DIR = originalCacheDir;
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('cached read preserves functionCoverage that uncached read returns', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-cache-02-'));
    process.chdir(tempDir);
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tempDir, '.cache'), { recursive: true });
    process.env.CHECKCHANGE_CACHE_DIR = path.join(tempDir, '.cache');

    // Source file referenced by LCOV.
    await fs.writeFile(
      path.join(tempDir, 'src', 'foo.ts'),
      'export function foo(): number { return 1; }\n',
    );

    // LCOV with FN/FNDA records (function coverage diagnostics).
    const lcov = [
      'TN:',
      'SF:src/foo.ts',
      'FN:1,foo',
      'FNDA:1,foo',
      'FNF:1',
      'FNH:1',
      'DA:1,1',
      'LF:1',
      'LH:1',
      'end_of_record',
      '',
    ].join('\n');
    const lcovPath = path.join(tempDir, 'coverage.lcov');
    await fs.writeFile(lcovPath, lcov);

    // Uncached path: readCoverage returns functionCoverage.
    const uncached = await readCoverage(tempDir, lcovPath);
    expect(uncached.error).toBe(false);
    expect(uncached.available).toBe(true);
    expect(uncached.functionCoverage).toBeDefined();
    expect(uncached.functionCoverage?.size).toBeGreaterThan(0);

    // Cached path: register cached providers and read via provider.readCoverage.
    initProviderConfig(undefined);
    registerCachedProviders();
    const provider = getProvider('.ts');
    expect(provider).toBeDefined();
    const cached = await provider!.readCoverage(tempDir, lcovPath);

    // Corrected behavior (WP2.4): cached result preserves functionCoverage parity.
    expect(cached.error).toBe(false);
    expect(cached.available).toBe(true);
    expect(cached.functionCoverage).toBeDefined();
    expect(cached.functionCoverage?.size).toBeGreaterThan(0);
    expect([...cached.functionCoverage!.entries()]).toEqual([...uncached.functionCoverage!.entries()]);
  });
});
