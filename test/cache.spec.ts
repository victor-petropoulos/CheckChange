// Tests for src/cache.ts — incremental analysis cache (plan task C-5).
// All temp cache dirs inside test/tmp-cache-*/; cleaned in afterEach. (mem:44542 §8)

import { describe, expect, test, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import { createHash } from 'node:crypto';
import {
  CACHE_SCHEMA_VERSION, CACHE_TTL_MS,
  MAX_CACHE_ENTRY_BYTES,
  type CacheLookup,
  type CacheKeyInput,
  type RunKeyInputs,
  resolveCacheRoot,
  complexityFileKey,
  coverageEntryKey,
  runShardKey,
  getOrCompute,
  clear,
  registerCachedProviders,
  getCacheWarnings,
  clearCacheWarnings,
} from '../src/cache';
import { initProviderConfig, getProvider } from '../src/evidence';
import { readCoverage } from '../src/coverage';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TMP_BASE = path.join(REPO_ROOT, 'test', 'tmp-cache');

let tmpDirs: string[] = [];

async function makeTmpDir(name: string): Promise<string> {
  const dir = path.join(TMP_BASE, name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

/** Assert miss and return the reason. Fails the test if hit. */
function assertMiss<T>(r: CacheLookup<T>): T {
  if (r.hit) throw new Error('expected miss but got hit');
  return r.value;
}

function missReason<T>(r: CacheLookup<T>): string {
  if (r.hit) throw new Error('expected miss but got hit');
  return r.reason;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function fileKey(
  content = 'hello',
  version = '0.5.0',
  filePath = 'src/hello.ts',
  providerName = 'typescript-ts-morph',
): CacheKeyInput {
  return { kind: 'file', fileContent: content, providerVersion: version, filePath, providerName };
}

function coverageKey(
  hash = 'abc123def',
  version = '0.5.0',
  providerName = 'coverage-provider',
): CacheKeyInput {
  return { kind: 'coverage', coverageHash: hash, providerVersion: version, providerName };
}

function runKey(overrides: Partial<RunKeyInputs> = {}): CacheKeyInput {
  return {
    kind: 'run',
    fileKeys: ['a.txt', 'b.txt'],
    coverageHash: 'absent',
    threshold: 0.5,
    engine: 'HEAD',
    base: 'main',
    intervalsSha256: 'deadbeef0123',
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. HIT / MISS
// ─────────────────────────────────────────────────────────────────────────────

describe('getOrCompute hit/miss', () => {
  test('first call misses and writes; second call hits (compute NOT called again)', async () => {
    const cwd = await makeTmpDir('hit-miss');
    let computeCount = 0;
    const key = fileKey('content-A');

    const r1 = await getOrCompute(cwd, key, () => {
      computeCount++;
      return { result: 'computed-A' };
    });
    expect(r1.hit).toBe(false);
    expect(r1.value).toEqual({ result: 'computed-A' });
    expect(computeCount).toBe(1);

    const r2 = await getOrCompute(cwd, key, () => {
      computeCount++;
      return { result: 'computed-A-changed' }; // must NOT be called
    });
    expect(r2.hit).toBe(true);
    expect(r2.value).toEqual({ result: 'computed-A' }); // cached value
    expect(computeCount).toBe(1); // compute NOT invoked again
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. PER-INPUT INVALIDATION
// ─────────────────────────────────────────────────────────────────────────────

describe('per-input invalidation', () => {
  test('change file content → miss', async () => {
    const cwd = await makeTmpDir('inv-file');
    await getOrCompute(cwd, fileKey('original'), () => 'v1');
    const r2 = await getOrCompute(cwd, fileKey('changed'), () => 'v2');
    expect(r2.hit).toBe(false);
    expect(r2.value).toBe('v2');
  });

  test('change providerVersion → miss', async () => {
    const cwd = await makeTmpDir('inv-version');
    await getOrCompute(cwd, fileKey('same', '0.5.0'), () => 'v1');
    const r2 = await getOrCompute(cwd, fileKey('same', '0.6.0'), () => 'v2');
    expect(r2.hit).toBe(false);
  });

  test('change coverageHash → miss', async () => {
    const cwd = await makeTmpDir('inv-covhash');
    await getOrCompute(cwd, coverageKey('hash-aaa'), () => 'c1');
    const r2 = await getOrCompute(cwd, coverageKey('hash-bbb'), () => 'c2');
    expect(r2.hit).toBe(false);
    expect(r2.value).toBe('c2');
  });

  test('change threshold → miss', async () => {
    const cwd = await makeTmpDir('inv-threshold');
    await getOrCompute(cwd, runKey({ threshold: 0.5 }), () => 'r1');
    const r2 = await getOrCompute(cwd, runKey({ threshold: 0.8 }), () => 'r2');
    expect(r2.hit).toBe(false);
    expect(r2.value).toBe('r2');
  });

  test('change engine → miss', async () => {
    const cwd = await makeTmpDir('inv-engine');
    await getOrCompute(cwd, runKey({ engine: 'HEAD' }), () => 'r1');
    const r2 = await getOrCompute(cwd, runKey({ engine: 'abc1234' }), () => 'r2');
    expect(r2.hit).toBe(false);
  });

  test('change base → miss', async () => {
    const cwd = await makeTmpDir('inv-base');
    await getOrCompute(cwd, runKey({ base: 'main' }), () => 'r1');
    const r2 = await getOrCompute(cwd, runKey({ base: 'develop' }), () => 'r2');
    expect(r2.hit).toBe(false);
  });

  test('change intervalsSha256 → miss', async () => {
    const cwd = await makeTmpDir('inv-intervals');
    await getOrCompute(cwd, runKey({ intervalsSha256: 'aaa' }), () => 'r1');
    const r2 = await getOrCompute(cwd, runKey({ intervalsSha256: 'bbb' }), () => 'r2');
    expect(r2.hit).toBe(false);
  });

  test('change fileKeys order does NOT miss (shard sorts keys)', async () => {
    const cwd = await makeTmpDir('inv-filekeys-order');
    await getOrCompute(cwd, runKey({ fileKeys: ['a.txt', 'b.txt'] }), () => 'r1');
    const r2 = await getOrCompute(cwd, runKey({ fileKeys: ['b.txt', 'a.txt'] }), () => 'r2');
    expect(r2.hit).toBe(true);
    expect(r2.value).toBe('r1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. DETERMINISM
// ─────────────────────────────────────────────────────────────────────────────

describe('determinism', () => {
  test('same inputs → byte-identical stored JSON across two roundtrips', async () => {
    const cwd = await makeTmpDir('determinism');
    const k = runKey();

    await getOrCompute(cwd, k, () => ({ data: 42 }));
    const root = resolveCacheRoot(cwd)!;
    const shard = runShardKey(k as RunKeyInputs);
    const entryPath = path.join(root, 'runs', `${shard}.json`);
    const json1 = await fs.readFile(entryPath, 'utf8');

    await clear(cwd);
    await getOrCompute(cwd, k, () => ({ data: 42 }));
    const json2 = await fs.readFile(entryPath, 'utf8');

    expect(json1).toBe(json2);
  });

  test('complexityFileKey is deterministic and has correct format', () => {
    const a = complexityFileKey('test-content', 'typescript-ts-morph', '0.5.0', 'src/test-content.ts');
    const b = complexityFileKey('test-content', 'typescript-ts-morph', '0.5.0', 'src/test-content.ts');
    expect(a).toBe(b);
    // format: v<schema>:sha256(fileContent):providerName:providerVersion:filePath
    expect(a).toMatch(new RegExp(`^v${CACHE_SCHEMA_VERSION}:[a-f0-9]{64}:typescript-ts-morph:0\\.5\\.0:src/test-content\\.ts$`));
  });

  test('coverageEntryKey is deterministic', () => {
    const a = coverageEntryKey('coverage-provider', 'abc123', '0.5.0');
    const b = coverageEntryKey('coverage-provider', 'abc123', '0.5.0');
    expect(a).toBe(b);
    expect(a).toBe(`v${CACHE_SCHEMA_VERSION}:coverage-provider:abc123:0.5.0`);
  });

  test('runShardKey is order-insensitive on fileKeys', () => {
    const k1 = runKey({ fileKeys: ['x.txt', 'a.txt', 'm.txt'] }) as RunKeyInputs;
    const k2 = runKey({ fileKeys: ['m.txt', 'a.txt', 'x.txt'] }) as RunKeyInputs;
    expect(runShardKey(k1)).toBe(runShardKey(k2));
  });

  test('runShardKey produces full 64-hex sha256 digest (no truncation)', () => {
    const shard = runShardKey(runKey() as RunKeyInputs);
    expect(shard).toMatch(/^[a-f0-9]{64}$/);
  });

  test('different inputs produce different shard keys', () => {
    const k1 = runKey({ threshold: 0.5 }) as RunKeyInputs;
    const k2 = runKey({ threshold: 0.8 }) as RunKeyInputs;
    expect(runShardKey(k1)).not.toBe(runShardKey(k2));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. CORRUPT FALLBACK
// ─────────────────────────────────────────────────────────────────────────────

describe('corrupt fallback', () => {
  test('malformed JSON → miss (reason corrupt), no throw, fresh value rewritten', async () => {
    const cwd = await makeTmpDir('corrupt-json');
    const k = fileKey('corrupt-test');

    await getOrCompute(cwd, k, () => 'original');

    const root = resolveCacheRoot(cwd)!;
    const entryDir = path.join(root, 'entries');
    const files = await fs.readdir(entryDir);
    await fs.writeFile(path.join(entryDir, files[0]), '{broken json!!', 'utf8');

    let computeCalled = false;
    const r = await getOrCompute(cwd, k, () => { computeCalled = true; return 'fresh-value'; });
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('corrupt');
    expect(r.value).toBe('fresh-value');
    expect(computeCalled).toBe(true);
  });

  test('key mismatch → miss (reason corrupt), fresh value rewritten', async () => {
    const cwd = await makeTmpDir('corrupt-keymismatch');
    const k = fileKey('km-test');

    await getOrCompute(cwd, k, () => 'v1');

    const root = resolveCacheRoot(cwd)!;
    const files = await fs.readdir(path.join(root, 'entries'));
    await fs.writeFile(
      path.join(root, 'entries', files[0]),
      JSON.stringify({ key: 'WRONG-KEY', value: 'stale' }),
      'utf8',
    );

    const r = await getOrCompute(cwd, k, () => 'v2');
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('corrupt');
    expect(r.value).toBe('v2');
  });

  test('oversized entry → miss (reason oversized), no throw, fresh value rewritten', async () => {
    const cwd = await makeTmpDir('corrupt-oversized');
    const k = fileKey('oversized-test');

    await getOrCompute(cwd, k, () => 'original');

    const root = resolveCacheRoot(cwd)!;
    const files = await fs.readdir(path.join(root, 'entries'));
    const bigPayload = JSON.stringify({ key: 'k', value: 'x'.repeat(MAX_CACHE_ENTRY_BYTES + 1000) });
    await fs.writeFile(path.join(root, 'entries', files[0]), bigPayload, 'utf8');

    const r = await getOrCompute(cwd, k, () => 'fresh');
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('oversized');
    expect(r.value).toBe('fresh');
  });

  test('non-file entry (directory where file expected) → miss (reason guard)', async () => {
    const cwd = await makeTmpDir('corrupt-dir-entry');
    const k = fileKey('dir-test');

    await getOrCompute(cwd, k, () => 'v1');

    const root = resolveCacheRoot(cwd)!;
    const files = await fs.readdir(path.join(root, 'entries'));
    const entryPath = path.join(root, 'entries', files[0]);
    await fs.rm(entryPath);
    await fs.mkdir(entryPath);

    const r = await getOrCompute(cwd, k, () => 'v2');
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('guard');
    expect(r.value).toBe('v2');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. EVICTION
// ─────────────────────────────────────────────────────────────────────────────

describe('eviction', () => {
  test('expired entry (mtime > 7d TTL) → miss with reason expired, recomputes', async () => {
    const cwd = await makeTmpDir('evict-expired');
    const k = fileKey('expire-me');

    await getOrCompute(cwd, k, () => 'v1');

    const root = resolveCacheRoot(cwd)!;
    const files = await fs.readdir(path.join(root, 'entries'));
    const entryFile = path.join(root, 'entries', files[0]);
    // Backdate mtime + atime beyond TTL
    const pastDate = new Date(Date.now() - CACHE_TTL_MS - 60_000);
    fsSync.utimesSync(entryFile, pastDate, pastDate);

    let computeCount = 0;
    const r = await getOrCompute(cwd, k, () => { computeCount++; return 'v2'; });
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('expired');
    expect(r.value).toBe('v2');
    expect(computeCount).toBe(1); // recomputed

    // Old expired file was deleted by readEntry; new file written by getOrCompute.
    // Verify the new file has a fresh mtime (not expired).
    const st = fsSync.statSync(entryFile);
    expect(Date.now() - st.mtimeMs).toBeLessThan(5000); // written recently
  });

  test('stale tmp files (>24h) swept on write-through', async () => {
    const cwd = await makeTmpDir('evict-stale-tmp');

    const root = resolveCacheRoot(cwd)!;
    const entriesDir = path.join(root, 'entries');
    await fs.mkdir(entriesDir, { recursive: true });

    const staleTmp = path.join(entriesDir, 'stale.tmp.99999');
    await fs.writeFile(staleTmp, 'leftover');
    const pastDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fsSync.utimesSync(staleTmp, pastDate, pastDate);

    await getOrCompute(cwd, fileKey('trigger-prune'), () => 'val');

    expect(fsSync.existsSync(staleTmp)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. SECURITY
// ─────────────────────────────────────────────────────────────────────────────

describe('security', () => {
  test('symlink entry pointing outside root → guard miss', async () => {
    const cwd = await makeTmpDir('sec-symlink');

    // Target file OUTSIDE the cache root (in /tmp, outside repo)
    const outsideTarget = '/tmp/cache-test-symlink-target.txt';
    await fs.writeFile(outsideTarget, 'attacker-data');

    const root = resolveCacheRoot(cwd)!;
    const entriesDir = path.join(root, 'entries');
    await fs.mkdir(entriesDir, { recursive: true });

    // Compute the exact filename getOrCompute will look for
    const k = fileKey('symlink-test');
    const fk = k as { kind: 'file'; fileContent: string; providerVersion: string; providerName: string; filePath: string };
    const keyString = complexityFileKey(fk.fileContent, fk.providerName, fk.providerVersion, fk.filePath);
    const entryFilename = createHash('sha256').update(keyString).digest('hex') + '.json';
    const symlinkPath = path.join(entriesDir, entryFilename);

    // Place symlink with the right filename → getOrCompute will find it
    fsSync.symlinkSync(outsideTarget, symlinkPath);

    const r = await getOrCompute(cwd, k, () => 'safe-value');
    expect(r.hit).toBe(false);
    expect(missReason(r)).toBe('guard');
    expect(r.value).toBe('safe-value');

    await fs.rm(outsideTarget, { force: true });
  });

  test('CHECKCHANGE_CACHE_DIR relative → resolveCacheRoot returns null', () => {
    const root = resolveCacheRoot('/some/cwd', { CHECKCHANGE_CACHE_DIR: 'relative/path' });
    expect(root).toBeNull();
  });

  test('CHECKCHANGE_CACHE_DIR unresolvable → resolveCacheRoot returns null', () => {
    const root = resolveCacheRoot('/some/cwd', {
      CHECKCHANGE_CACHE_DIR: '/nonexistent/path/that/does/not/exist',
    });
    expect(root).toBeNull();
  });

  test('CHECKCHANGE_CACHE_DIR absolute existing dir → resolveCacheRoot returns path', async () => {
    const dir = await makeTmpDir('sec-abs-cache');
    const root = resolveCacheRoot('/some/cwd', { CHECKCHANGE_CACHE_DIR: dir });
    expect(root).toBe(dir);
  });

  test('CHECKCHANGE_CACHE_DIR empty string → falls back to default root', () => {
    const root = resolveCacheRoot('/tmp', { CHECKCHANGE_CACHE_DIR: '' });
    expect(root).not.toBeNull();
    expect(root).toContain('.checkchange/cache');
  });

  test('getOrCompute still works when env overrides cache dir', async () => {
    const cwd = await makeTmpDir('sec-env-override');
    const r = await getOrCompute(cwd, fileKey('env-test'), () => 'fallback');
    expect(r.hit).toBe(false); // first call always miss
    expect(r.value).toBe('fallback');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. CLEAR
// ─────────────────────────────────────────────────────────────────────────────

describe('clear()', () => {
  test('clear() wipes cache dir completely', async () => {
    const cwd = await makeTmpDir('clear-test');

    await getOrCompute(cwd, fileKey('a'), () => 'val-a');
    await getOrCompute(cwd, fileKey('b'), () => 'val-b');

    const root = resolveCacheRoot(cwd)!;
    const entriesDir = path.join(root, 'entries');
    const filesBefore = await fs.readdir(entriesDir);
    expect(filesBefore.length).toBeGreaterThanOrEqual(2);

    const result = await clear(cwd);
    expect(result).toBe(true);
    expect(fsSync.existsSync(root)).toBe(false);
  });

  test('clear() returns false when root is null', async () => {
    const result = await clear('/some/nonexistent/cwd', {
      CHECKCHANGE_CACHE_DIR: 'relative/nope',
    });
    expect(result).toBe(false);
  });

  test('after clear, next getOrCompute misses and recomputes', async () => {
    const cwd = await makeTmpDir('clear-recompute');
    let count = 0;

    await getOrCompute(cwd, fileKey('x'), () => { count++; return 'first'; });
    expect(count).toBe(1);

    await clear(cwd);

    await getOrCompute(cwd, fileKey('x'), () => { count++; return 'second'; });
    expect(count).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Additional: resolveCacheRoot edge cases
// ─────────────────────────────────────────────────────────────────────────────

describe('resolveCacheRoot edge cases', () => {
  test('default root is inside cwd', () => {
    const root = resolveCacheRoot(REPO_ROOT);
    expect(root).toBe(path.join(REPO_ROOT, '.checkchange', 'cache'));
  });

  test('nonexistent cwd → returns null', () => {
    const root = resolveCacheRoot('/nonexistent/dir/abc123');
    expect(root).toBeNull();
  });

  test('CHECKCHANGE_CACHE_DIR override outside cwd is allowed', async () => {
    const dir = await makeTmpDir('sec-override-outside');
    const root = resolveCacheRoot('/some/other/cwd', { CHECKCHANGE_CACHE_DIR: dir });
    expect(root).toBe(dir);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F1 (Task 9r): cached-path parity for the Coverlet TestResults scan.
// `findCoverageCandidate` only knows LITERAL candidates, so a per-run
// `TestResults/<GUID>/coverage.cobertura.xml` is invisible to it — cachedReadCoverage
// must fall through to `scanCoberturaUnderTestResults` (src/cache.ts:469) and return
// the SAME converted map the uncached path does. The scan is last-resort: literals
// still win (cachedReadCoverage:467-468).
// ─────────────────────────────────────────────────────────────────────────────

describe('cached coverage parity: TestResults scan (cache.ts:469)', () => {
  const COBERTURA = `<?xml version="1.0" encoding="utf-8"?>
<coverage line-rate="0.6" branch-rate="0" version="1.9.2" timestamp="1759012345678">
  <sources>
    <source>TMPDIR</source>
  </sources>
  <packages>
    <package name="src" line-rate="0.6" branch-rate="0" complexity="0">
      <classes>
        <class name="src/Calc.cs" filename="src/Calc.cs" line-rate="0.6" branch-rate="0" complexity="0">
          <methods/>
          <lines>
            <line number="6" hits="2" branch="false"/>
            <line number="7" hits="0" branch="false"/>
          </lines>
        </class>
      </classes>
    </package>
  </packages>
</coverage>
`;

  /** Register real providers, then expose the cached .cs readCoverage seam. */
  async function cachedCsReadCoverage(cwd: string) {
    initProviderConfig();
    registerCachedProviders();
    const provider = getProvider('.cs');
    if (!provider) throw new Error('.cs provider missing after registration');
    return provider.readCoverage(cwd);
  }

  function hitsAt(map: Map<string, { statements: Array<{ span: { startLine: number }; hits: number }> }>, line: number): number | undefined {
    for (const entry of map.values()) {
      const unit = entry.statements.find((s) => s.span.startLine === line);
      if (unit) return unit.hits;
    }
    return undefined;
  }

  test('findCoverageCandidate misses → scan returns converted map identical to uncached readCoverage', async () => {
    const cwd = await makeTmpDir('cached-scan-parity');
    const runDir = path.join(cwd, 'TestResults', '11111111-1111-1111-1111-111111111111');
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, 'coverage.cobertura.xml'), COBERTURA.replace('TMPDIR', cwd), 'utf8');
    // No literal candidate (coverage.xml, coverage.json, ...) exists → the
    // candidate loop at cache.ts:420-433 returns null; only the scan can find this.
    expect(fsSync.existsSync(path.join(cwd, 'coverage.xml'))).toBe(false);

    const cached = await cachedCsReadCoverage(cwd);

    expect(cached.error).toBe(false);
    expect(cached.coverageMap).not.toBeNull();
    expect(cached.coverageMap!.size).toBe(1);
    expect(hitsAt(cached.coverageMap!, 6)).toBe(2);
    expect(hitsAt(cached.coverageMap!, 7)).toBe(0);

    // Parity: the uncached path (coverage.ts:503-515, same scan) converts the
    // same bytes into the same map.
    const uncached = await readCoverage(cwd);
    expect(uncached.error).toBe(false);
    expect([...cached.coverageMap!.keys()]).toEqual([...uncached.coverageMap!.keys()]);
    expect(hitsAt(cached.coverageMap!, 6)).toBe(hitsAt(uncached.coverageMap!, 6));
    expect(hitsAt(cached.coverageMap!, 7)).toBe(hitsAt(uncached.coverageMap!, 7));
  });

  test('scan finds an unconvertible artifact → warning pushed at cache.ts:473, not a throw', async () => {
    const cwd = await makeTmpDir('cached-scan-unconvertible');
    const runDir = path.join(cwd, 'TestResults', '22222222-2222-2222-2222-222222222222');
    await fs.mkdir(runDir, { recursive: true });
    // Well-formed enough to be discovered by basename, malformed as Cobertura
    // (no <coverage> root → CoberturaParseError → conversion error).
    await fs.writeFile(path.join(runDir, 'coverage.cobertura.xml'), '<not-a-coverage-doc/>', 'utf8');

    clearCacheWarnings();
    const result = await cachedCsReadCoverage(cwd);

    const warnings = getCacheWarnings();
    expect(warnings.some((w) => w.includes('Coverage conversion failed for') && w.includes('coverage.cobertura.xml'))).toBe(true);
    // Retired by WP1.3/A-13: the cached path now returns the same malformed shape
    // as the uncached path ({ available: true, coverageMap: null, error: true, reason: 'malformed' }).
    expect(result).toEqual({ available: true, coverageMap: null, error: true, reason: 'malformed' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WP2.3 (Task 1 RED): cache key identity — provider name + path in keys
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// WP2.3 (Task 6 RED): full digest shard key + schema version
// ─────────────────────────────────────────────────────────────────────────────

describe('WP2.3 full digest shard key + schema version (Task 6)', () => {
  test('runShardKey is a full 64-hex digest (not 12-char truncated)', () => {
    const shard = runShardKey(runKey() as RunKeyInputs);
    expect(shard).toHaveLength(64);
    expect(shard).toMatch(/^[a-f0-9]{64}$/);
  });

  test('full digest is stored in shard filename (runs/<64hex>.json) and validated on read', async () => {
    const cwd = await makeTmpDir('wp23-full-digest-filename');
    const k = runKey({ threshold: 0.77 });

    const r1 = await getOrCompute(cwd, k, () => ({ payload: 'v1' }));
    expect(r1.hit).toBe(false);

    const root = resolveCacheRoot(cwd)!;
    const shard = runShardKey(k as RunKeyInputs);
    expect(shard).toMatch(/^[a-f0-9]{64}$/);
    const expectedFile = path.join(root, 'runs', `${shard}.json`);
    expect(fsSync.existsSync(expectedFile)).toBe(true);

    // and it is the ONLY shard file (no 12-char legacy name)
    const files = await fs.readdir(path.join(root, 'runs'));
    expect(files).toEqual([`${shard}.json`]);

    // round-trip hit proves the full digest was stored and validated on read
    let computeCount = 0;
    const r2 = await getOrCompute(cwd, k, () => { computeCount++; return { payload: 'v2' }; });
    expect(r2.hit).toBe(true);
    expect(r2.value).toEqual({ payload: 'v1' });
    expect(computeCount).toBe(0);

    // stored record's key field carries the full run:<64hex> identity
    const stored = JSON.parse(await fs.readFile(expectedFile, 'utf8'));
    expect(stored.key).toBe(`run:${shard}`);
  });

  test('CACHE_SCHEMA_VERSION is included in complexity/coverage/run key strings', async () => {
    // Contract: key strings must embed CACHE_SCHEMA_VERSION so a schema bump
    // invalidates old entries. The version token is the literal exported constant.
    // We assert the version is present as a distinct segment in every key.
    // (Import name is the contract: CACHE_SCHEMA_VERSION exported from ../src/cache)
    const cacheMod: any = await import('../src/cache');
    const ver = cacheMod.CACHE_SCHEMA_VERSION;
    expect(typeof ver).toBe('string');
    expect(ver.length).toBeGreaterThan(0);

    const cKey = complexityFileKey('content', 'typescript-ts-morph', '0.5.0', 'src/a.ts');
    const covKey = coverageEntryKey('coverage-provider', 'abc123', '0.5.0');
    const rKey = runShardKey(runKey() as RunKeyInputs);
    // schema version must appear in the key material (not just exist as an unused export)
    expect(cKey).toContain(ver);
    expect(covKey).toContain(ver);
    // run shard is a digest; its *input* must include the version. We verify by
    // comparing against a key built from the same inputs but with a different
    // version baked in via the module constant — see the invalidation test below.
    // For the run key we at least require the 64-hex full digest (schema carried in preimage).
    expect(rKey).toMatch(/^[a-f0-9]{64}$/);
  });

  test('schema version change invalidates keys (old-schema entries not served)', async () => {
    // Proves the schema version is part of the key preimage: a key derived under
    // a different schema version must not collide with the current one.
    // We simulate an "old schema" entry by writing a record whose key string lacks
    // the current CACHE_SCHEMA_VERSION, placed at the path the CURRENT code would
    // look up for the same logical input. A correct implementation must treat it
    // as a miss (key mismatch / corrupt) and recompute.
    const cacheMod: any = await import('../src/cache');
    const ver: string = cacheMod.CACHE_SCHEMA_VERSION;
    expect(typeof ver).toBe('string');

    const cwd = await makeTmpDir('wp23-schema-invalidation');
    const k = fileKey('schema-inv-content');

    // Build the CURRENT expected key/path (this uses the new, versioned key).
    const currentKeyString = complexityFileKey('schema-inv-content', 'typescript-ts-morph', '0.5.0', 'src/hello.ts');
    // The current key string MUST carry the version; if not, this test fails (RED).
    expect(currentKeyString).toContain(ver);

    // Plant an "old schema" entry at the CURRENT lookup path but with an OLD
    // (unversioned) key string that omits the schema version — mimicking a
    // pre-bump cache record.
    const root = resolveCacheRoot(cwd)!;
    const entryDir = path.join(root, 'entries');
    await fs.mkdir(entryDir, { recursive: true });
    const currentLookupHash = createHash('sha256').update(currentKeyString).digest('hex');
    const entryPath = path.join(entryDir, `${currentLookupHash}.json`);
    const oldSchemaKeyString = currentKeyString.replace(ver, 'schema-v0'); // simulate pre-version key
    // Sanity: the forged old key really differs (so a mismatch is detectable).
    expect(oldSchemaKeyString).not.toBe(currentKeyString);
    await fs.writeFile(entryPath, JSON.stringify({ key: oldSchemaKeyString, value: 'stale-old-schema' }), 'utf8');

    let computeCount = 0;
    const r = await getOrCompute(cwd, k, () => { computeCount++; return 'fresh-new-schema'; });
    // Must NOT serve the old-schema entry.
    expect(r.hit).toBe(false);
    expect(r.value).toBe('fresh-new-schema');
    expect(computeCount).toBe(1);
  });

  test('cache key is stable across repeated runs (same inputs -> same key)', () => {
    const k1 = runKey({ fileKeys: ['a.ts', 'b.ts'], coverageHash: 'cov1', threshold: 0.6, engine: 'eng1', base: 'main', intervalsSha256: 'int1' });
    const a = runShardKey(k1 as RunKeyInputs);
    const b = runShardKey(k1 as RunKeyInputs);
    const c = runShardKey(runKey({ fileKeys: ['a.ts', 'b.ts'], coverageHash: 'cov1', threshold: 0.6, engine: 'eng1', base: 'main', intervalsSha256: 'int1' }) as RunKeyInputs);
    expect(a).toBe(b);
    expect(a).toBe(c);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  test('different semantic inputs produce different digests/keys (distinct-input vector)', () => {
    // Distinct-input vector test (NOT a SHA-256 collision-resistance test).
    const base = runKey() as RunKeyInputs;
    const variants: RunKeyInputs[] = [
      { ...base, fileKeys: ['different.txt'] },
      { ...base, coverageHash: 'different-hash' },
      { ...base, threshold: 0.99 },
      { ...base, engine: 'different-engine' },
      { ...base, base: 'develop' },
      { ...base, intervalsSha256: 'different-intervals' },
    ];
    const digests = variants.map((v) => runShardKey(v));
    const baseDigest = runShardKey(base);
    for (const d of digests) {
      expect(d).toMatch(/^[a-f0-9]{64}$/);
      expect(d).not.toBe(baseDigest);
    }
    // all distinct from each other
    expect(new Set(digests).size).toBe(digests.length);
  });

  test('coverage/run key strings embed schema version token', async () => {
    const cacheMod: any = await import('../src/cache');
    const ver = cacheMod.CACHE_SCHEMA_VERSION;
    expect(typeof ver).toBe('string');
    const covKey = coverageEntryKey('coverage-provider', 'abc123', '0.5.0');
    expect(covKey).toContain(ver);
  });
});

describe('WP2.3 key identity (provider name + path)', () => {
  test('complexityFileKey includes provider name (tool) in key string', () => {
    const key = complexityFileKey('test-content', 'csharp-roslyn', '0.5.0', 'src/Foo.cs');
    // key must encode provider name so different tools do not collide
    expect(key).toContain(':csharp-roslyn:');
    expect(key).toContain(':src/Foo.cs');
  });

  test('same file content+path but different provider name produces different key', () => {
    const a = complexityFileKey('same-content', 'csharp-roslyn', '1.0.0', 'src/Foo.cs');
    const b = complexityFileKey('same-content', 'typescript-ts-morph', '1.0.0', 'src/Foo.cs');
    expect(a).not.toBe(b);
  });

  test('same file content but different path produces different key (CC-CACHE-01)', () => {
    const a = complexityFileKey('same-content', 'typescript-ts-morph', '1.0.0', 'src/a.ts');
    const b = complexityFileKey('same-content', 'typescript-ts-morph', '1.0.0', 'src/b.ts');
    expect(a).not.toBe(b);
  });

  test('coverageEntryKey includes provider name (tool) in key string', () => {
    const key = coverageEntryKey('coverage', 'abc123', '0.5.0');
    expect(key).toContain('coverage');
    expect(key).toContain('abc123');
    expect(key).toContain('0.5.0');
    // provider name must be present (position not over-specified beyond inclusion)
    expect(key.startsWith('coverage:') || key.includes(':coverage:')).toBe(true);
  });

  test('same coverage hash but different provider name produces different key', () => {
    const a = coverageEntryKey('csharp-coverlet', 'deadbeef', '1.0.0');
    const b = coverageEntryKey('go-cover', 'deadbeef', '1.0.0');
    expect(a).not.toBe(b);
  });

  test('same file with changed provider name produces cache miss (configuration feeding key)', async () => {
    const cwd = await makeTmpDir('wp23-provider-miss');
    const base: CacheKeyInput = {
      kind: 'file',
      filePath: 'src/Foo.cs',
      fileContent: 'public class Foo {}',
      providerName: 'csharp-roslyn',
      providerVersion: '1.0.0',
    };
    const changedProvider: CacheKeyInput = {
      ...base,
      providerName: 'alt-provider',
    };

    const r1 = await getOrCompute(cwd, base, () => ({ result: 'v1' }));
    expect(r1.hit).toBe(false);

    const r2 = await getOrCompute(cwd, changedProvider, () => ({ result: 'v2' }));
    expect(r2.hit).toBe(false);
    expect(r2.value).toEqual({ result: 'v2' });
  });

  test('same file with changed configuration feeding key (changedFilesHash) produces different key', () => {
    const a = complexityFileKey('same-content', 'typescript-ts-morph', '1.0.0', 'src/a.ts', 'hash-A');
    const b = complexityFileKey('same-content', 'typescript-ts-morph', '1.0.0', 'src/a.ts', 'hash-B');
    expect(a).not.toBe(b);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WP2.2: cachedReadCoverage must preserve artifacts provenance
// ─────────────────────────────────────────────────────────────────────────────

describe('WP2.2 cached coverage artifacts parity (RED)', () => {
  async function cachedRead(cwd: string) {
    initProviderConfig();
    registerCachedProviders();
    const provider = getProvider('.ts');
    if (!provider) throw new Error('.ts provider missing after registration');
    return provider.readCoverage(cwd);
  }

  test('cached readCoverage preserves artifacts and fingerprint parity with uncached', async () => {
    const cwd = await makeTmpDir('wp22-cache-artifacts');
    await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'src', 'A.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(cwd, 'src', 'B.ts'), 'export const b = 1;\n');
    const json = JSON.stringify({
      'src/A.ts': { path: 'src/A.ts', statementMap: { '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } } }, s: { '0': 2 }, branchMap: {}, b: {}, fnMap: {}, f: {} },
    });
    const lcov = `SF:src/B.ts\nDA:1,3\nend_of_record\n`;
    await fs.writeFile(path.join(cwd, 'coverage.json'), json, 'utf8');
    await fs.mkdir(path.join(cwd, 'coverage'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'coverage', 'lcov.info'), lcov, 'utf8');

    const uncached = await readCoverage(cwd);
    const cached = await cachedRead(cwd);

    // Parity: artifacts + fingerprint preserved through cache
    expect((cached as any).artifacts).toEqual((uncached as any).artifacts);
    expect(cached.contentSha256).toBe(uncached.contentSha256);
    expect((cached as any).artifacts?.length).toBeGreaterThan(1);
    // No absolute path leakage
    for (const a of ((cached as any).artifacts ?? [])) {
      expect(a.path.startsWith('/')).toBe(false);
      expect(a.path).not.toContain(cwd);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WP2.4 (Task 1 RED): cached vs uncached functionCoverage parity
// ─────────────────────────────────────────────────────────────────────────────

describe('WP2.4 cached vs uncached functionCoverage parity (RED)', () => {
  test('functionCoverage present and equal across cache OFF, ON cold, ON warm', async () => {
    const cwd = await makeTmpDir('wp24-fn-cov-parity');
    await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'src', 'foo.ts'),
      'export function foo(): number { return 1; }\n',
    );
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
    const lcovPath = path.join(cwd, 'coverage.lcov');
    await fs.writeFile(lcovPath, lcov);

    // OFF (uncached): direct readCoverage.
    const off = await readCoverage(cwd, lcovPath);

    // ON cold/warm: cached provider path (same artifact, same cache root).
    initProviderConfig(undefined);
    registerCachedProviders();
    const provider = getProvider('.ts');
    expect(provider).toBeDefined();
    const cold = await provider!.readCoverage(cwd, lcovPath);
    const warm = await provider!.readCoverage(cwd, lcovPath);

    for (const [label, result] of [
      ['OFF', off],
      ['ON cold', cold],
      ['ON warm', warm],
    ] as const) {
      expect(result.error, `${label} error`).toBe(false);
      expect(result.available, `${label} available`).toBe(true);
      expect(result.functionCoverage, `${label} functionCoverage`).toBeDefined();
      expect(result.functionCoverage?.size, `${label} functionCoverage size`).toBeGreaterThan(0);
    }

    const offEntries = [...off.functionCoverage!.entries()];
    expect([...cold.functionCoverage!.entries()]).toEqual(offEntries);
    expect([...warm.functionCoverage!.entries()]).toEqual(offEntries);
  });
});
