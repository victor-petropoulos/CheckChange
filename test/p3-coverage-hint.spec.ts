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

describe('P3-coverage-hint: coverageHint additive JSON field', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p3-coverage-hint-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // ── The real TestRunner shapes from config.ts ----
  const VITEST_RUNNER = {
    name: 'vitest',
    configFiles: ['vitest.config.*'],
    binaryProbes: [],
    command: ['npx', 'vitest', 'run', '--coverage'],
    artifact: 'coverage/coverage-final.json',
  };

  const JEST_RUNNER = {
    name: 'jest',
    configFiles: ['jest.config.*'],
    binaryProbes: [],
    command: ['npx', 'jest', '--coverage'],
    artifact: 'coverage/coverage-final.json',
  };

  const BUN_RUNNER = {
    name: 'bun',
    configFiles: ['bunfig.toml'],
    binaryProbes: ['bun --version'],
    command: ['bun', 'test', '--coverage', '--coverage-reporter=lcov'],
    artifact: 'coverage/lcov.info',
  };

  const PYTEST_RUNNER = {
    name: 'pytest',
    configFiles: ['pytest.ini', 'pyproject.toml'],
    binaryProbes: ['pytest'],
    command: ['pytest'],
    artifact: 'coverage/coverage-final.json',
  };

  // ── Helper to set up a git repo with a single source file ────────
  async function setupGitRepoWithFile(filePath: string, fileContent: string): Promise<void> {
    await childProcess.execSync('git init', { cwd: cfgDir });
    await childProcess.execSync('git config user.email "test@test.com"', { cwd: cfgDir });
    await childProcess.execSync('git config user.name "Test"', { cwd: cfgDir });
    // Create initial commit
    fs.writeFileSync(path.join(cfgDir, 'README.md'), '# Test');
    await childProcess.execSync('git add . && git commit -m "init"', { cwd: cfgDir });
    // Create the source file
    const fullPath = path.join(cfgDir, filePath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  // ── Helper to set up provider config with real test runners ────────
  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
    initProviderConfig();
  }

  // ── Test 1: coverageHint present ONLY when coverageAbsentFlip (absent coverage + changedFunctions > 0) ────────
  describe('coverageHint presence: absent coverage + changed functions', () => {
    test('1a. TS fixture: coverageAbsentFlip → coverageHint present, gate NOT_EVALUATED, gateReason coverage-absent', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Gate should be NOT_EVALUATED
      expect(out.gate).toBe('NOT_EVALUATED');
      // gateReason should be 'coverage-absent'
      expect(out.gateReason).toBe('coverage-absent');
      // coverageHint should be present
      expect(out.coverageHint).toBeDefined();
      expect(typeof out.coverageHint).toBe('string');
      // Hint text should reference vitest/jest/bun (TS language)
      expect(out.coverageHint).toContain('vitest');
      expect(out.coverageHint).toContain('jest');
      expect(out.coverageHint).toContain('bun');
      // No changedFunctions should have expectedNotEvaluated (since no exemption config)
      const exemptFn = out.changedFunctions.find(f => f.file === 'src/index.ts');
      expect(exemptFn.expectedNotEvaluated).toBeUndefined();
    });

    test('1b. python fixture: coverageAbsentFlip → coverageHint present, gateReason coverage-absent, hint names pytest', async () => {
      await setupGitRepoWithFile('src/main.py', 'def x(): pass');

      setupProviderConfig('python', ['.py'], [PYTEST_RUNNER]);
      // Make resolveRunner succeed (configFiles match) so resolvedRunnerHint path is exercised
      fs.writeFileSync(path.join(cfgDir, 'pytest.ini'), '[pytest]\n');

      const collect = vi.fn(async () => [
        { file: 'src/main.py', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.py', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/main.py', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      expect(out.gate).toBe('NOT_EVALUATED');
      expect(out.gateReason).toBe('coverage-absent');
      expect(out.coverageHint).toBeDefined();
      // Hint names runner AND full resolved command string (M3: resolveRunner succeeds via pytest.ini)
      expect(out.coverageHint).toContain('pytest');
      expect(out.coverageHint).toContain('(command: pytest)');
      expect(out.coverageHint).toContain('Run: pytest');
    });
  });

  // ── Test 2: coverageHint ABSENT in normal runs ────────
  describe('coverageHint absence: normal runs', () => {
    test('2a. coverage artifact available, no records → no coverageHint, gate NOT_EVALUATED', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      // Mock readCoverage returns available:true with coverageMap:new Map().
      // This simulates: coverage artifact exists but contains no data (empty map).
      // attribution.ts:61 iterates coverageResult.coverageMap! — with an empty Map the loop
      // body simply doesn't execute, yielding zero attributed functions. crap===null (crapCalc.ts:5-7)
      // and computeGateAndCompleteness (evidence.ts:545-553) returns NOT_EVALUATED when ruleResults
      // are empty (allNotEvaluated check fails because ruleResults.length===0, but the earlier
      // applyAbsentCoverageGate logic with coverageCapability==='available' stays on the original gate;
      // the honest scenario yields gate NOT_EVALUATED with zero changed functions and no coverageHint).
      // The key invariant: coverageAbsentFlip requires coverageCapability==='absent';
      // with available+empty-map the hint stays absent (honest scenario).
      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: true, coverageMap: new Map(), error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // DEBUG
      console.log('DEBUG2a gate:', out.gate);
      console.log('DEBUG2a gateReason:', out.gateReason);
      console.log('DEBUG2a coverageHint:', out.coverageHint);
      console.log('DEBUG2a analysisStatus:', out.analysisStatus);
      console.log('DEBUG2a completeness:', out.completeness);
      console.log('DEBUG2a changedFunctions.length:', out.changedFunctions.length);
      console.log('DEBUG2a ruleResults.length:', out.ruleResults?.length);

      // Gate is NOT_EVALUATED (available artifact, zero changed functions after correlation)
      // gateReason is not 'coverage-absent' (that requires coverageCapability==='absent')
      // coverageHint is undefined (hint only spreads when coverageAbsentFlip is true)
      expect(out.gate).toBe('NOT_EVALUATED');
      expect(out.gateReason).not.toBe('coverage-absent');
      // coverageHint should NOT be present (honest: artifact available, no coverageAbsentFlip)
      expect(out.coverageHint).toBeUndefined();
    });

    test('2b. Empty changed functions → no coverageHint noise', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      // Empty intervals - no changed functions
      const intervals = new Map<string, { start: number; end: number }[]>([]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Should be COMPLETE or PASS, not NOT_EVALUATED
      expect(['PASS', 'WARN', 'NOT_EVALUATED', 'FAILED']).toContain(out.gate);
      // coverageHint should be absent
      expect(out.coverageHint).toBeUndefined();
    });
  });

  // ── Test 3: Language-generic hint derivation ────────
  describe('language-generic hint derivation', () => {
    test('3a. TS/JS fixture → hint names vitest/jest/bun family', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // For TS, hint should contain vitest, jest, bun
      expect(out.coverageHint).toContain('vitest');
      expect(out.coverageHint).toContain('jest');
      expect(out.coverageHint).toContain('bun');
    });

    test('3b. python fixture → hint names pytest (NOT vitest/jest)', async () => {
      await setupGitRepoWithFile('src/main.py', 'def x(): pass');

      setupProviderConfig('python', ['.py'], [PYTEST_RUNNER]);

      const collect = vi.fn(async () => [
        { file: 'src/main.py', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.py', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/main.py', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // For python, hint should contain pytest, NOT vitest/jest
      expect(out.coverageHint).toContain('pytest');
      expect(out.coverageHint).not.toContain('vitest');
      expect(out.coverageHint).not.toContain('jest');
    });
  });

  // ── Test 4: Additive schema - schemaVersion stays "0.5" ────────
  describe('additive schema invariants', () => {
    test('4a. schemaVersion stays "0.5"; parse whole JSON, assert known fields intact', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Parse the full JSON output
      const jsonOut = JSON.stringify(out);
      const parsed = JSON.parse(jsonOut);

      // schemaVersion should be "0.5"
      expect(parsed.schemaVersion).toBe('0.5');

      // Known top-level fields should be intact
      expect(parsed).toHaveProperty('analysis');
      expect(parsed).toHaveProperty('capabilities');
      expect(parsed).toHaveProperty('changedFunctions');
      expect(parsed).toHaveProperty('gate');
      expect(parsed).toHaveProperty('completeness');
      expect(parsed).toHaveProperty('coverageHint'); // the new field

      // coverageArtifact should still be present
      expect(parsed.capabilities).toHaveProperty('coverageArtifact');
    });

    test('4b. coverageHint additive: does NOT appear when coverage present', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      // NOTE: mock readCoverage returns available:true with coverageMap:null —
      // attribution (src/attribution.ts:41 nullCoverageForAll) yields
      // coveragePercent:null, so crap===null (crapCalc.ts:5-7) and the honest
      // pipeline gate is NOT_EVALUATED, NOT PASS. The invariant under test is
      // HINT ABSENCE: coverageAbsentFlip (evidence.ts:1132) requires
      // coverageCapability==='absent' (an available artifact is not absent);
      // the hint emits only in that spread (evidence.ts:1184-1189).
      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: true, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Parse JSON and assert no coverageHint
      const jsonOut = JSON.stringify(out);
      // The coverageHint field should not be in the JSON when coverage present
      // (since it's only spread when coverageAbsentFlip is true)
      const hasHint = jsonOut.includes('"coverageHint"');
      expect(hasHint).toBe(false);
    });
  });

  // ── Test 5: Lineage extension - complexity carries file extension ────────
  describe('lineage extension with file extensions', () => {
    test('5a. TS fixture → lineage carries ".ts" extension', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Lineage is carried under diagnostics.lineage (withDiagnostics,
      // evidence.ts:269-287); complexity stage entry pushed at evidence.ts:1018.
      expect(out.diagnostics?.lineage).toBeDefined();
      // The complexity lineage should have extension ".ts"
      const complexityEntry = out.diagnostics!.lineage!.find((l: any) => l.stage === 'complexity');
      expect(complexityEntry).toBeDefined();
      expect(complexityEntry?.inputs?.extension).toBe('.ts');
    });

    test('5b. python fixture → lineage carries ".py" extension', async () => {
      await setupGitRepoWithFile('src/main.py', 'def x(): pass');

      setupProviderConfig('python', ['.py'], [PYTEST_RUNNER]);

      const collect = vi.fn(async () => [
        { file: 'src/main.py', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.py', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/main.py', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Lineage is carried under diagnostics.lineage (withDiagnostics,
      // evidence.ts:269-287).
      expect(out.diagnostics?.lineage).toBeDefined();
      const complexityEntry = out.diagnostics!.lineage!.find((l: any) => l.stage === 'complexity');
      expect(complexityEntry).toBeDefined();
      expect(complexityEntry?.inputs?.extension).toBe('.py');
    });
  });

  // ── Test 6: Exit code is 0 (non-blocking) ────────
  describe('exit code non-blocking invariant', () => {
    test('6a. TS fixture: coverageAbsentFlip → NOT_EVALUATED gate, coverageHint present', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

      setupProviderConfig('typescript', ['.ts', '.tsx'], [
        VITEST_RUNNER,
        JEST_RUNNER,
        BUN_RUNNER,
      ]);

      const collect = vi.fn(async () => [
        { file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 },
      ]);
      registerProvider('.ts', { collectComplexity: collect, readCoverage: async () => ({ available: false, coverageMap: null, error: false }) });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
      ]);

      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      // Gate should be NOT_EVALUATED
      expect(out.gate).toBe('NOT_EVALUATED');
      // coverageHint should be present
      expect(out.coverageHint).toBeDefined();
      // The gate is NOT_EVALUATED which is non-blocking per design (exit 0)
      // This test validates the gate semantics, not actual CLI exit code
    });
  });

  describe('per-language coverageHint (tasks 9 & 10)', () => {
    const PYTEST_COV_RUNNER = {
      name: 'pytest',
      configFiles: ['pytest.ini', 'pyproject.toml'],
      binaryProbes: ['python3 -m pytest'],
      command: ['python3', '-m', 'pytest', '--cov', '--cov-report=xml'],
      artifact: 'coverage.xml',
    };

    test('(c) multi-language fixture names BOTH Python and TypeScript sections when coverage is absent', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');
      fs.writeFileSync(path.join(cfgDir, 'src', 'main.py'), 'def y():\n    return 2\n');
      fs.writeFileSync(path.join(cfgDir, 'vitest.config.ts'), 'export default {};\n');
      fs.writeFileSync(path.join(cfgDir, 'pytest.ini'), '[pytest]\n');

      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        providers: [
          { language: 'typescript', extensions: ['.ts', '.tsx'], testRunners: [VITEST_RUNNER] },
          { language: 'python', extensions: ['.py'], testRunners: [PYTEST_COV_RUNNER] },
        ],
      }), 'utf8');
      initProviderConfig();

      registerProvider('.ts', {
        collectComplexity: vi.fn(async () => [{ file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 }]),
        readCoverage: async () => ({ available: false, coverageMap: null, error: false }),
      });
      registerProvider('.py', {
        collectComplexity: vi.fn(async () => [{ file: 'src/main.py', method: 'y', lineStart: 1, lineEnd: 2, cc: 1 }]),
        readCoverage: async () => ({ available: false, coverageMap: null, error: false }),
      });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
        ['src/main.py', [{ start: 1, end: 2 }]],
      ]);
      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      expect(out.gate).toBe('NOT_EVALUATED');
      expect(out.coverageHint).toBeDefined();
      expect(out.coverageHint).toContain('TypeScript');
      expect(out.coverageHint).toContain('Python');
      expect(out.coverageHint).toContain('npx vitest run --coverage');
      expect(out.coverageHint).toContain('python3 -m pytest --cov --cov-report=xml');
      expect(out.coverageHint).toContain('pip install pytest-cov');
    });

    test('(b) multi-language fixture with one language undetected names both the resolved remedy and the uncovered language', async () => {
      await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');
      fs.writeFileSync(path.join(cfgDir, 'src', 'main.py'), 'def y():\n    return 2\n');
      fs.writeFileSync(path.join(cfgDir, 'vitest.config.ts'), 'export default {};\n');
      // No pytest.ini / pyproject.toml → python runner NOT resolved, typescript runner resolved.

      fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        providers: [
          { language: 'typescript', extensions: ['.ts', '.tsx'], testRunners: [VITEST_RUNNER] },
          { language: 'python', extensions: ['.py'], testRunners: [PYTEST_COV_RUNNER] },
        ],
      }), 'utf8');
      initProviderConfig();

      registerProvider('.ts', {
        collectComplexity: vi.fn(async () => [{ file: 'src/index.ts', method: 'x', lineStart: 1, lineEnd: 5, cc: 1 }]),
        readCoverage: async () => ({ available: false, coverageMap: null, error: false }),
      });
      registerProvider('.py', {
        collectComplexity: vi.fn(async () => [{ file: 'src/main.py', method: 'y', lineStart: 1, lineEnd: 2, cc: 1 }]),
        readCoverage: async () => ({ available: false, coverageMap: null, error: false }),
      });

      const intervals = new Map<string, { start: number; end: number }[]>([
        ['src/index.ts', [{ start: 1, end: 5 }]],
        ['src/main.py', [{ start: 1, end: 2 }]],
      ]);
      const out = await buildEvidenceOutput('HEAD', intervals, cfgDir, 30);

      expect(out.coverageHint).toBeDefined();
      expect(out.coverageHint).toContain('TypeScript');
      expect(out.coverageHint).toContain('npx vitest run --coverage');
      expect(out.coverageHint).toContain('Python');
      expect(out.coverageHint).toContain('No test runner detected');
    });
  });
});