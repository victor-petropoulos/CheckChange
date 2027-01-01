/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'node:crypto';
import {
  getOrCompute,
  complexityFileKey,
  registerCachedProviders,
  clearCacheWarnings,
  resolveCacheRoot,
  CACHE_TTL_MS,
  MAX_CACHE_ENTRY_BYTES,
  type CacheKeyInput,
} from '../../src/cache.js';
import { complexityProvenance } from '../../src/complexity.js';
import { buildEvidenceOutput, initProviderConfig } from '../../src/evidence.js';

/**
 * Task 12 (WP2.4, cache safety states, unit 3) — RED.
 *
 * Owner ruling Q2 (Branch B): failure results ARE cached with exact category + provenance.
 * Corrupt/truncated entries are different: they MUST miss and recompute, never fabricate success.
 *
 * Safety invariants asserted across scenarios:
 * - cache cannot downgrade FAILED to absent/NOT_EVALUATED
 * - cache corruption cannot create PASS
 * - corrupt entry -> miss -> recompute
 * - expired/evicted entry -> recompute with identical output
 */

type Intervals = Map<string, { start: number; end: number }[]>;

function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function fileKeyString(filePath: string, fileContent: string): string {
  return complexityFileKey(
    fileContent,
    complexityProvenance.tool,
    complexityProvenance.version,
    filePath,
  );
}

function entryFileForKey(root: string, keyString: string): string {
  return path.join(root, 'entries', `${sha256Hex(keyString)}.json`);
}

async function setupRepo(prefix: string): Promise<{ tempDir: string; intervals: Intervals }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  process.chdir(tempDir);
  await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(tempDir, '.cache'), { recursive: true });
  process.env.CHECKCHANGE_CACHE_DIR = path.join(tempDir, '.cache');

  await fs.writeFile(
    path.join(tempDir, 'src', 'foo.ts'),
    [
      'export function foo(x: number): number {',
      '  if (x > 0) {',
      '    return x + 1;',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  );

  const intervals: Intervals = new Map([
    ['src/foo.ts', [{ start: 1, end: 7 }]],
  ]);
  return { tempDir, intervals };
}

function semanticProjection(out: Awaited<ReturnType<typeof buildEvidenceOutput>>) {
  return {
    analysisStatus: out.analysisStatus,
    gate: out.gate,
    completeness: out.completeness,
    coverageErrorReason: out.coverageErrorReason,
    coverageArtifact: out.capabilities.coverageArtifact,
    quality: out.diagnostics?.quality,
    gateReason: out.gateReason,
    changedFunctions: out.changedFunctions.map((f) => ({
      file: f.file,
      method: f.method,
      lineStart: f.lineStart,
      lineEnd: f.lineEnd,
      cc: f.cc,
      coverage: f.coverage,
      crap: f.crap,
      analyzerStatus: f.analyzerStatus,
    })),
    ruleResults: out.ruleResults,
  };
}

async function writeMalformedScannedCoverage(tempDir: string): Promise<void> {
  const tr = path.join(tempDir, 'TestResults', 'run-1');
  await fs.mkdir(tr, { recursive: true });
  await fs.writeFile(path.join(tr, 'coverage.cobertura.xml'), '<coverage><not-valid');
}

