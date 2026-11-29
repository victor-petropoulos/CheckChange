import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as childProcess from 'node:child_process';
import { buildEvidenceOutput, initProviderConfig, registerProvider } from '../src/evidence.js';
import { formatJUnit } from '../src/formatters/junit.js';

/**
 * P4: evaluatedRatio additive JSON field + junit testsuite skipped= count.
 * Fixture strategy: REAL git repo in tmpDir with a REAL source file whose
 * declarations sit at pinned line ranges, plus a REAL LCOV artifact written
 * to disk. The tool's own readCoverage/parseCoverageReport produces the
 * coverageMap — no hand-crafted Maps (the attribution seam keys absolute
 * file paths with per-file Istanbul values: src/attribution.ts
 * matchingComplexityForFile exact abs-vs-abs).
 */

// Fixture repos live inside this repo's scratch dir: loadProviderConfig's repo-root
// guard (src/providers/config.ts:252-266) only trusts a checkchange.providers.json
// under the cwd's realpath, and os.tmpdir() on macOS resolves /var -> /private/var
// against git's realpath, tripping 'external config requires allowExternalConfig'.
const SCRATCH_ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.opencode', 'scratch', 'p4-fixtures');
function tmpDir(prefix: string): string {
  fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(SCRATCH_ROOT, prefix));
}

// Real source: fn0 lines 1-5, fn1 lines 10-15, fn2 lines 20-24 (pinned ranges).
const REAL_SOURCE = [
  'export function fn0() {', // 1
  '  const a = 1;',          // 2
  '  const b = a + 1;',      // 3
  '  return b;',             // 4
  '}',                       // 5
  '',                        // 6
  '',                        // 7
  '',                        // 8
  '',                        // 9
  'export function fn1() {', // 10
  '  const a = 2;',          // 11
  '  const b = a + 1;',      // 12
  '  const c = b + 1;',      // 13
  '  return c;',             // 14
  '}',                       // 15
  '',                        // 16
  '',                        // 17
  '',                        // 18
  '',                        // 19
  'export function fn2() {', // 20
  '  const a = 3;',          // 21
  '  const b = a + 1;',      // 22
  '  return b;',             // 23
  '}',                       // 24
].join('\n');

