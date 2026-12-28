import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as childProcess from 'node:child_process';
import { autoCoverage } from '../src/auto-coverage.js';

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawnSync: vi.fn(() => ({ status: 0, error: null, stdout: '', stderr: '' })) };
});

// Mock fs.existsSync to control artifact availability
vi.mock('node:fs', async () => {
  return {
    ...(await import('node:fs')),
    existsSync: vi.fn((pathStr: string) => {
      // Check if it's the coverage artifact path we're checking
      if (typeof pathStr === 'string' && pathStr.includes('coverage-final.json')) {
        return true; // Artifact always "exists" when spawn succeeds
      }
      if (typeof pathStr === 'string' && pathStr.includes('lcov.info')) {
        return true;
      }
      if (typeof pathStr === 'string' && pathStr.includes('coverage.xml')) {
        return true;
      }
      if (typeof pathStr === 'string' && pathStr.includes('cobertura.xml')) {
        return true;
      }
    }),
  };
});

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

const PYTEST_RUNNER = {
  name: 'pytest',
  configFiles: ['pytest.ini', 'pyproject.toml'],
  binaryProbes: ['pytest'],
  command: ['pytest'],
  artifact: 'coverage/coverage-final.json',
};

// ── 1. package-deps fallback HIT ────────
describe('autoCoverage package-deps fallback HIT', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p45-auto-coverage-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Helper inside describe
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
    if (!fs.existsSync(path.dirname(fullPath))) fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
  }

  test('1a. TS fixture: vitest in package.json devDependencies → autoCoverage resolves runner with provenance package.json:vitest', async () => {
    await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

    fs.writeFileSync(path.join(cfgDir, 'package.json'), JSON.stringify({
      devDependencies: { vitest: '^2.0.0' },
    }), 'utf8');

    setupProviderConfig('typescript', ['.ts', '.tsx'], [VITEST_RUNNER]);

    const { generatedPaths, hint } = autoCoverage(cfgDir);

    // Should resolve runner via package.json dependency
    expect(generatedPaths).toHaveLength(1);
    expect(hint).toBeNull();

    // Verify the resolved runner has provenance from package.json:vitest
    // spawned vitest with --coverage
    const spawnSync = (vi.mocked(childProcess.spawnSync) as any);
    expect(spawnSync).toHaveBeenCalledWith(
      'npx',
      ['vitest', 'run', '--coverage'],
      expect.any(Object)
    );
  });
});

// ── 2. fallback MISS (no deps, no config files, but source files exist) ────────
describe('autoCoverage fallback MISS', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p45-auto-coverage-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Helper inside describe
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
    if (!fs.existsSync(path.dirname(fullPath))) fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
  }

  test('2a. No package.json deps, config files missing, binary probes fail → hint names registry runner names', async () => {
    await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

    // NO package.json at all
    // Provider config with runners that have configFiles that won't match
    // and binaryProbes that won't succeed (non-existent commands)
    setupProviderConfig('typescript', ['.ts', '.tsx'], [
      { name: 'vitest', configFiles: ['vitest.config.*'], binaryProbes: ['/nonexistent/vitest'], command: ['npx', 'vitest', 'run', '--coverage'], artifact: 'coverage/coverage-final.json' },
      { name: 'jest', configFiles: ['jest.config.*'], binaryProbes: ['/nonexistent/jest'], command: ['npx', 'jest', '--coverage'], artifact: 'coverage/coverage-final.json' },
    ]);

    const { generatedPaths, hint } = autoCoverage(cfgDir);

    // No runner resolved (no config files, no binary probes, no package.json deps) → generatedPath null
    expect(generatedPaths).toEqual([]);
    // hint should name registry runner names
    expect(hint).toBeDefined();
    expect(typeof hint).toBe('string');
    // Should mention vitest/jest runners from available providers
    expect(hint).toContain('vitest');
    expect(hint).toContain('jest');
  });
});

