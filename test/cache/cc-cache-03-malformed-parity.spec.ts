/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readCoverage } from '../../src/coverage.js';
import { initProviderConfig, getProvider, buildEvidenceOutput } from '../../src/evidence.js';
import { registerCachedProviders, clearCacheWarnings } from '../../src/cache.js';

// CC-CACHE-03: malformed scanned (TestResults) coverage artifact.
// Uncached readCoverage() finds the scanned TestResults cobertura file, fails to
// convert it, and returns error:true reason:'malformed' (FAILED/malformed).
// Post-WP1.3, cached readCoverage() (registerCachedProviders) makes the same
// security decision and surfaces the identical malformed/error shape.
// WP2.4 extension (Task 7, RED): assert FULL evidence-level parity (gate,
// completeness, coverageErrorReason, capabilities.coverageArtifact,
// diagnostics.quality) across cache OFF vs ON. cacheWarnings is the only
// non-semantic exclusion (owner ruling Q1/Q2).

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

describe('CC-CACHE-03 malformed scanned coverage parity (cache vs uncached)', () => {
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

  test('malformed scanned TestResults artifact => identical malformed/error shape in cached and uncached modes', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-cache-03-'));
    process.chdir(tempDir);
    await fs.mkdir(path.join(tempDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tempDir, '.cache'), { recursive: true });
    process.env.CHECKCHANGE_CACHE_DIR = path.join(tempDir, '.cache');

    // Malformed Cobertura XML placed where scanCoberturaUnderTestResults looks.
    const tr = path.join(tempDir, 'TestResults', 'run-1');
    await fs.mkdir(tr, { recursive: true });
    await fs.writeFile(
      path.join(tr, 'coverage.cobertura.xml'),
      '<coverage><not-valid',
    );

    // No literal coverage candidates (.coverage, coverage.xml, coverage.json,
    // coverage/coverage-final.json) exist — only the scanned TestResults artifact.

    // Uncached: readCoverage scans TestResults and surfaces malformed.
    const uncached = await readCoverage(tempDir);
    expect(uncached.available).toBe(true);
    expect(uncached.error).toBe(true);
    expect(uncached.reason).toBe('malformed');
    expect(uncached.coverageMap).toBeNull();

    // Cached: provider readCoverage scans TestResults and surfaces malformed.
    initProviderConfig(undefined);
    registerCachedProviders();
    const provider = getProvider('.ts');
    expect(provider).toBeDefined();
    const cached = await provider!.readCoverage(tempDir);

    // Symmetric outcome: cached path matches uncached malformed/error shape.
    expect(cached.available).toBe(true);
    expect(cached.error).toBe(true);
    expect(cached.reason).toBe('malformed');
    expect(cached.coverageMap).toBeNull();
    // Mode-parity anchor: both modes agree on error.
    expect(uncached.error).toBe(true);
    expect(cached.error).toBe(uncached.error);
  });

  test('malformed scanned TestResults artifact => identical evidence-level output (gate/completeness/coverageErrorReason/capabilities/diagnostics.quality) cache OFF vs ON', async () => {
    const setup = await setupRepo('cc-cache-03-evidence-');
    tempDir = setup.tempDir;

    // Malformed Cobertura XML placed where scanCoberturaUnderTestResults looks.
    const tr = path.join(tempDir, 'TestResults', 'run-1');
    await fs.mkdir(tr, { recursive: true });
    await fs.writeFile(path.join(tr, 'coverage.cobertura.xml'), '<coverage><not-valid');

    // Cache OFF (uncached provider path): no cached provider registration.
    initProviderConfig(undefined);
    clearCacheWarnings();
    const uncachedOut = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    // Cache ON: register cached providers, same inputs.
    initProviderConfig(undefined);
    registerCachedProviders();
    clearCacheWarnings();
    const cachedOut = await buildEvidenceOutput('HEAD', setup.intervals, tempDir, 30);

    // Explicit evidence-level fields (WP2.4 acceptance).
    expect(cachedOut.gate).toBe(uncachedOut.gate);
    expect(cachedOut.completeness).toBe(uncachedOut.completeness);
    expect(cachedOut.coverageErrorReason).toBe(uncachedOut.coverageErrorReason);
    expect(cachedOut.capabilities.coverageArtifact).toBe(uncachedOut.capabilities.coverageArtifact);
    expect(cachedOut.diagnostics?.quality).toEqual(uncachedOut.diagnostics?.quality);

    // Malformed artifact contract (must not be downgraded to absent/NOT_EVALUATED).
    expect(uncachedOut.analysisStatus).toBe('FAILED');
    expect(uncachedOut.gate).toBe('FAILED');
    expect(uncachedOut.completeness).toBe('INCOMPLETE');
    expect(uncachedOut.coverageErrorReason).toBe('malformed');
    expect(uncachedOut.capabilities.coverageArtifact).toBe('failed');

    // Full semantic projection parity (Q1: cacheWarnings excluded as non-semantic).
    expect(semanticProjection(cachedOut)).toEqual(semanticProjection(uncachedOut));
  });
});