describe('P4-evaluated-ratio: evaluatedRatio additive field + junit counts', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    cfgDir = tmpDir('p4-evaluated-ratio-');
    originalCwd = process.cwd();
    // Real git repo so buildEvidenceOutput can resolve 'HEAD~1' and readCoverage
    // probes real artifacts under cwd.
    childProcess.execSync('git init', { cwd: cfgDir, stdio: 'ignore' });
    childProcess.execSync('git config user.email "test@test.com"', { cwd: cfgDir, stdio: 'ignore' });
    childProcess.execSync('git config user.name "Test"', { cwd: cfgDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(cfgDir, 'README.md'), '# Test');
    childProcess.execSync('git add . && git commit -m "init" >/dev/null', { cwd: cfgDir, stdio: 'ignore' });
    fs.mkdirSync(path.join(cfgDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'src', 'index.ts'), REAL_SOURCE, 'utf8');
    childProcess.execSync('git add . && git commit -m "add file" >/dev/null', { cwd: cfgDir, stdio: 'ignore' });
    fs.mkdirSync(path.join(cfgDir, 'coverage'), { recursive: true });
    // Repo-root provider config (builtin-equivalent TS provider) so initProviderConfig()
    // resolves source 'repo-root' with cwd == cfgDir (src/providers/config.ts REPO_ROOT_NAMES).
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      // coverageFiles must be explicit: the derived config default is [] for external
      // providers (src/providers/config.ts:303); only builtin entries carry defaults
      // (:123,:129). Without this, readCoverage never probes coverage/lcov.info.
      providers: [{
        language: 'typescript',
        extensions: ['.ts', '.tsx'],
        coverageFiles: ['coverage/coverage-final.json', 'coverage/lcov.info'],
      }],
    }), 'utf8');
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Write a real LCOV artifact with the given line->hit entries (SF: absolute path —
  // attribution prefers exact abs-vs-abs matching when cwd is set).
  function writeLcov(lines: [number, number][]): void {
    const abs = path.join(cfgDir, 'src', 'index.ts');
    const da = lines.map(([l, h]) => `DA:${l},${h}`).join('\n');
    fs.writeFileSync(path.join(cfgDir, 'coverage', 'lcov.info'), `TN:\nSF:${abs}\n${da}\nend_of_record\n`, 'utf8');
  }

  // Covered lines: fn0 (1-5) and fn1 (10-15) statements hit; fn2 (20-24) zero hits.
  const FN0_FN1_HIT: [number, number][] = [[1, 1], [2, 1], [3, 1], [4, 1], [10, 1], [11, 1], [12, 1], [13, 1], [14, 1]];
  const FN2_ZERO: [number, number][] = [[20, 0], [21, 0], [22, 0], [23, 0], [24, 0]];

  function allIntervals(): Map<string, { start: number; end: number }[]> {
    return new Map([['src/index.ts', [{ start: 1, end: 24 }]]]);
  }

  test('1a. coverage absent + changed functions → gate NOT_EVALUATED, evaluatedRatio 0 (denominator visible, §5 vacuous-PASS ban)', async () => {
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    expect(out.gate).toBe('NOT_EVALUATED');
    expect(out.gateReason).toBe('coverage-absent');
    expect(out.completeness).toBe('INCOMPLETE');
    expect(out.evaluatedRatio).toBe(0);
    expect(out.coverageHint).toBeDefined();
  });

  // Honest semantics: LCOV zero-hit lines ARE coverage (0%), so crap is computed and
  // fn2 is PASS, not NOT_EVALUATED (rules.ts:30-33: crap===null is the sole NOT_EVALUATED
  // predicate). The mixed PASS + NOT_EVALUATED ratio case needs a coverage GAP (missing
  // line entries for fn2) — see 1b-bis below.
  test('1b. real LCOV artifact: fn0/fn1 hit, fn2 zero-hit → gate PASS, completeness COMPLETE, ratio 1', async () => {
    writeLcov([...FN0_FN1_HIT, ...FN2_ZERO]);
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    expect(out.capabilities.coverageArtifact).toBe('available');
    expect(out.gate).toBe('PASS');
    expect(out.completeness).toBe('COMPLETE');
    expect(out.evaluatedRatio).toBe(1);
    expect(out.ruleResults).toHaveLength(3);
    expect(out.ruleResults.map((r) => r.result)).toEqual(['PASS', 'PASS', 'PASS']);
  });

  test('1b-bis. real LCOV GAP: fn0/fn1 hit lines, fn2 has NO line entries → mixed 2 PASS + 1 NOT_EVALUATED, gate PASS, completeness INCOMPLETE, ratio 2/3', async () => {
    writeLcov(FN0_FN1_HIT); // fn2's lines 20-24 absent from the artifact → null coverage
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    expect(out.capabilities.coverageArtifact).toBe('available');
    expect(out.gate).toBe('PASS');
    expect(out.completeness).toBe('INCOMPLETE');
    expect(out.evaluatedRatio).toBeCloseTo(2 / 3, 4);
    expect(out.ruleResults).toHaveLength(3);
    expect(out.ruleResults.map((r) => r.result)).toEqual(['PASS', 'PASS', 'NOT_EVALUATED']);
  });

  test('1c. all lines hit → ratio 1, completeness COMPLETE', async () => {
    writeLcov([...FN0_FN1_HIT, [20, 1], [21, 1], [22, 1], [23, 1]]);
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    expect(out.gate).toBe('PASS');
    expect(out.completeness).toBe('COMPLETE');
    expect(out.evaluatedRatio).toBe(1);
  });

  test('2a. evaluatedRatio present when ruleResults non-empty, absent when zero changed functions', async () => {
    writeLcov([...FN0_FN1_HIT, ...FN2_ZERO]);
    initProviderConfig();
    const withFns = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    expect(withFns.evaluatedRatio).toBeDefined();
    const empty = await buildEvidenceOutput('HEAD~1', new Map(), cfgDir, 30);
    expect(empty.changedFunctions).toHaveLength(0);
    expect(empty.evaluatedRatio).toBeUndefined();
  });

  test('3a. zero-hit coverage on fn2-only interval: ratio defined when ruleResults non-empty and equals evaluated/total', async () => {
    writeLcov(FN2_ZERO);
    initProviderConfig();
    const intervals = new Map([['src/index.ts', [{ start: 20, end: 24 }]]]);
    const out = await buildEvidenceOutput('HEAD~1', intervals, cfgDir, 30);
    if (out.ruleResults.length > 0) {
      const evaluated = out.ruleResults.filter((r) => r.result === 'PASS' || r.result === 'WARN').length;
      expect(out.evaluatedRatio).toBeCloseTo(evaluated / out.ruleResults.length, 6);
    } else {
      expect(out.evaluatedRatio).toBeUndefined();
    }
  });

  test('4a. additive schema: schemaVersion 0.5, prior fields intact, evaluatedRatio present per rules', async () => {
    writeLcov([...FN0_FN1_HIT, ...FN2_ZERO]);
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    const parsed = JSON.parse(JSON.stringify(out));
    expect(parsed.schemaVersion).toBe('0.5');
    for (const field of ['analysis', 'analysisStatus', 'capabilities', 'changedFunctions', 'ruleResults', 'gate', 'completeness', 'policy']) {
      expect(parsed).toHaveProperty(field);
    }
    expect(typeof parsed.evaluatedRatio).toBe('number');
  });

  test('5a. exemption (expectedNotEvaluated) stays in ratio denominator (Q1: counts visible)', async () => {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      expectedNotEvaluated: ['src/index.ts'],
      providers: [{ language: 'typescript', extensions: ['.ts', '.tsx'] }],
    }), 'utf8');
    initProviderConfig();
    const out = await buildEvidenceOutput('HEAD~1', allIntervals(), cfgDir, 30);
    // coverage absent → all NOT_EVALUATED; exempted AND counted in denominator → ratio 0.
    expect(out.gate).toBe('NOT_EVALUATED');
    expect(out.evaluatedRatio).toBe(0);
    expect(out.changedFunctions.every((f) => f.expectedNotEvaluated === true)).toBe(true);
  });

  test('6a. junit testsuite skipped= counts NOT_EVALUATED (1 and 0); per-function skip entries unchanged', () => {
    const base: any = {
      schemaVersion: '0.5', analysis: { base: 'HEAD', target: 'current' },
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'INCOMPLETE',
      capabilities: { git: 'available', complexity: 'available', coverageArtifact: 'available' },
      policy: { crapThreshold: 30 },
      changedFunctions: [
        { file: 'src/a.ts', method: 'x', lineStart: 1, lineEnd: 2, cc: 1, crap: 1.0, coverage: 90, coverageKind: 'stmt' },
        { file: 'src/a.ts', method: 'y', lineStart: 3, lineEnd: 4, cc: 1, crap: null, coverage: null, coverageKind: 'N/A' },
      ],
      ruleResults: [
        { ruleId: 'changed-function-high-crap', result: 'PASS', file: 'src/a.ts', method: 'x', crap: 1.0, threshold: 30, cc: 1, coverage: 90 },
        { ruleId: 'changed-function-high-crap', result: 'NOT_EVALUATED', file: 'src/a.ts', method: 'y', crap: null, threshold: 30, cc: 1, coverage: null },
      ],
    };
    const xml1 = formatJUnit(base, { cwd: cfgDir });
    expect(xml1).toContain('<testsuite name="checkchange" tests="2" failures="0" skipped="1">');
    expect(xml1).toContain('<skipped message='); // per-function entry unchanged
    const base2 = JSON.parse(JSON.stringify(base));
    base2.ruleResults[1].result = 'PASS';
    base2.ruleResults[1].crap = 1.0;
    const xml2 = formatJUnit(base2, { cwd: cfgDir });
    expect(xml2).toContain('skipped="0"');
  });
});
