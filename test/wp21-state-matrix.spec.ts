/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

// WP2.1 task 7: unsupported, generated-only, test-only, empty-diff, valid+
// malformed (with coverage), and valid+malformed coverage-absent states must
// remain distinct — parse failures surface ONLY when a supported file fails.
interface MatrixOutput {
  analysisStatus: string;
  gate: string | null;
  completeness: string;
  gateReason?: string;
  changedFunctions: Array<{ file: string }>;
  diagnostics?: {
    parseFailures?: Array<{ file: string; category: string }>;
  };
}

async function runCheck(extraArgs: string[] = [], autoCoverage = false): Promise<{ output: MatrixOutput; exitSpy: ReturnType<typeof vi.spyOn> }> {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const originalArgv = process.argv;
  try {
    process.argv = [
      'node', 'cli.js', 'check', '--base', 'HEAD', '--json',
      ...(autoCoverage ? [] : ['--no-auto-coverage']),
      ...extraArgs,
    ];
    await main();
  } finally {
    process.argv = originalArgv;
  }

  expect(logSpy).toHaveBeenCalled();
  return { output: JSON.parse(logSpy.mock.calls[0][0] as string) as MatrixOutput, exitSpy };
}

async function setupTempRepo(files: Record<string, string>, prefix: string): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  process.chdir(tempDir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tempDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  execSync('git init', { stdio: 'ignore' });
  execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
  execSync('git config user.name "CI"', { stdio: 'ignore' });
  execSync('git add .', { stdio: 'ignore' });
  execSync('git commit -m "initial commit"', { stdio: 'ignore' });
  return tempDir;
}

const VALID_SRC = 'export function valid(): number { return 1; }\n';
const BROKEN_SRC = 'export function broken(: number { return ; }\n';

