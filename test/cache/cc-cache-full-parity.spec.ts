/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { buildEvidenceOutput, initProviderConfig } from '../../src/evidence.js';
import { registerCachedProviders, clearCacheWarnings } from '../../src/cache.js';
import { projectSemanticParity, NON_SEMANTIC_EXCLUSIONS } from './parity-projection.js';

/**
 * WP2.4 Task 17 (RED/gate): full semantic evidence parity across cache modes.
 *
 * Q1 ruling (semantic projection): schemaVersion, analysis.base/target, capabilities,
 * changedFunctions[] (all fields), policy.crapThreshold, ruleResults[] (all fields),
 * analysisStatus, gate, completeness, coverageErrorReason?, gateReason?, coverageHint?,
 * evaluatedRatio?, diagnostics.{lineage, quality, fingerprints?, functionCoverage?,
 * excludedGeneratedFiles?, parseFailures?}. Non-semantic exclusion: cacheWarnings only.
 *
 * Q2 Branch B: failure states cached with exact category + provenance; parity must hold
 * for failure states too (malformed ON == malformed OFF).
 */

type Intervals = Map<string, { start: number; end: number }[]>;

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
      'export function bar(y: number): number {',
      '  if (y > 10) return y;',
      '  if (y > 5) return y - 1;',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  );

  const intervals: Intervals = new Map([
    ['src/foo.ts', [{ start: 1, end: 13 }]],
  ]);
  return { tempDir, intervals };
}

async function writeLcovCoverage(tempDir: string): Promise<string> {
  // LCOV with FN/FNDA records so diagnostics.functionCoverage is exercised.
  const lcov = [
    'TN:',
    'SF:src/foo.ts',
    'FN:1,foo',
    'FNDA:2,foo',
    'FN:8,bar',
    'FNDA:0,bar',
    'FNF:2',
    'FNH:1',
    'DA:1,2',
    'DA:2,2',
    'DA:3,1',
    'DA:5,1',
    'DA:8,0',
    'DA:9,0',
    'DA:10,0',
    'DA:11,0',
    'LF:8',
    'LH:4',
    'end_of_record',
    '',
  ].join('\n');
  const lcovPath = path.join(tempDir, 'coverage.lcov');
  await fs.writeFile(lcovPath, lcov);
  return lcovPath;
}

async function writeMalformedScannedCoverage(tempDir: string): Promise<void> {
  const tr = path.join(tempDir, 'TestResults', 'run-1');
  await fs.mkdir(tr, { recursive: true });
  await fs.writeFile(path.join(tr, 'coverage.cobertura.xml'), '<coverage><not-valid');
}

