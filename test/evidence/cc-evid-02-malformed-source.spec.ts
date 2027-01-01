/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

// CC-EVID-02: a changed malformed TS file fails parsing during complexity
// collection. Fixed behavior (WP2.1): the failure is surfaced in
// diagnostics.parseFailures, the run is INCOMPLETE, and a clean PASS is
// flipped to WARN with gateReason 'parse-failures'.
describe('cc-evid-02-malformed-source (hermetic, in-process)', () => {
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

  test('changed malformed TS file -> SUCCESS/WARN/INCOMPLETE, parseFailures diagnostic, exit 1', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-evid-02-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    const srcPath = path.join(tempDir, 'src', 'broken.ts');
    // Valid initially so git can track a real TS file.
    await fs.writeFile(srcPath, 'export function ok(): number { return 1; }\n');
    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });
    execSync('git add .', { stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { stdio: 'ignore' });

    // Change to malformed TS (unclosed construct) so parsing fails but git diff sees a change.
    await fs.writeFile(srcPath, 'export function broken(: number { return ; }\n');

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', 'check', '--base', 'HEAD', '--json', '--no-auto-coverage'];
      await main();
    } finally {
      process.argv = originalArgv;
    }

    expect(logSpy).toHaveBeenCalled();
    const output = JSON.parse(logSpy.mock.calls[0][0] as string);

    // Fixed behavior (WP2.1): the malformed file is surfaced, the run is
    // INCOMPLETE, and a clean PASS is no longer possible.
    expect(output.analysisStatus).toBe('SUCCESS');
    expect(output.gate).toBe('WARN');
    expect(output.completeness).toBe('INCOMPLETE');
    expect(output.gateReason).toBe('parse-failures');
    expect(output.changedFunctions).toEqual([]);
    expect(output.diagnostics.parseFailures).toHaveLength(1);
    expect(output.diagnostics.parseFailures[0].file).toBe('src/broken.ts');
    expect(output.diagnostics.parseFailures[0].category).toBe('syntax-error');
    expect(output.diagnostics.parseFailures[0].language).toBe('typescript');
    // No absolute path leak.
    expect(JSON.stringify(output)).not.toContain(tempDir);
    // SUCCESS + WARN -> exit 1.
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