describe('WP2.1 state-distinctness matrix (hermetic, in-process)', () => {
  let originalCwd: string;
  let tempDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('1. unsupported extension only -> UNSUPPORTED / NOT_EVALUATED / no-supported-file-extensions, no parseFailures', async () => {
    tempDir = await setupTempRepo({ 'notes.md': '# initial\n' }, 'wp21-s1-');
    await fs.writeFile(path.join(tempDir, 'notes.md'), '# updated\n');

    const { output } = await runCheck();
    expect(output.analysisStatus).toBe('UNSUPPORTED');
    expect(output.gate).toBe('NOT_EVALUATED');
    expect(output.gateReason).toBe('no-supported-file-extensions');
    expect(output.diagnostics?.parseFailures ?? []).toHaveLength(0);
  });

  test('2. generated file only -> gateReason all-files-generated, no parseFailures', async () => {
    // Default generatedIgnorePatterns is []; built-in policy excludes /dist/ segments.
    tempDir = await setupTempRepo({ 'dist/bundle.js': 'export function g() { return 1; }\n' }, 'wp21-s2-');
    await fs.writeFile(path.join(tempDir, 'dist/bundle.js'), 'export function g() { return 2; }\n');

    const { output } = await runCheck();
    expect(output.gate).toBe('NOT_EVALUATED');
    expect(output.gateReason).toBe('all-files-generated');
    expect(output.diagnostics?.parseFailures ?? []).toHaveLength(0);
  });

  test('3. test file only -> gateReason test-files-excluded, no parseFailures', async () => {
    tempDir = await setupTempRepo({ 'src/foo.test.ts': 'export function t(): number { return 1; }\n' }, 'wp21-s3-');
    await fs.writeFile(path.join(tempDir, 'src/foo.test.ts'), 'export function t(): number { return 2; }\n');

    const { output } = await runCheck();
    expect(output.gate).toBe('NOT_EVALUATED');
    expect(output.gateReason).toBe('test-files-excluded');
    expect(output.diagnostics?.parseFailures ?? []).toHaveLength(0);
  });

  test('4. empty diff -> gateReason no-changed-lines, no parseFailures', async () => {
    tempDir = await setupTempRepo({ 'src/valid.ts': VALID_SRC }, 'wp21-s4-');

    const { output } = await runCheck();
    expect(output.gate).toBe('NOT_EVALUATED');
    expect(output.gateReason).toBe('no-changed-lines');
    expect(output.diagnostics?.parseFailures ?? []).toHaveLength(0);
  });

  test('5. valid supported file adjacent to malformed supported file (coverage present) -> WARN / parse-failures / INCOMPLETE, both sides surfaced', async () => {
    tempDir = await setupTempRepo({ 'src/valid.ts': 'function valid() { return 1; }\n', 'src/broken.ts': 'function broken() { return 2; }\n' }, 'wp21-s5-');
    await fs.writeFile(path.join(tempDir, 'src/valid.ts'), 'function valid() { return 42; }\n');
    await fs.writeFile(path.join(tempDir, 'src/broken.ts'), 'function broken(: number { return ; }\n');

    await fs.mkdir(path.join(tempDir, 'coverage'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'coverage/coverage-final.json'), JSON.stringify({
      'src/valid.ts': {
        statementMap: { 0: { start: { line: 1, column: 21 }, end: { line: 1, column: 34 } } },
        s: { 0: 1 },
      },
    }));

    const { output, exitSpy } = await runCheck();
    expect(output.changedFunctions.some((f) => f.file === 'src/valid.ts')).toBe(true);
    expect(output.diagnostics?.parseFailures).toHaveLength(1);
    expect(output.diagnostics?.parseFailures?.[0].file).toBe('src/broken.ts');
    expect(output.diagnostics?.parseFailures?.[0].category).toBe('syntax-error');
    expect(output.completeness).toBe('INCOMPLETE');
    expect(output.gate).toBe('WARN');
    expect(output.gateReason).toBe('parse-failures');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test('6. valid + malformed supported files changed, NO coverage artifact -> coverageAbsentFlip fires, parseFailures still surfaced', async () => {
    tempDir = await setupTempRepo({ 'src/valid.ts': VALID_SRC, 'src/broken.ts': 'export function broken(): number { return 2; }\n' }, 'wp21-s6-');
    await fs.writeFile(path.join(tempDir, 'src/valid.ts'), 'export function valid(): number { return 42; }\n');
    await fs.writeFile(path.join(tempDir, 'src/broken.ts'), BROKEN_SRC);

    // --no-auto-coverage (default in runCheck) and no --coverage-file -> coverage absent.
    const { output } = await runCheck();
    expect(output.gate).toBe('NOT_EVALUATED');
    expect(output.gateReason).toBe('coverage-absent');
    expect(output.completeness).toBe('INCOMPLETE');
    expect(output.diagnostics?.parseFailures).toHaveLength(1);
    expect(output.diagnostics?.parseFailures?.[0].file).toBe('src/broken.ts');
    expect(output.changedFunctions.some((f) => f.file === 'src/valid.ts')).toBe(true);
  });

  test('7. valid + malformed files with malformed --coverage-file -> FAILED and parseFailures still surfaced', async () => {
    tempDir = await setupTempRepo({ 'src/valid.ts': VALID_SRC, 'src/broken.ts': 'export function broken(): number { return 2; }\n' }, 'wp21-s7-');
    await fs.writeFile(path.join(tempDir, 'src/valid.ts'), 'export function valid(): number { return 42; }\n');
    await fs.writeFile(path.join(tempDir, 'src/broken.ts'), BROKEN_SRC);
    await fs.writeFile(path.join(tempDir, 'malformed-coverage.json'), '{not valid json');

    const { output, exitSpy } = await runCheck(['--coverage-file', 'malformed-coverage.json']);
    expect(output.analysisStatus).toBe('FAILED');
    expect(output.diagnostics?.parseFailures).toHaveLength(1);
    expect(output.diagnostics?.parseFailures?.[0].file).toBe('src/broken.ts');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
