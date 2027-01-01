/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawnSync } from 'child_process';

const hasPython3 = spawnSync('python3', ['--version']).status === 0;

// Hermetic CC-PY-02: outer function with nested function containing decisions.
// pythonASTComplexityProvider.ts uses ast.walk over the whole outer node, so
// decisions inside a nested def inflate the outer function's CC.
// Defect present = test passes asserting inflated CC.
describe('cc-py-02 nested function inflates outer CC (hermetic, in-process)', () => {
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

  test('outer CC is inflated by nested function decisions (defect manifests)', async (ctx) => {
    if (!hasPython3) { ctx.skip(); return; }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-py-02-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    // outer has no decisions of its own (base CC 1), but contains nested() with
    // two ifs + a for = +3 decisions. ast.walk counts them into outer.
    const py = [
      'def outer(x):',
      '    def nested(y):',
      '        if y > 0:',
      '            return 1',
      '        if y < 0:',
      '            return -1',
      '        for i in range(y):',
      '            pass',
      '        return 0',
      '    return nested(x)',
      '',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, 'src', 'mod.py'), py);

    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });
    execSync('git add .', { stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { stdio: 'ignore' });

    // Modify inside outer() so the diff interval intersects the function.
    const py2 = py.replace('return nested(x)', 'return nested(x + 0)');
    await fs.writeFile(path.join(tempDir, 'src', 'mod.py'), py2);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--json', '--no-auto-coverage', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
    }

    const jsonCall = logSpy.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('{'));
    expect(jsonCall).toBeDefined();
    const output = JSON.parse(jsonCall as string);
    const fns = output.changedFunctions ?? [];
    const outer = fns.find((f: any) => (f.method === 'outer' || f.name === 'outer') && String(f.file).endsWith('mod.py'));
    const nested = fns.find((f: any) => (f.method === 'nested' || f.name === 'nested') && String(f.file).endsWith('mod.py'));

    expect(outer).toBeDefined();
    // Only outer was touched by the diff; nested may not be reported as changed.
    // Correct CC would be 1 for outer (no decisions of its own). Nested has 2 ifs + 1 for = CC 4.
    // DEFECT MANIFESTS: outer CC is inflated by nested decisions (ast.walk counts nested body).
    expect(outer.cc).toBeGreaterThan(1);
    expect(outer.cc).toBeGreaterThanOrEqual(4); // includes nested decisions (1 base + 2 if + 1 for)
    // Nested, if present, should have its own CC of 4 (computed straight-line for static analysis).
    const nestedCcOk = nested ? nested.cc === 4 : true;
    expect(nestedCcOk).toBe(true);
  });
});
