/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

// CC-EVID-01: two Istanbul coverage artifacts with distinct statements on the
// same start line and different hit counts. Correct merge identity is the full
// start/end line-column span (istanbul-lib-coverage@3.2.2 keyFromLoc), so two
// distinct statements on the same line must both survive and hit counts must not
// collapse by line. This regression asserts the corrected behavior: the uncovered
// statement remains visible and the gate stays WARN (no false PASS).
describe('cc-evid-01-statement-collision (hermetic, in-process)', () => {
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

  function istanbulFor(filePath: string, statementId: string, startCol: number, endCol: number, hits: number) {
    // Single function foo() spanning lines 1-3; one statement on line 2.
    // Distinct statementId / column span => distinct statement, but SAME startLine (2).
    return {
      [filePath]: {
        path: filePath,
        statementMap: {
          [statementId]: { start: { line: 2, column: startCol }, end: { line: 2, column: endCol } },
        },
        fnMap: {
          '0': {
            name: 'foo',
            decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 16 } },
            loc: { start: { line: 1, column: 0 }, end: { line: 3, column: 1 } },
            line: 1,
          },
        },
        branchMap: {},
        s: { [statementId]: hits },
        f: { '0': hits },
        b: {},
      },
    };
  }

  async function runCheck(): Promise<{ output: any; exitCode: number | undefined }> {
    vi.restoreAllMocks();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const originalArgv = process.argv;
    try {
      // --crap-threshold 1 makes any uncovered CC>=1 function WARN (crap >= 2 > 1).
      // --no-auto-coverage prevents implicit coverage generation noise.
      process.argv = ['node', 'cli.js', 'check', '--base', 'HEAD', '--json', '--no-auto-coverage', '--crap-threshold', '1'];
      await main();
    } finally {
      process.argv = originalArgv;
    }
    expect(logSpy).toHaveBeenCalled();
    const output = JSON.parse(logSpy.mock.calls[0][0] as string);
    const exitCode = exitSpy.mock.calls[0]?.[0] as number | undefined;
    void errSpy;
    return { output, exitCode };
  }

  test('two artifacts with distinct same-line statements keep both statements and preserve WARN (no false PASS)', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-evid-01-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    const srcPath = path.join(tempDir, 'src', 'index.ts');
    await fs.writeFile(srcPath, 'export function foo(): number {\n  return 1;\n}\n');
    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });
    execSync('git add .', { stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { stdio: 'ignore' });

    // Uncommitted change so git diff HEAD yields a supported interval.
    await fs.writeFile(srcPath, 'export function foo(): number {\n  return 2;\n}\n');

    // Control: ONLY the uncovered artifact present -> gate WARN (line 2 is uncovered).
    const uncovered = istanbulFor(srcPath, 's0', 2, 10, 0);
    await fs.writeFile(path.join(tempDir, 'coverage.json'), JSON.stringify(uncovered));

    const control = await runCheck();
    expect(control.output.analysisStatus).toBe('SUCCESS');
    // The uncovered statement on the changed function's line makes coverage < 100% -> WARN.
    expect(control.output.gate).toBe('WARN');
    expect(control.output.changedFunctions.length).toBeGreaterThan(0);
    expect(control.exitCode).toBe(1);

    // Regression: add a SECOND artifact with a DISTINCT statement on the SAME
    // start line but hits=1 (covered). Both coverage.json and
    // coverage/coverage-final.json are auto-detected and merged (scan order).
    // Corrected behavior: statements are distinct by full span, so the uncovered
    // statement survives and the gate remains WARN (no false PASS).
    await fs.mkdir(path.join(tempDir, 'coverage'), { recursive: true });
    const coveredDifferentStmtSameLine = istanbulFor(srcPath, 's9', 5, 12, 1);
    await fs.writeFile(
      path.join(tempDir, 'coverage', 'coverage-final.json'),
      JSON.stringify(coveredDifferentStmtSameLine)
    );
    // keep coverage.json (uncovered, hits 0) in place as the other artifact

    const merged = await runCheck();
    expect(merged.output.analysisStatus).toBe('SUCCESS');
    expect(merged.output.gate).toBe('WARN');
    expect(merged.output.changedFunctions.length).toBeGreaterThan(0);
    const fn = merged.output.changedFunctions[0];
    // CLI reports percent as `coverage` (0-100); accept either field name defensively.
    const covPct = fn.coverage ?? fn.lineCoverage;
    expect(covPct).toBeLessThan(100);
    expect(merged.exitCode).toBe(1);
  });
});
