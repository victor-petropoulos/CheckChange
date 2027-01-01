/// <reference types="node" />

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { createHash } from 'node:crypto';

import { readCoverage, mergeCoverageResults } from '../src/coverage.js';
import { initProviderConfig } from '../src/evidence.js';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function istanbulJson(file: string, lines: Array<[number, number]>): string {
  const statementMap: Record<string, unknown> = {};
  const s: Record<string, number> = {};
  lines.forEach(([line, hits], i) => {
    statementMap[String(i)] = { start: { line, column: 0 }, end: { line, column: 0 } };
    s[String(i)] = hits;
  });
  return JSON.stringify({
    [file]: { path: file, statementMap, s, branchMap: {}, b: {}, fnMap: {}, f: {} },
  });
}

describe('WP2.2 coverage provenance/fingerprint/cache/evidence state matrix (RED)', () => {
  let tmpDir: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tmpDir = fsSyncMkdtemp();
    process.chdir(tmpDir);
    initProviderConfig();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function fsSyncMkdtemp(): string {
    return require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'wp22-matrix-'));
  }

  test('multi-artifact readCoverage returns sorted artifacts and deterministic multi-artifact fingerprint', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(tmpDir, 'src', 'B.ts'), 'export const b = 1;\n');

    // Two artifacts discovered by config-driven candidates (coverage.json, coverage/lcov.info).
    const json = istanbulJson('src/A.ts', [[1, 2]]);
    const lcov = `SF:src/B.ts\nDA:1,3\nend_of_record\n`;
    await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');
    await fs.mkdir(path.join(tmpDir, 'coverage'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'coverage', 'lcov.info'), lcov, 'utf8');

    const result = await readCoverage(tmpDir);
    expect(result.error).toBe(false);
    expect(result.available).toBe(true);

    // Provenance: every contributing artifact represented, repo-relative forward-slash paths.
    const artifacts = (result as any).artifacts as Array<{ path: string; sha256: string }>;
    expect(Array.isArray(artifacts)).toBe(true);
    expect(artifacts).toHaveLength(2);
    // Sorted by path then sha256
    const sorted = [...artifacts].sort((a, b) => a.path.localeCompare(b.path) || a.sha256.localeCompare(b.sha256));
    expect(artifacts).toEqual(sorted);
    // No absolute paths / no tmpDir leakage
    for (const a of artifacts) {
      expect(a.path).not.toContain(tmpDir);
      expect(a.path).not.toMatch(/^[A-Za-z]:\\/);
      expect(a.path.startsWith('/')).toBe(false);
      expect(a.path).toBe(a.path.replace(/\\/g, '/'));
    }
    expect(artifacts.map(a => a.path)).toEqual(['coverage.json', 'coverage/lcov.info']);
    expect(artifacts.find(a => a.path === 'coverage.json')!.sha256).toBe(sha256(json));
    expect(artifacts.find(a => a.path === 'coverage/lcov.info')!.sha256).toBe(sha256(lcov));

    // Multi-artifact fingerprint is deterministic and NOT either raw hash.
    const expectedFingerprint = sha256(JSON.stringify(sorted));
    expect(result.contentSha256).toBe(expectedFingerprint);
    expect(result.contentSha256).not.toBe(sha256(json));
    expect(result.contentSha256).not.toBe(sha256(lcov));
  });

  test('single-artifact contentSha256 remains the raw-bytes hash (unchanged)', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
    const json = istanbulJson('src/A.ts', [[1, 1]]);
    await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');

    const result = await readCoverage(tmpDir);
    expect(result.error).toBe(false);
    // Single-artifact hash must remain raw bytes hash (plan invariant).
    expect(result.contentSha256).toBe(sha256(json));
    const artifacts = (result as any).artifacts as Array<{ path: string; sha256: string }>;
    expect(artifacts).toEqual([{ path: 'coverage.json', sha256: sha256(json) }]);
  });

  test('reverse discovery order produces identical evidence/fingerprint (deterministic)', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(tmpDir, 'src', 'B.ts'), 'export const b = 1;\n');
    const json = istanbulJson('src/A.ts', [[1, 2]]);
    const lcov = `SF:src/B.ts\nDA:1,3\nend_of_record\n`;

    // Order A: write json then lcov
    await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');
    await fs.mkdir(path.join(tmpDir, 'coverage'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'coverage', 'lcov.info'), lcov, 'utf8');
    const r1 = await readCoverage(tmpDir);

    // Order B: fresh dir, write lcov then json (different filesystem order)
    const tmpDir2 = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'wp22-matrix-b-'));
    try {
      process.chdir(tmpDir2);
      await fs.mkdir(path.join(tmpDir2, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir2, 'src', 'A.ts'), 'export const a = 1;\n');
      await fs.writeFile(path.join(tmpDir2, 'src', 'B.ts'), 'export const b = 1;\n');
      await fs.mkdir(path.join(tmpDir2, 'coverage'), { recursive: true });
      await fs.writeFile(path.join(tmpDir2, 'coverage', 'lcov.info'), lcov, 'utf8');
      await fs.writeFile(path.join(tmpDir2, 'coverage.json'), json, 'utf8');
      initProviderConfig();
      const r2 = await readCoverage(tmpDir2);

      // Provenance and fingerprint must be identical regardless of discovery order.
      const a1 = (r1 as any).artifacts as Array<{ path: string; sha256: string }>;
      const a2 = (r2 as any).artifacts as Array<{ path: string; sha256: string }>;
      expect(Array.isArray(a1)).toBe(true);
      expect(Array.isArray(a2)).toBe(true);
      expect(a2).toEqual(a1);
      expect(r2.contentSha256).toBe(r1.contentSha256);
      // Deterministic fingerprint over sorted artifact records
      const sorted = [...a1].sort((a, b) => a.path.localeCompare(b.path) || a.sha256.localeCompare(b.sha256));
      expect(a1).toEqual(sorted);
      expect(r1.contentSha256).toBe(sha256(JSON.stringify(sorted)));
      // No absolute path leakage
      for (const a of a2) {
        expect(a.path.startsWith('/')).toBe(false);
        expect(a.path).not.toContain(tmpDir2);
      }
      // merged map equivalent by relative key endings (same files covered)
      const ends = (m: typeof r1) => [...(m.coverageMap?.keys() ?? [])].map(k => k.replace(/\\/g,'/').split('/').slice(-2).join('/')).sort();
      expect(ends(r2)).toEqual(ends(r1));
    } finally {
      process.chdir(tmpDir);
      rmSync(tmpDir2, { recursive: true, force: true });
    }
  });

  test('duplicate artifact supplied twice: hits sum and artifacts represent both inputs', async () => {
    const json = istanbulJson('src/A.ts', [[1, 2]]);
    const a = {
      available: true, error: false, coverageMap: new Map(), contentSha256: sha256(json),
      artifacts: [{ path: 'coverage.json', sha256: sha256(json) }],
    } as any;
    // Build a real-ish map via readCoverage-like shape: use mergeCoverageResults contract directly.
    const realA = await (async () => {
      await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
      await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');
      return readCoverage(tmpDir);
    })();

    const merged = mergeCoverageResults([realA, realA]);
    expect(merged.error).toBe(false);
    const fileKey = [...(merged.coverageMap?.keys() ?? [])][0];
    expect(fileKey).toBeTruthy();
    const statements = merged.coverageMap!.get(fileKey!)!.statements;
    expect(statements[0].hits).toBe(4); // 2 + 2 (duplicate sums per upstream)
    // Both contributing artifact records represented
    expect((merged as any).artifacts).toHaveLength(2);
    expect((merged as any).artifacts[0]).toEqual({ path: 'coverage.json', sha256: sha256(json) });
    expect((merged as any).artifacts[1]).toEqual({ path: 'coverage.json', sha256: sha256(json) });
    // Fingerprint deterministic over the full normalized input set (includes duplicate)
    const expectedFp = sha256(JSON.stringify((merged as any).artifacts));
    expect(merged.contentSha256).toBe(expectedFp);
  });

  test('mergeCoverageResults is deterministic regardless of input order and does not mutate inputs', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(tmpDir, 'src', 'B.ts'), 'export const b = 1;\n');
    const json = istanbulJson('src/A.ts', [[1, 2]]);
    const lcov = `SF:src/B.ts\nDA:1,3\nend_of_record\n`;
    await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');
    await fs.mkdir(path.join(tmpDir, 'coverage'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'coverage', 'lcov.info'), lcov, 'utf8');
    const both = await readCoverage(tmpDir);
    // Synthesize two single-artifact results via mergeCoverageResults identity + direct shape
    const rJson = { ...both, coverageMap: new Map([...(both.coverageMap?.entries() ?? [])].filter(([k]) => k.toLowerCase().endsWith('a.ts'))), artifacts: [{ path: 'coverage.json', sha256: sha256(json) }], contentSha256: sha256(json) } as any;
    const rLcov = { ...both, coverageMap: new Map([...(both.coverageMap?.entries() ?? [])].filter(([k]) => k.toLowerCase().endsWith('b.ts'))), artifacts: [{ path: 'coverage/lcov.info', sha256: sha256(lcov) }], contentSha256: sha256(lcov) } as any;
    const snapJson = JSON.stringify(rJson.artifacts);
    const snapLcov = JSON.stringify(rLcov.artifacts);

    const m1 = mergeCoverageResults([rJson, rLcov]);
    const m2 = mergeCoverageResults([rLcov, rJson]);

    expect((m1 as any).artifacts).toEqual((m2 as any).artifacts);
    expect(m1.contentSha256).toBe(m2.contentSha256);
    // No mutation
    expect(JSON.stringify(rJson.artifacts)).toBe(snapJson);
    expect(JSON.stringify(rLcov.artifacts)).toBe(snapLcov);
  });

  test('malformed artifact among valid artifacts: valid map survives, malformed excluded from artifacts/fingerprint', async () => {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src', 'A.ts'), 'export const a = 1;\n');
    const json = istanbulJson('src/A.ts', [[1, 5]]);
    await fs.writeFile(path.join(tmpDir, 'coverage.json'), json, 'utf8');
    // Malformed but readable candidate (coverage.xml will be picked up by candidates)
    await fs.writeFile(path.join(tmpDir, 'coverage.xml'), '<not-coverage', 'utf8');

    const result = await readCoverage(tmpDir);
    expect(result.error).toBe(false);
    expect(result.available).toBe(true);
    expect(result.coverageMap).not.toBeNull();
    const artifacts = (result as any).artifacts as Array<{ path: string; sha256: string }>;
    // Only the valid artifact contributes
    expect(artifacts).toEqual([{ path: 'coverage.json', sha256: sha256(json) }]);
    expect(result.contentSha256).toBe(sha256(json)); // single-artifact raw hash
  });
});