// ── 3. no source files of any provider extension ────────
describe('autoCoverage no source files', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p45-auto-coverage-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Helper inside describe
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
    if (!fs.existsSync(path.dirname(fullPath))) fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
  }

  test('3a. No source files matching any provider extension → autoCoverage hint fallback', async () => {
    // Create an empty repo with no source files matching .ts, .py, etc.
    await childProcess.execSync('git init', { cwd: cfgDir });
    await childProcess.execSync('git config user.email "test@test.com"', { cwd: cfgDir });
    await childProcess.execSync('git config user.name "Test"', { cwd: cfgDir });
    fs.writeFileSync(path.join(cfgDir, 'README.md'), '# Test');
    await childProcess.execSync('git add . && git commit -m "init"', { cwd: cfgDir });

    // Set up provider config for typescript but no .ts files
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language: 'typescript', extensions: ['.ts', '.tsx'], testRunners: [VITEST_RUNNER] }],
    }), 'utf8');

    const { generatedPaths, hint } = autoCoverage(cfgDir);

    // No source files → resolveRunnerFromPackageDeps returns empty map
    // autoCoverage falls through to noRunnerHint
    expect(generatedPaths).toEqual([]);
    expect(hint).toBeDefined();
    expect(typeof hint).toBe('string');
    // noRunnerHint should produce a hint about no test runner detected
    expect(hint).toContain('No test runner detected');
  });
});

// ── 4. per-language correctness (python) ────────
describe('autoCoverage per-language correctness', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p45-auto-coverage-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Helper inside describe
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
    if (!fs.existsSync(path.dirname(fullPath))) fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
  }

  test('4a. Python fixture: PYTEST_RUNNER + .py source + package.json is irrelevant for python', async () => {
    await setupGitRepoWithFile('src/main.py', 'def x(): pass');

    fs.writeFileSync(path.join(cfgDir, 'package.json'), JSON.stringify({
      devDependencies: { vitest: '^2.0.0' },
    }), 'utf8');

    setupProviderConfig('python', ['.py'], [PYTEST_RUNNER]);

    // Python with package.json vitest dep should NOT resolve vitest runner
    // Python detection falls to config-file/binary-probe path
    const { generatedPaths, hint } = autoCoverage(cfgDir);

    // generatedPath should be null since python doesn't use package.json deps for runner detection
    expect(generatedPaths).toEqual([]);
    // hint should reference pytest (python language), NOT vitest
    expect(hint).toBeDefined();
    expect(hint).toContain('pytest');
    expect(hint).not.toContain('vitest');
  });
});

// ── 5. first-wins ordering ────────
describe('autoCoverage first-wins ordering', () => {
  let cfgDir: string;
  let originalCwd: string;

  beforeEach(() => {
    cfgDir = tmpDir('p45-auto-coverage-test-');
    originalCwd = process.cwd();
    process.chdir(cfgDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(cfgDir, { recursive: true, force: true });
  });

  // Helper inside describe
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
    if (!fs.existsSync(path.dirname(fullPath))) fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, fileContent);
    await childProcess.execSync('git add . && git commit -m "add file"', { cwd: cfgDir });
  }

  function setupProviderConfig(language: string, extensions: string[], testRunners: any[]) {
    fs.writeFileSync(path.join(cfgDir, 'checkchange.providers.json'), JSON.stringify({
      version: 1,
      providers: [{ language, extensions, testRunners }],
    }), 'utf8');
  }

  test('5a. Provider with [vitest, jest] runners + package.json deps containing BOTH → resolved command is vitest (order from config)', async () => {
    await setupGitRepoWithFile('src/index.ts', 'export const x = 1;');

    fs.writeFileSync(path.join(cfgDir, 'package.json'), JSON.stringify({
      devDependencies: { vitest: '^2.0.0', jest: '^2.0.0' },
    }), 'utf8');

    // Provider with vitest first, then jest - first-wins
    setupProviderConfig('typescript', ['.ts', '.tsx'], [
      { name: 'vitest', configFiles: ['vitest.config.*'], binaryProbes: [], command: ['npx', 'vitest', 'run', '--coverage'], artifact: 'coverage/coverage-final.json' },
      { name: 'jest', configFiles: ['jest.config.*'], binaryProbes: [], command: ['npx', 'jest', '--coverage'], artifact: 'coverage/coverage-final.json' },
    ]);

    const { generatedPaths, hint } = autoCoverage(cfgDir);

    // Should resolve vitest first (first-wins ordering)
    expect(generatedPaths).toHaveLength(1);
    expect(hint).toBeNull();

    const spawnSync = (vi.mocked(childProcess.spawnSync) as any);
    // vitest command should be the one spawned (first in order)
    expect(spawnSync).toHaveBeenCalledWith(
      'npx',
      ['vitest', 'run', '--coverage'],
      expect.any(Object)
    );
  });
});