/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { complexityFileKey, getOrCompute, type CacheKeyInput } from '../../src/cache.js';
import { complexityProvenance } from '../../src/complexity.js';

// CC-CACHE-01: complexity cache key must include normalized repo-relative file path.
// Two identical source files at different paths must produce different keys and
// independent cache entries (corrected behavior; RED until src/cache.ts fixed).
describe('CC-CACHE-01 cache key includes path identity', () => {
  let tempDir: string | undefined;
  let originalCwd: string;
  let originalCacheDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalCacheDir = process.env.CHECKCHANGE_CACHE_DIR;
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    if (originalCacheDir === undefined) delete process.env.CHECKCHANGE_CACHE_DIR;
    else process.env.CHECKCHANGE_CACHE_DIR = originalCacheDir;
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('identical content at different paths produces different keys and correct file identity', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-cache-01-'));
    process.chdir(tempDir);
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tempDir, '.cache'), { recursive: true });
    process.env.CHECKCHANGE_CACHE_DIR = path.join(tempDir, '.cache');

    const identical = 'export function hello(): number { return 1; }\n';
    const fileA = path.join(tempDir, 'src', 'a.ts');
    const fileB = path.join(tempDir, 'src', 'b.ts');
    await fs.writeFile(fileA, identical);
    await fs.writeFile(fileB, identical);

    // Minimal git repo so cache root resolution is stable.
    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });

    const keyA: CacheKeyInput = {
      kind: 'file',
      filePath: 'src/a.ts',
      fileContent: identical,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };
    const keyB: CacheKeyInput = {
      kind: 'file',
      filePath: 'src/b.ts',
      fileContent: identical,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };

    // Corrected behavior: different paths => different keys (CC-CACHE-01).
    const keyStrA = complexityFileKey(
      identical,
      complexityProvenance.tool,
      complexityProvenance.version,
      'src/a.ts',
    );
    const keyStrB = complexityFileKey(
      identical,
      complexityProvenance.tool,
      complexityProvenance.version,
      'src/b.ts',
    );
    expect(keyStrA).not.toBe(keyStrB);

    // First compute stores A's coordinates.
    const first = await getOrCompute(tempDir, keyA, async () => [
      { file: 'src/a.ts', method: 'hello', lineStart: 1, lineEnd: 1, cc: 1 },
    ]);
    expect(first.hit).toBe(false);

    // Second lookup for different path must miss and return B's coordinates.
    const second = await getOrCompute(tempDir, keyB, async () => [
      { file: 'src/b.ts', method: 'hello', lineStart: 1, lineEnd: 1, cc: 1 },
    ]);

    expect(second.hit).toBe(false);
    expect(second.value[0].file).toBe('src/b.ts');
  });
});
