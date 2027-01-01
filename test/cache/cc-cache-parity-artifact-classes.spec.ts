/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { buildEvidenceOutput, initProviderConfig } from '../../src/evidence.js';
import { registerCachedProviders, clearCacheWarnings } from '../../src/cache.js';

/**
 * WP2.4 CC-CACHE-03 / Task 7 (RED): evidence-level parity across cache OFF vs ON
 * for artifact classes: malformed, missing, unsupported, symlink rejection.
 *
 * Owner rulings (2026-12-31):
 * - Q1: canonical projection = all evidence output fields semantic; cacheWarnings
 *   is the ONLY non-semantic exclusion.
 * - Q2 Branch B (bounded failure-caching): failure results ARE cached with exact
 *   failure category + provenance preserved. malformed->malformed, absent->absent,
 *   never downgraded to NOT_EVALUATED; a cache cannot downgrade FAILED to absent/NOT_EVALUATED.
 */

type Intervals = Map<string, { start: number; end: number }[]>;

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
      coverageKind: f.coverageKind,
    })),
    ruleResults: out.ruleResults,
  };
}

async function setupRepo(prefix: string): Promise<{ tempDir: string; intervals: Intervals }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  process.chdir(tempDir);
  await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
  await fs.mkdir(path.join(tempDir, '.cache'), { recursive: true });
  process.env.CHECKCHANGE_CACHE_DIR = path.join(tempDir, '.cache');

  // Minimal TS source so complexity can be measured (non-vacuous evidence path).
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

async function runCacheOffOn(intervals: Intervals, tempDir: string, threshold = 30) {
  // Cache OFF: no cached provider registration.
  initProviderConfig(undefined);
  clearCacheWarnings();
  const uncached = await buildEvidenceOutput('HEAD', intervals, tempDir, threshold);

  // Cache ON: register cached providers, same inputs.
  initProviderConfig(undefined);
  registerCachedProviders();
  clearCacheWarnings();
  const cached = await buildEvidenceOutput('HEAD', intervals, tempDir, threshold);

  return { uncached, cached };
}

