/// <reference types="node" />
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { writeRunLog } from '../../src/runlog.js';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execSync } from 'child_process';

describe('CC-LOG-01: run-log root containment', () => {
  let originalCwd: string;
  let tempDir: string | undefined;
  let outsideDir: string | undefined;
  let savedLogDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
    savedLogDir = process.env.CHECKCHANGE_LOG_DIR;
    delete process.env.CHECKCHANGE_LOG_DIR;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    if (savedLogDir === undefined) delete process.env.CHECKCHANGE_LOG_DIR;
    else process.env.CHECKCHANGE_LOG_DIR = savedLogDir;
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    if (outsideDir !== undefined) {
      rmSync(outsideDir, { recursive: true, force: true });
      outsideDir = undefined;
    }
  });

  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cc-log-01-repo-'));
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const a = 1;\n');
    execSync('git init', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "CI"', { cwd: dir, stdio: 'ignore' });
    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  test('symlinked .checkchange: no run-log writes outside repo; stderr warning', async () => {
    tempDir = makeRepo();
    outsideDir = mkdtempSync(join(tmpdir(), 'cc-log-01-outside-'));
    symlinkSync(outsideDir, join(tempDir, '.checkchange'));
    process.chdir(tempDir);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--json', '--no-auto-coverage', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
    }
    expect(exitSpy).toHaveBeenCalled();
    expect(readdirSync(outsideDir)).toHaveLength(0); // no escape
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/containment guard/i); // visible warning
  });

  test('CHECKCHANGE_LOG_DIR absolute outside repo is honored (operator override)', () => {
    tempDir = makeRepo();
    outsideDir = mkdtempSync(join(tmpdir(), 'cc-log-01-override-'));
    process.env.CHECKCHANGE_LOG_DIR = outsideDir;
    const warning = writeRunLog(tempDir, JSON.stringify({ gate: 'PASS' }), {
      repo: 't',
      base: 'HEAD',
      gate: 'PASS',
      completeness: 'COMPLETE',
      evaluatedCount: 0,
      notEvaluatedCount: 0,
      crapThreshold: 30,
      correlationId: 'c',
      analysisStatus: 'SUCCESS',
    });
    expect(warning).toBeUndefined();
    expect(existsSync(join(outsideDir, '.checkchange', 'runs'))).toBe(true); // override honored
  });

  test('CHECKCHANGE_LOG_DIR relative is rejected (warning, no writes)', () => {
    tempDir = makeRepo();
    process.env.CHECKCHANGE_LOG_DIR = 'relative/path';
    const warning = writeRunLog(tempDir, JSON.stringify({ gate: 'PASS' }), {
      repo: 't',
      base: 'HEAD',
      gate: 'PASS',
      completeness: 'COMPLETE',
      evaluatedCount: 0,
      notEvaluatedCount: 0,
      crapThreshold: 30,
      correlationId: 'c',
      analysisStatus: 'SUCCESS',
    });
    expect(warning).toMatch(/checkchange: warning:/);
    expect(existsSync(join(tempDir, 'relative'))).toBe(false);
  });

  test('real .checkchange dir but runs/ is a symlink outside: component guard rejects, no outside writes', () => {
    tempDir = makeRepo();
    outsideDir = mkdtempSync(join(tmpdir(), 'cc-log-01-runs-outside-'));
    mkdirSync(join(tempDir, '.checkchange'), { recursive: true });
    symlinkSync(outsideDir, join(tempDir, '.checkchange', 'runs'));
    const warning = writeRunLog(tempDir, JSON.stringify({ gate: 'PASS' }), {
      repo: 't',
      base: 'HEAD',
      gate: 'PASS',
      completeness: 'COMPLETE',
      evaluatedCount: 0,
      notEvaluatedCount: 0,
      crapThreshold: 30,
      correlationId: 'c',
      analysisStatus: 'SUCCESS',
    });
    expect(warning).toMatch(/containment guard/i);
    expect(readdirSync(outsideDir)).toHaveLength(0);
  });
});
