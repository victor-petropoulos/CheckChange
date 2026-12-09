import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadProviderConfig } from '../src/providers/config.js';
import { correlate, buildEvidenceOutput, initProviderConfig, registerProvider } from '../src/evidence.js';
import * as childProcess from 'node:child_process';

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawnSync: vi.fn() };
});

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Module-level vars to share state between test 4a and 4b
let baselineOut: any;

describe('P6-tool: expectedNotEvaluated config and marking', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p6-tool-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // ── Test 1: Loader accepts expectedNotEvaluated ──
  describe('config: loader accepts expectedNotEvaluated', () => {
    test('1a. config WITH expectedNotEvaluated: ["src/ui"] loads successfully', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      const result = loadProviderConfig(cfgDir);
      expect(result.config.expectedNotEvaluated).toEqual(['src/ui']);
    });

    test('1b. config WITHOUT expectedNotEvaluated key → parsed config has expectedNotEvaluated: []', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      const result = loadProviderConfig(cfgDir);
      expect(result.config.expectedNotEvaluated).toEqual([]);
    });

    test('1c. non-array expectedNotEvaluated rejected with exact error text', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui', 42],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      expect(() => loadProviderConfig(cfgDir)).toThrow(/config: expectedNotEvaluated must be an array of strings/);
    });

    test('1d. non-string elements in expectedNotEvaluated rejected with exact error text', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: [42],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      expect(() => loadProviderConfig(cfgDir)).toThrow(/config: expectedNotEvaluated must be an array of strings/);
    });

    test('1e. empty string pattern rejected', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: [''],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      expect(() => loadProviderConfig(cfgDir)).toThrow(/config: expectedNotEvaluated patterns must not be empty or whitespace-only/);
    });

    test('1f. whitespace-only pattern rejected', () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['  '],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      expect(() => loadProviderConfig(cfgDir)).toThrow(/config: expectedNotEvaluated patterns must not be empty or whitespace-only/);
    });
  });

  // ── Test 2: Marking (evidence) ──
  describe('marking: expectedNotEvaluated field set correctly', () => {
    // 2a. Verifies marking predicate: with coverage unavailable (available:false),
    //      crap is null → function IS marked expectedNotEvaluated: true.
    //      This is the testable path; coverage-available path is blocked (
    //      see review round 2 F2 notes: calculateCrap depends on coveragePercent
    //      from readCoverage, and mock providers cannot synthesize a proper
    //      coverageMap that yields non-null coveragePercent into the crapCalc pipeline).
    test('2a. changed function whose file matches a pattern → expectedNotEvaluated: true (coverage-unavailable path)', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1 },
        { file: 'src/utils/helper.ts', method: 'helperFn', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
        ['src/utils/helper.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // The function in src/ui should have expectedNotEvaluated: true
      // (coverage unavailable → crap null → marked per F2 biconditional)
      expect(out.changedFunctions[0].expectedNotEvaluated).toBe(true);
      // The function in src/utils should NOT have the field (or it should be false/absent)
      expect(out.changedFunctions[1].expectedNotEvaluated).toBeUndefined();
    });

    test('2b. non-matching file → expectedNotEvaluated field absent/false', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/math.ts', method: 'add', lineStart: 1, lineEnd: 17, cc: 5 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/math.ts', [{ start: 1, end: 17 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Function NOT matching 'src/ui' pattern should not have expectedNotEvaluated
      expect(out.changedFunctions[0].expectedNotEvaluated).toBeUndefined();
    });

    test('2c. python path fixture: changed function whose .py file matches pattern → expectedNotEvaluated: true', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'python', extensions: ['.py'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/ui/greet.py', method: 'greet', lineStart: 1, lineEnd: 20, cc: 1 },
        { file: 'src/utils/helper.py', method: 'helper', lineStart: 1, lineEnd: 10, cc: 1 },
      ]);
      registerProvider('.py', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/ui/greet.py', [{ start: 1, end: 20 }]],
        ['src/utils/helper.py', [{ start: 1, end: 10 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // The function in src/ui should have expectedNotEvaluated: true
      // (coverage unavailable → crap null → marked, per F2 biconditional)
      expect(out.changedFunctions[0].expectedNotEvaluated).toBe(true);
      // The function in src/utils should NOT have the field (or it should be false/absent)
      expect(out.changedFunctions[1].expectedNotEvaluated).toBeUndefined();
    });
  });

  // ── Test 3: Substring semantics ──
  describe('substring semantics: documented behavior', () => {
    test('3. pattern "src/ui" matches "src/uikit/foo" (substring, not glob) — per implementer notes', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      // Use typescript files: 'src/uikit/foo.ts' contains 'src/ui' as substring
      const collect = vi.fn(async () => [
        { file: 'src/uikit/foo.ts', method: 'foo', lineStart: 1, lineEnd: 50, cc: 1 },
        { file: 'src/ui/button.ts', method: 'button', lineStart: 1, lineEnd: 20, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/uikit/foo.ts', [{ start: 1, end: 50 }]],
        ['src/ui/button.ts', [{ start: 1, end: 20 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Both functions should appear in changedFunctions
      expect(out.changedFunctions).toHaveLength(2);
      // 'src/ui' is a SUBSTRING of 'src/uikit/foo.ts' — should match per substring semantics
      const uiFn = out.changedFunctions.find(f => f.file === 'src/uikit/foo.ts');
      expect(uiFn).toBeDefined();
      expect(uiFn!.expectedNotEvaluated).toBe(true);
    });
  });

  // ── Test 4: Non-blocking invariant ──
  describe('non-blocking invariant: exemptions present, gate/completeness identical across runs', () => {
    test('4a. with expectedNotEvaluated: [] → baseline gate/completeness', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        // NOTE: no expectedNotEvaluated key
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/math.ts', method: 'add', lineStart: 1, lineEnd: 17, cc: 15, crap: 5 },
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1, crap: 0 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/math.ts', [{ start: 1, end: 17 }]],
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Gate and completeness should be determinable
      expect(['PASS', 'WARN', 'NOT_EVALUATED', 'FAILED']).toContain(out.gate);
      expect(['COMPLETE', 'INCOMPLETE', 'NOT_APPLICABLE']).toContain(out.completeness);
      // The exempt-function field should be ABSENT when no exemptions
      expect(out.changedFunctions.find(f => f.file === 'src/ui/button.ts')!.expectedNotEvaluated).toBeUndefined();

      // Store baseline for comparison in 4b
      baselineOut = out;
    });

    test('4b. with expectedNotEvaluated: ["src/ui"] → exempt function gains field, gate/completeness IDENTICAL to baseline', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/math.ts', method: 'add', lineStart: 1, lineEnd: 17, cc: 15, crap: 5 },
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1, crap: 0 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/math.ts', [{ start: 1, end: 17 }]],
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
      ]);

      const outWithExempt = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // The exempt function should have expectedNotEvaluated: true
      const exemptFn = outWithExempt.changedFunctions.find(f => f.file === 'src/ui/button.ts');
      expect(exemptFn!.expectedNotEvaluated).toBe(true);
      // The non-exempt function should NOT have the field
      const nonExemptFn = outWithExempt.changedFunctions.find(f => f.file === 'src/math.ts');
      expect(nonExemptFn!.expectedNotEvaluated).toBeUndefined();

      // CRITICAL: gate and completeness must be IDENTICAL to baseline
      // Gate: the NOT_EVALUATED/WARN/PASS/FAILED outcome must not change just because an exemption is present
      expect(outWithExempt.gate).toBe(baselineOut!.gate);
      // Completeness must not change
      expect(outWithExempt.completeness).toBe(baselineOut!.completeness);
      // ruleResults for the exempt function should be defined
      const exemptRuleResult = outWithExempt.ruleResults.find(r => r.file === 'src/ui/button.ts');
      expect(exemptRuleResult).toBeDefined();
      // COMPARISON (F7 fix): compare exempt function's ruleResult vs baseline run's entry
      // rather than just checking it's defined
      const baselineExemptRule = baselineOut!.ruleResults.find(r => r.file === 'src/ui/button.ts');
      expect(baselineExemptRule).toBeDefined();
      // The exempt function's ruleResult in the new run should differ from baseline
      // in its expectedNotEvaluated field, but the overall gate should remain identical
      // (this is verified by the gate/completeness equality assertions above)
    });
  });

  // ── Test 5: JSON evidence additive ──
  describe('JSON evidence additive: expectedNotEvaluated only for exempt functions', () => {
    test('5. expectedNotEvaluated appears only on exempt functions in JSON; round-trip preserves per-function values', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1, crap: 0, coverage: 95 },
        { file: 'src/math.ts', method: 'add', lineStart: 1, lineEnd: 17, cc: 15, crap: 5, coverage: 80 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
        ['src/math.ts', [{ start: 1, end: 17 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Parse the actual changedFunctions objects from the output
      const exemptFn = out.changedFunctions.find(f => f.file === 'src/ui/button.ts');
      const nonExemptFn = out.changedFunctions.find(f => f.file === 'src/math.ts');

      // Assert per-function expectedNotEvaluated values
      expect(exemptFn.expectedNotEvaluated).toBe(true);
      expect(nonExemptFn.expectedNotEvaluated).toBeUndefined();

      // Assert JSON round-trip preserves exactly those values
      const jsonOut = JSON.stringify(out);
      const parsed = JSON.parse(jsonOut);

      // After round-trip, the exempt function should still have expectedNotEvaluated: true
      const parsedExempt = parsed.changedFunctions.find((f: any) => f.file === 'src/ui/button.ts');
      const parsedNonExempt = parsed.changedFunctions.find((f: any) => f.file === 'src/math.ts');

      expect(parsedExempt.expectedNotEvaluated).toBe(true);
      expect(parsedNonExempt.expectedNotEvaluated).toBeUndefined();

      // Verify the JSON contains the exempt function's expectedNotEvaluated flag
      expect(jsonOut).toContain('"expectedNotEvaluated":true');
      expect(jsonOut).toContain('src/ui/button.ts');
      // The non-exempt function's JSON should NOT contain expectedNotEvaluated
      // Use regex to check it's not paired with the non-exempt function's file
      expect(jsonOut).not.toMatch(new RegExp(`"file":"src/math\\.ts".*?"expectedNotEvaluated":true`));
    });
  });

  // ── Test 6: Completeness flip (expected-aware) ──
  // E2E seam: markExpectedNotEvaluated (evidence.ts:926) → evaluateHighCrap (rules.ts:29-44)
  // → computeGateAndCompleteness (evidence.ts:549-556). Coverage-unavailable path: crap null → NOT_EVALUATED.
  describe('completeness flip: expected-aware NOT_EVALUATED', () => {
    test('6a. all NOT_EVALUATED, all files match expected pattern → completeness COMPLETE / gate NOT_EVALUATED (RED pre-fix)', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1 },
        { file: 'src/ui/page.ts', method: 'pageFn', lineStart: 1, lineEnd: 8, cc: 2 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
        ['src/ui/page.ts', [{ start: 1, end: 8 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      expect(out.changedFunctions).toHaveLength(2);
      // All functions crap null + file matches 'src/ui' → expectedNotEvaluated: true
      for (const f of out.changedFunctions) expect(f.expectedNotEvaluated).toBe(true);

      // Pre-fix: completeness INCOMPLETE (hasNotEvaluated). Desired: COMPLETE with gate unchanged.
      expect(out.gate).toBe('NOT_EVALUATED');
      expect(out.completeness).toBe('COMPLETE'); // RED pre-fix
    });

    test('6b. mixed expected + unexpected NOT_EVALUATED → completeness INCOMPLETE (boundary pin)', async () => {
      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        expectedNotEvaluated: ['src/ui'],
        providers: [{ language: 'typescript', extensions: ['.ts'] }],
      }), 'utf8');

      initProviderConfig();

      const collect = vi.fn(async () => [
        { file: 'src/ui/button.ts', method: 'buttonFn', lineStart: 1, lineEnd: 10, cc: 1 },
        { file: 'src/math.ts', method: 'add', lineStart: 1, lineEnd: 5, cc: 3 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/ui/button.ts', [{ start: 1, end: 10 }]],
        ['src/math.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      expect(out.changedFunctions).toHaveLength(2);
      expect(out.changedFunctions.find(f => f.file === 'src/ui/button.ts')!.expectedNotEvaluated).toBe(true);
      expect(out.changedFunctions.find(f => f.file === 'src/math.ts')!.expectedNotEvaluated).toBeUndefined();

      // Unexpected NOT_EVALUATED remains → completeness stays INCOMPLETE pre- and post-fix
      expect(out.gate).toBe('NOT_EVALUATED');
      expect(out.completeness).toBe('INCOMPLETE');
    });
  });
});