describe('CC-CACHE-03 artifact-class parity (cache OFF vs ON, evidence level)', () => {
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

  test('malformed literal artifact (explicit unreadable coverage file / directory) => identical evidence + FAILED/malformed, never downgraded', async () => {
    const setup = await setupRepo('cc-cache-parity-malformed-literal-');
    tempDir = setup.tempDir;

    // Explicit coverage file that is a DIRECTORY: reading it throws (EISDIR).
    // Uncached readCoverageFile catches and returns
    // {available:true,error:true,reason:'malformed'} (coverage.ts:1057-1059).
    // Cached cachedReadCoveragePath generic catch returns
    // {available:false,error:true,reason:<msg>} (cache.ts:536) with no
    // normalization on the explicit --coverage-file path (cache.ts:596).
    // This exposes the WP2.4 parity defect.
    const explicitCov = path.join(tempDir, 'coverage-dir-as-file.json');
    await fs.mkdir(explicitCov, { recursive: true });

    // Cache OFF: explicit coverageFile.
    initProviderConfig(undefined);
    clearCacheWarnings();
    const uncached = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, explicitCov);

    // Cache ON: same explicit coverageFile.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const cached = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30, explicitCov);

    // Explicit evidence-level fields.
    expect(cached.gate).toBe(uncached.gate);
    expect(cached.completeness).toBe(uncached.completeness);
    expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
    expect(cached.capabilities.coverageArtifact).toBe(uncached.capabilities.coverageArtifact);
    expect(cached.diagnostics?.quality).toEqual(uncached.diagnostics?.quality);

    // Malformed contract: FAILED/malformed, never downgraded to absent/NOT_EVALUATED.
    expect(uncached.analysisStatus).toBe('FAILED');
    expect(uncached.gate).toBe('FAILED');
    expect(uncached.completeness).toBe('INCOMPLETE');
    expect(uncached.coverageErrorReason).toBe('malformed');
    expect(uncached.capabilities.coverageArtifact).toBe('failed');
    expect(cached.analysisStatus).toBe('FAILED');
    expect(cached.gate).toBe('FAILED');
    expect(cached.completeness).toBe('INCOMPLETE');
    expect(cached.coverageErrorReason).toBe('malformed');
    expect(cached.capabilities.coverageArtifact).toBe('failed');

    expect(semanticProjection(cached)).toEqual(semanticProjection(uncached));
  });

  test('missing artifact (no coverage file) => identical evidence + absent, never upgraded to FAILED/malformed', async () => {
    const setup = await setupRepo('cc-cache-parity-missing-');
    tempDir = setup.tempDir;
    // No coverage artifacts created.

    const { uncached, cached } = await runCacheOffOn(setup.intervals, tempDir);

    expect(cached.gate).toBe(uncached.gate);
    expect(cached.completeness).toBe(uncached.completeness);
    expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
    expect(cached.capabilities.coverageArtifact).toBe(uncached.capabilities.coverageArtifact);
    expect(cached.diagnostics?.quality).toEqual(uncached.diagnostics?.quality);

    // Missing/absent contract (NOT malformed/FAILED).
    expect(uncached.analysisStatus).toBe('SUCCESS');
    expect(uncached.gate).toBe('NOT_EVALUATED');
    expect(uncached.completeness).toBe('INCOMPLETE');
    expect(uncached.coverageErrorReason).toBeUndefined();
    expect(uncached.capabilities.coverageArtifact).toBe('absent');
    expect(uncached.gateReason).toBe('coverage-absent');
    expect(cached.capabilities.coverageArtifact).toBe('absent');
    expect(cached.coverageErrorReason).toBeUndefined();

    expect(semanticProjection(cached)).toEqual(semanticProjection(uncached));
  });

  test('unsupported artifact class (non-supported changed files only) => identical evidence + UNSUPPORTED/NOT_EVALUATED/no-supported-file-extensions', async () => {
    const setup = await setupRepo('cc-cache-parity-unsupported-');
    tempDir = setup.tempDir;

    // Non-supported extension intervals only (no .ts/.js/.py etc. supported for complexity here).
    const unsupportedIntervals: Intervals = new Map([
      ['README.md', [{ start: 1, end: 2 }]],
    ]);

    const { uncached, cached } = await runCacheOffOn(unsupportedIntervals, tempDir);

    expect(cached.gate).toBe(uncached.gate);
    expect(cached.completeness).toBe(uncached.completeness);
    expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
    expect(cached.capabilities.coverageArtifact).toBe(uncached.capabilities.coverageArtifact);
    expect(cached.diagnostics?.quality).toEqual(uncached.diagnostics?.quality);

    // Unsupported contract.
    expect(uncached.analysisStatus).toBe('UNSUPPORTED');
    expect(uncached.gate).toBe('NOT_EVALUATED');
    expect(uncached.completeness).toBe('INCOMPLETE');
    expect(uncached.gateReason).toBe('no-supported-file-extensions');
    // No malformed downgrade/upgrade.
    expect(uncached.coverageErrorReason).not.toBe('malformed');

    expect(semanticProjection(cached)).toEqual(semanticProjection(uncached));
  });

  test('symlink-rejected auto-discovered artifact => identical evidence + malformed (rejected) classification preserved', async () => {
    const setup = await setupRepo('cc-cache-parity-symlink-');
    tempDir = setup.tempDir;

    // Create a real coverage file outside the repo root, then symlink a literal
    // candidate to it. Auto-discovered read must reject via containment guard.
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-cache-outside-'));
    const outsideFile = path.join(outsideDir, 'coverage-final.json');
    writeFileSync(outsideFile, JSON.stringify({}));

    const coverageDir = path.join(tempDir, 'coverage');
    mkdirSync(coverageDir, { recursive: true });
    const linkPath = path.join(coverageDir, 'coverage-final.json');
    symlinkSync(outsideFile, linkPath);

    try {
      const { uncached, cached } = await runCacheOffOn(setup.intervals, tempDir);

      expect(cached.gate).toBe(uncached.gate);
      expect(cached.completeness).toBe(uncached.completeness);
      expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
      expect(cached.capabilities.coverageArtifact).toBe(uncached.capabilities.coverageArtifact);
      expect(cached.diagnostics?.quality).toEqual(uncached.diagnostics?.quality);

      // Symlink escape is rejected as malformed by both paths (security parity).
      // Must not be downgraded to absent/NOT_EVALUATED.
      expect(uncached.analysisStatus).toBe('FAILED');
      expect(uncached.gate).toBe('FAILED');
      expect(uncached.completeness).toBe('INCOMPLETE');
      expect(uncached.coverageErrorReason).toBe('malformed');
      expect(uncached.capabilities.coverageArtifact).toBe('failed');
      expect(cached.analysisStatus).toBe('FAILED');
      expect(cached.gate).toBe('FAILED');
      expect(cached.coverageErrorReason).toBe('malformed');
      expect(cached.capabilities.coverageArtifact).toBe('failed');

      expect(semanticProjection(cached)).toEqual(semanticProjection(uncached));
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
