/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

/**
 * CC-SEC-03: symlinked coverage artifact cache ON/OFF symmetry (defect-fixed expectation).
 *
 * Defect (when present): auto-detected coverage reads diverge by cache mode.
 * - Uncached path: readCoverage() -> readCoverageFile(isExplicit=false) ->
 *   validateAndReadFile() uses openWithinRoot(), which rejects a symlink escaping cwd.
 * - Cached path: cachedReadCoverage() -> findCoverageCandidate()/cachedReadCoveragePath()
 *   reads via fs.readFile() (follows symlinks) with no openWithinRoot() guard.
 *
 * Matrix (WP1.3 / Task 2 RED phase): cases 1-2 are RED against current src (asymmetry
 * persists); cases 3-6 are controls that should PASS now.
 */
describe('CC-SEC-03: symlinked coverage artifact cache ON/OFF symmetry', () => {
  let originalCwd: string;
  let tempDir: string | undefined;
  let outsideDir: string | undefined;
  let savedCacheDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
    savedCacheDir = process.env.CHECKCHANGE_CACHE_DIR;
    delete process.env.CHECKCHANGE_CACHE_DIR; // exercise default cache root
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    if (savedCacheDir === undefined) delete process.env.CHECKCHANGE_CACHE_DIR;
    else process.env.CHECKCHANGE_CACHE_DIR = savedCacheDir;
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    if (outsideDir !== undefined) {
      rmSync(outsideDir, { recursive: true, force: true });
      outsideDir = undefined;
    }
  });

  async function runCli(args: string[]): Promise<{ output: any; exitCode: number | undefined }> {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', ...args];
      await main();
    } finally {
      process.argv = originalArgv;
    }
    const exitCode = exitSpy.mock.calls.length > 0 ? (exitSpy.mock.calls[0][0] as number) : undefined;
    const raw = logSpy.mock.calls.length > 0 ? (logSpy.mock.calls[0][0] as string) : undefined;
    const output = raw ? JSON.parse(raw) : undefined;
    return { output, exitCode };
  }

  async function setupGitRepo(repoDir: string): Promise<string> {
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    const targetFile = path.join(repoDir, 'src', 'index.ts');
    await fs.writeFile(targetFile, 'export function hello(): number { return 1; }\n');
    execSync('git init', { cwd: repoDir, stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { cwd: repoDir, stdio: 'ignore' });
    execSync('git config user.name "CI"', { cwd: repoDir, stdio: 'ignore' });
    execSync('git add .', { cwd: repoDir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: repoDir, stdio: 'ignore' });
    await fs.writeFile(targetFile, 'export function hello(): number { return 2; }\n');
    return targetFile;
  }

  function istanbulPayload(targetFile: string): Record<string, unknown> {
    return {
      [targetFile]: {
        path: targetFile,
        statementMap: {
          '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 50 } },
        },
        fnMap: {
          '0': {
            name: 'hello',
            decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 50 } },
            loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 50 } },
            line: 1,
          },
        },
        branchMap: {},
        s: { '0': 1 },
        f: { '0': 1 },
        b: {},
      },
    };
  }

  async function runOnOff(args: string[]): Promise<{ cached: any; uncached: any }> {
    const cached = await runCli(args);
    vi.restoreAllMocks();
    const uncached = await runCli([...args, '--no-cache']);
    return { cached: cached.output, uncached: uncached.output };
  }

  function expectSymmetry(cached: any, uncached: any): void {
    expect(cached).toBeDefined();
    expect(uncached).toBeDefined();
    expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
    expect(cached.gate).toBe(uncached.gate);
    expect(cached.completeness).toBe(uncached.completeness);
    expect(cached.analysisStatus).toBe(uncached.analysisStatus);
  }

  test('case 1: symlinked coverage.json outside repo -> cache ON/OFF identical rejection', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-outside-'));
    process.chdir(tempDir);

    const targetFile = await setupGitRepo(tempDir);
    const outsideCoverage = path.join(outsideDir, 'coverage.json');
    await fs.writeFile(outsideCoverage, JSON.stringify(istanbulPayload(targetFile)));
    await fs.symlink(outsideCoverage, path.join(tempDir, 'coverage.json'));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--no-auto-coverage', 'check']);

    // Defect-fixed symmetry: both modes reject the outside-root symlinked auto-detected artifact.
    expectSymmetry(cached, uncached);
    expect(cached.coverageErrorReason).toBe('malformed');
    expect(uncached.coverageErrorReason).toBe('malformed');
  });

  test('case 2: symlinked parent coverage/ dir to outside dir containing coverage-final.json -> identical rejection', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-outside-'));
    process.chdir(tempDir);

    const targetFile = await setupGitRepo(tempDir);
    // Real coverage-final.json lives in an outside dir; repo's coverage/ is a symlink to that outside dir.
    await fs.writeFile(path.join(outsideDir, 'coverage-final.json'), JSON.stringify(istanbulPayload(targetFile)));
    await fs.symlink(outsideDir, path.join(tempDir, 'coverage'));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--no-auto-coverage', 'check']);

    expectSymmetry(cached, uncached);
    expect(cached.coverageErrorReason).toBe('malformed');
    expect(uncached.coverageErrorReason).toBe('malformed');
  });

  test('case 3: explicit external --coverage-file <outside>/coverage.json -> both modes ingest (documented exception)', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-outside-'));
    process.chdir(tempDir);

    const targetFile = await setupGitRepo(tempDir);
    const outsideCoverage = path.join(outsideDir, 'coverage.json');
    await fs.writeFile(outsideCoverage, JSON.stringify(istanbulPayload(targetFile)));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--coverage-file', outsideCoverage, '--no-auto-coverage', 'check']);

    expectSymmetry(cached, uncached);
    expect(cached.coverageErrorReason).toBeUndefined();
    expect(uncached.coverageErrorReason).toBeUndefined();
  });

  test('case 4: repo-local real coverage.json baseline -> both modes ingest identically', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    process.chdir(tempDir);

    const targetFile = await setupGitRepo(tempDir);
    await fs.writeFile(path.join(tempDir, 'coverage.json'), JSON.stringify(istanbulPayload(targetFile)));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--no-auto-coverage', 'check']);

    expectSymmetry(cached, uncached);
    expect(cached.coverageErrorReason).toBeUndefined();
    expect(uncached.coverageErrorReason).toBeUndefined();
  });

  test('case 5: broken symlink coverage.json (dangling) -> both modes degrade without ingestion and no crash', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-outside-'));
    process.chdir(tempDir);

    await setupGitRepo(tempDir);
    const danglingTarget = path.join(outsideDir, 'nonexistent-coverage.json'); // never created
    await fs.symlink(danglingTarget, path.join(tempDir, 'coverage.json'));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--no-auto-coverage', 'check']);

    // Q5: assert no-ingestion + no-crash (field-equality on shape is NOT required here).
    // No crash: both runs produced defined output with an analysisStatus.
    expect(cached).toBeDefined();
    expect(uncached).toBeDefined();
    expect(cached.analysisStatus).toBe('SUCCESS');
    expect(uncached.analysisStatus).toBe('SUCCESS');
    // No ingestion: the dangling symlink was not consumed as coverage. Observed shape (both modes):
    // coverageErrorReason is undefined and gate/completeness indicate no coverage was applied
    // (NOT_EVALUATED/INCOMPLETE) — i.e. treated as missing/unreadable, no crash.
    // We assert the security-equivalent outcome: no ingested coverage, and no divergent crash.
    expect(cached.coverageErrorReason).toBe(uncached.coverageErrorReason);
    expect(cached.gate).toBe(uncached.gate);
    expect(cached.completeness).toBe(uncached.completeness);
    // Observed concrete shape (recorded for A-13 clause): both modes return
    // {coverageErrorReason: undefined, gate: "NOT_EVALUATED", completeness: "INCOMPLETE", analysisStatus: "SUCCESS"}.
  });

  test('case 6: symlink to malformed (non-coverage JSON) file inside repo -> both modes identical malformed', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-03-repo-'));
    process.chdir(tempDir);

    await setupGitRepo(tempDir);
    const malformedTarget = path.join(tempDir, 'not-coverage.json');
    await fs.writeFile(malformedTarget, '{bad');
    await fs.symlink(malformedTarget, path.join(tempDir, 'coverage.json'));

    const { cached, uncached } = await runOnOff(['--base', 'HEAD', '--json', '--no-auto-coverage', 'check']);

    expectSymmetry(cached, uncached);
    expect(cached.coverageErrorReason).toBe('malformed');
    expect(uncached.coverageErrorReason).toBe('malformed');
  });
});