describe('CC-CACHE-SAFETY (Task 12) cache corruption/expiry/eviction safety', () => {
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

  test('truncated/invalid JSON cache entry => miss (corrupt) => recompute; never served as hit; never creates PASS', async () => {
    const setup = await setupRepo('cc-cache-safety-truncated-');
    tempDir = setup.tempDir;

    const fileContent = 'export const x = 1;\n';
    const filePath = 'src/x.ts';
    const key: CacheKeyInput = {
      kind: 'file',
      filePath,
      fileContent,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };

    const first = await getOrCompute(tempDir, key, async () => ({ value: 'computed-A' }));
    expect(first.hit).toBe(false);

    const root = resolveCacheRoot(tempDir);
    expect(root).not.toBeNull();
    const entryPath = entryFileForKey(root!, fileKeyString(filePath, fileContent));
    // Corrupt the on-disk entry: truncated JSON (invalid).
    await fs.writeFile(entryPath, '{"key":"v2:abc","value":{"value":"POISONED"');

    let computeCalls = 0;
    const second = await getOrCompute(tempDir, key, async () => {
      computeCalls += 1;
      return { value: 'computed-B' };
    });

    // Corrupt entry must be a miss and must recompute (never served as hit).
    expect(second.hit).toBe(false);
    expect((second as Extract<typeof second, { hit: false }>).reason).toBe('corrupt');
    expect(computeCalls).toBe(1);
    expect(second.value).toEqual({ value: 'computed-B' });
    // The poisoned payload must never be served.
    expect(second.value).not.toEqual({ value: 'POISONED' });

    // Corruption cannot create PASS/fabricated success at evidence level: after
    // corrupting the cache, a malformed-coverage run must still recompute and
    // produce FAILED/malformed (never PASS, never absent/NOT_EVALUATED).
    await writeMalformedScannedCoverage(tempDir);
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const out = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);
    expect(out.analysisStatus).toBe('FAILED');
    expect(out.gate).toBe('FAILED');
    expect(out.completeness).toBe('INCOMPLETE');
    expect(out.coverageErrorReason).toBe('malformed');
    expect(out.capabilities.coverageArtifact).toBe('failed');
    expect(out.gate).not.toBe('PASS');
    expect(out.gate).not.toBe('NOT_EVALUATED');
  });

  test('wrong-schema entry (valid JSON but wrong schema / wrong key) => miss => recompute; not served', async () => {
    const setup = await setupRepo('cc-cache-safety-wrongschema-');
    tempDir = setup.tempDir;

    const fileContent = 'export const y = 2;\n';
    const filePath = 'src/y.ts';
    const key: CacheKeyInput = {
      kind: 'file',
      filePath,
      fileContent,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };

    const first = await getOrCompute(tempDir, key, async () => ({ value: 'computed-A' }));
    expect(first.hit).toBe(false);

    const root = resolveCacheRoot(tempDir);
    expect(root).not.toBeNull();
    const entryPath = entryFileForKey(root!, fileKeyString(filePath, fileContent));

    // Wrong schema: valid JSON but not {key,value} record with matching key.
    // Case A: wrong key (schema wrapper wrong for this entry).
    await fs.writeFile(entryPath, JSON.stringify({ key: 'v2:wrong-key', value: { value: 'POISONED-WRONG-KEY' } }));
    let computeCalls = 0;
    const wrongKey = await getOrCompute(tempDir, key, async () => {
      computeCalls += 1;
      return { value: 'computed-B' };
    });
    expect(wrongKey.hit).toBe(false);
    expect((wrongKey as Extract<typeof wrongKey, { hit: false }>).reason).toBe('corrupt');
    expect(computeCalls).toBe(1);
    expect(wrongKey.value).toEqual({ value: 'computed-B' });
    expect(wrongKey.value).not.toEqual({ value: 'POISONED-WRONG-KEY' });

    // Re-seed a valid entry, then corrupt with wrong shape (valid JSON, missing required fields).
    await getOrCompute(tempDir, key, async () => ({ value: 'seed' }));
    await fs.writeFile(entryPath, JSON.stringify({ foo: 'bar', n: 1 }));
    computeCalls = 0;
    const wrongShape = await getOrCompute(tempDir, key, async () => {
      computeCalls += 1;
      return { value: 'computed-C' };
    });
    expect(wrongShape.hit).toBe(false);
    expect((wrongShape as Extract<typeof wrongShape, { hit: false }>).reason).toBe('corrupt');
    expect(computeCalls).toBe(1);
    expect(wrongShape.value).toEqual({ value: 'computed-C' });

    // Wrong-schema cache entry must not fabricate PASS at evidence level.
    await writeMalformedScannedCoverage(tempDir);
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const out = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);
    expect(out.gate).toBe('FAILED');
    expect(out.coverageErrorReason).toBe('malformed');
    expect(out.capabilities.coverageArtifact).toBe('failed');
    expect(out.gate).not.toBe('PASS');
  });

  test('expired (TTL) and size-evicted/oversized entries => recompute with identical output', async () => {
    const setup = await setupRepo('cc-cache-safety-expiry-evict-');
    tempDir = setup.tempDir;

    // --- Expiry (TTL) ---
    const expContent = 'export const e = 3;\n';
    const expPath = 'src/e.ts';
    const expKey: CacheKeyInput = {
      kind: 'file',
      filePath: expPath,
      fileContent: expContent,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };
    const expFirst = await getOrCompute(tempDir, expKey, async () => ({ id: 'exp', payload: 'original' }));
    expect(expFirst.hit).toBe(false);

    const root = resolveCacheRoot(tempDir);
    expect(root).not.toBeNull();
    const expEntryPath = entryFileForKey(root!, fileKeyString(expPath, expContent));
    // Age the entry beyond TTL so readEntry treats it as expired (miss).
    const expiredMtime = new Date(Date.now() - CACHE_TTL_MS - 60_000);
    await fs.utimes(expEntryPath, expiredMtime, expiredMtime);

    let expComputeCalls = 0;
    const expSecond = await getOrCompute(tempDir, expKey, async () => {
      expComputeCalls += 1;
      return { id: 'exp', payload: 'original' }; // recompute yields identical output
    });
    expect(expSecond.hit).toBe(false);
    expect((expSecond as Extract<typeof expSecond, { hit: false }>).reason).toBe('expired');
    expect(expComputeCalls).toBe(1);
    expect(expSecond.value).toEqual({ id: 'exp', payload: 'original' });
    // Expired entry must not be served.
    expect(expSecond.value).toEqual(expFirst.value);

    // --- Oversized/evicted-style entry (size cap) => miss, recompute with identical output ---
    const bigContent = 'export const big = 4;\n';
    const bigPath = 'src/big.ts';
    const bigKey: CacheKeyInput = {
      kind: 'file',
      filePath: bigPath,
      fileContent: bigContent,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };
    const bigFirst = await getOrCompute(tempDir, bigKey, async () => ({ id: 'big', payload: 'same' }));
    expect(bigFirst.hit).toBe(false);

    const bigEntryPath = entryFileForKey(root!, fileKeyString(bigPath, bigContent));
    // Overwrite with an oversized entry (> MAX_CACHE_ENTRY_BYTES) to force miss.
    const oversized = 'x'.repeat(MAX_CACHE_ENTRY_BYTES + 1024);
    await fs.writeFile(bigEntryPath, oversized);
    const stat = await fs.stat(bigEntryPath);
    expect(stat.size).toBeGreaterThan(MAX_CACHE_ENTRY_BYTES);

    let bigComputeCalls = 0;
    const bigSecond = await getOrCompute(tempDir, bigKey, async () => {
      bigComputeCalls += 1;
      return { id: 'big', payload: 'same' }; // recompute yields identical output
    });
    expect(bigSecond.hit).toBe(false);
    expect((bigSecond as Extract<typeof bigSecond, { hit: false }>).reason).toBe('oversized');
    expect(bigComputeCalls).toBe(1);
    expect(bigSecond.value).toEqual({ id: 'big', payload: 'same' });
    expect(bigSecond.value).toEqual(bigFirst.value);

    // --- LRU eviction scenario: evicted (deleted) entry => miss, recompute with identical output ---
    const evictContent = 'export const ev = 5;\n';
    const evictPath = 'src/ev.ts';
    const evictKey: CacheKeyInput = {
      kind: 'file',
      filePath: evictPath,
      fileContent: evictContent,
      providerName: complexityProvenance.tool,
      providerVersion: complexityProvenance.version,
    };
    const evictFirst = await getOrCompute(tempDir, evictKey, async () => ({ id: 'ev', payload: 'stable' }));
    expect(evictFirst.hit).toBe(false);
    const evictEntryPath = entryFileForKey(root!, fileKeyString(evictPath, evictContent));
    // Simulate eviction by removing the entry file.
    await fs.rm(evictEntryPath, { force: true });

    let evictComputeCalls = 0;
    const evictSecond = await getOrCompute(tempDir, evictKey, async () => {
      evictComputeCalls += 1;
      return { id: 'ev', payload: 'stable' };
    });
    expect(evictSecond.hit).toBe(false);
    // After eviction the entry is absent; recompute produces identical output.
    const evictMiss = evictSecond as Extract<typeof evictSecond, { hit: false }>;
    expect(evictMiss.reason === 'absent' || evictMiss.reason === 'corrupt').toBe(true);
    expect(evictComputeCalls).toBe(1);
    expect(evictSecond.value).toEqual({ id: 'ev', payload: 'stable' });
  });

  test('FAILED (malformed) coverage result cannot be downgraded by cache; corrupt cache entry forces miss+recompute preserving FAILED (never absent/NOT_EVALUATED, never PASS)', async () => {
    const setup = await setupRepo('cc-cache-safety-failed-downgrade-');
    tempDir = setup.tempDir;
    await writeMalformedScannedCoverage(tempDir);

    // Cache ON, first run: computes and (under Q2 Branch B) may cache the failure result.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const first = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    // Baseline: malformed artifact is FAILED/malformed (never absent/NOT_EVALUATED, never PASS).
    expect(first.analysisStatus).toBe('FAILED');
    expect(first.gate).toBe('FAILED');
    expect(first.completeness).toBe('INCOMPLETE');
    expect(first.coverageErrorReason).toBe('malformed');
    expect(first.capabilities.coverageArtifact).toBe('failed');

    // Second run (cache ON): a cached FAILED result must NOT be downgraded.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const second = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);
    expect(second.analysisStatus).toBe('FAILED');
    expect(second.gate).toBe('FAILED');
    expect(second.completeness).toBe('INCOMPLETE');
    expect(second.coverageErrorReason).toBe('malformed');
    expect(second.capabilities.coverageArtifact).toBe('failed');
    expect(second.gate).not.toBe('NOT_EVALUATED');
    expect(second.gate).not.toBe('PASS');
    expect(second.capabilities.coverageArtifact).not.toBe('absent');
    expect(semanticProjection(second)).toEqual(semanticProjection(first));

    // Now corrupt EVERY cache entry on disk (truncated JSON) to simulate corruption.
    const root = resolveCacheRoot(tempDir);
    expect(root).not.toBeNull();
    const entriesDir = path.join(root!, 'entries');
    const runsDir = path.join(root!, 'runs');
    for (const dir of [entriesDir, runsDir]) {
      const names = await fs.readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        const p = path.join(dir, name);
        const st = await fs.stat(p).catch(() => null);
        if (st && st.isFile()) {
          await fs.writeFile(p, '{"broken":'); // truncated/invalid JSON
        }
      }
    }

    // After corruption, run again: must miss+recompute and STILL produce FAILED/malformed.
    // Corruption must not fabricate PASS and must not downgrade to absent/NOT_EVALUATED.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const afterCorrupt = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);
    expect(afterCorrupt.analysisStatus).toBe('FAILED');
    expect(afterCorrupt.gate).toBe('FAILED');
    expect(afterCorrupt.completeness).toBe('INCOMPLETE');
    expect(afterCorrupt.coverageErrorReason).toBe('malformed');
    expect(afterCorrupt.capabilities.coverageArtifact).toBe('failed');
    expect(afterCorrupt.gate).not.toBe('NOT_EVALUATED');
    expect(afterCorrupt.gate).not.toBe('PASS');
    expect(afterCorrupt.capabilities.coverageArtifact).not.toBe('absent');
    expect(semanticProjection(afterCorrupt)).toEqual(semanticProjection(first));
  });
});