describe('CC-CACHE-FULL-PARITY (WP2.4 Task 17) canonical semantic parity across cache modes', () => {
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

  test('cache OFF vs ON (cold) produce identical semantic evidence output (full projection)', async () => {
    const setup = await setupRepo('cc-full-parity-off-on-');
    tempDir = setup.tempDir;
    const lcovPath = await writeLcovCoverage(tempDir);

    // Cache OFF (uncached provider path).
    initProviderConfig(undefined);
    clearCacheWarnings();
    const off = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    // Cache ON (cached provider path), cold cache.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onCold = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    expect(projectSemanticParity(onCold)).toEqual(projectSemanticParity(off));
  });

  test('cache ON cold vs warm produce identical semantic evidence output on identical repository', async () => {
    const setup = await setupRepo('cc-full-parity-cold-warm-');
    tempDir = setup.tempDir;
    const lcovPath = await writeLcovCoverage(tempDir);

    // Cold (cache ON, first run populates cache).
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const cold = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    // Warm (cache ON, second run reads from cache).
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const warm = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    expect(projectSemanticParity(warm)).toEqual(projectSemanticParity(cold));
  });

  test('cache OFF vs ON vs warm all identical (end-to-end parity anchor)', async () => {
    const setup = await setupRepo('cc-full-parity-all-modes-');
    tempDir = setup.tempDir;
    const lcovPath = await writeLcovCoverage(tempDir);

    initProviderConfig(undefined);
    clearCacheWarnings();
    const off = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onCold = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onWarm = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);

    const pOff = projectSemanticParity(off);
    const pCold = projectSemanticParity(onCold);
    const pWarm = projectSemanticParity(onWarm);

    expect(pCold).toEqual(pOff);
    expect(pWarm).toEqual(pOff);
    expect(pWarm).toEqual(pCold);
  });

  test('semantic projection covers required Q1 fields and excludes only cacheWarnings', async () => {
    const setup = await setupRepo('cc-full-parity-projection-shape-');
    tempDir = setup.tempDir;
    const lcovPath = await writeLcovCoverage(tempDir);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const out = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, lcovPath);
    const projected = projectSemanticParity(out);

    // Required top-level semantic fields (Q1).
    expect(projected).toHaveProperty('schemaVersion');
    expect(projected).toHaveProperty('analysis.base');
    expect(projected).toHaveProperty('analysis.target');
    expect(projected).toHaveProperty('capabilities');
    expect(projected).toHaveProperty('changedFunctions');
    expect(projected).toHaveProperty('policy.crapThreshold', 30);
    expect(projected).toHaveProperty('ruleResults');
    expect(projected).toHaveProperty('analysisStatus');
    expect(projected).toHaveProperty('gate');
    expect(projected).toHaveProperty('completeness');

    // Capabilities shape includes all evidence fields.
    expect(projected.capabilities).toEqual(
      expect.objectContaining({
        git: expect.any(String),
        complexity: expect.any(String),
        coverageArtifact: expect.any(String),
      }),
    );

    // Changed functions carry all semantic per-function fields.
    expect(Array.isArray(projected.changedFunctions)).toBe(true);
    for (const fn of projected.changedFunctions as Record<string, unknown>[]) {
      expect(fn).toHaveProperty('file');
      expect(fn).toHaveProperty('method');
      expect(fn).toHaveProperty('lineStart');
      expect(fn).toHaveProperty('lineEnd');
      expect(fn).toHaveProperty('cc');
      expect(fn).toHaveProperty('coverage');
      expect(fn).toHaveProperty('crap');
      expect(fn).toHaveProperty('coverageKind');
      expect(fn).toHaveProperty('analyzerStatus');
      expect(fn).toHaveProperty('source');
    }

    // Rule results carry all semantic fields (RuleResult shape).
    for (const rr of projected.ruleResults as Record<string, unknown>[]) {
      expect(rr).toHaveProperty('ruleId');
      expect(rr).toHaveProperty('result');
      expect(rr).toHaveProperty('file');
      expect(rr).toHaveProperty('method');
      expect(rr).toHaveProperty('crap');
      expect(rr).toHaveProperty('threshold');
      expect(rr).toHaveProperty('cc');
      expect(rr).toHaveProperty('coverage');
    }

    // Diagnostics semantic subfields present when diagnostics exist.
    if (out.diagnostics) {
      expect(projected).toHaveProperty('diagnostics.lineage');
      expect(projected).toHaveProperty('diagnostics.quality');
    }

    // Non-semantic exclusion: cacheWarnings only (and it is not on EvidenceOutput at all).
    expect(NON_SEMANTIC_EXCLUSIONS).toEqual(['cacheWarnings']);
    expect('cacheWarnings' in (projected as Record<string, unknown>)).toBe(false);
    expect('cacheWarnings' in (out as unknown as Record<string, unknown>)).toBe(false);
  });

  test('failure-state parity (Q2): malformed scanned coverage cache OFF vs ON identical semantic projection', async () => {
    const setup = await setupRepo('cc-full-parity-malformed-');
    tempDir = setup.tempDir;
    await writeMalformedScannedCoverage(tempDir);

    initProviderConfig(undefined);
    clearCacheWarnings();
    const off = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onCold = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onWarm = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    // Failure state contract: malformed preserved, never downgraded.
    for (const o of [off, onCold, onWarm]) {
      expect(o.analysisStatus).toBe('FAILED');
      expect(o.gate).toBe('FAILED');
      expect(o.completeness).toBe('INCOMPLETE');
      expect(o.coverageErrorReason).toBe('malformed');
      expect(o.capabilities.coverageArtifact).toBe('failed');
    }

    const pOff = projectSemanticParity(off);
    expect(projectSemanticParity(onCold)).toEqual(pOff);
    expect(projectSemanticParity(onWarm)).toEqual(pOff);
  });

  test('missing-coverage parity: absent state identical across OFF/ON/warm (not downgraded to malformed)', async () => {
    const setup = await setupRepo('cc-full-parity-missing-');
    tempDir = setup.tempDir;
    // No coverage artifacts.

    initProviderConfig(undefined);
    clearCacheWarnings();
    const off = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onCold = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const onWarm = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    for (const o of [off, onCold, onWarm]) {
      expect(o.gate).toBe('NOT_EVALUATED');
      expect(o.completeness).toBe('INCOMPLETE');
      expect(o.capabilities.coverageArtifact).toBe('absent');
      expect(o.coverageErrorReason).toBeUndefined();
    }

    const pOff = projectSemanticParity(off);
    expect(projectSemanticParity(onCold)).toEqual(pOff);
    expect(projectSemanticParity(onWarm)).toEqual(pOff);
  });
});
