/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { parsePythonFileMethods } from '../../src/complexity-providers/pythonDescriptorProvider.js';
import { pythonASTComplexityProvider } from '../../src/complexity-providers/pythonASTComplexityProvider.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawnSync } from 'child_process';

const hasPython3 = spawnSync('python3', ['--version']).status === 0;

// Hermetic CC-PY-03: Python filename with a space (non-ASCII-safe).
// pythonDescriptorProvider.ts:23 uses /^[a-zA-Z0-9._/-]+$/ and throws on invalid names.
// pythonASTComplexityProvider.ts:48 silently filters invalid names out.
// Defect present = test passes asserting throw + silent filter.
describe('cc-py-03 filename space/non-ascii handling (hermetic)', () => {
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

  test('descriptor throws and AST provider silently filters for space in filename (defect manifests)', async (ctx) => {
    if (!hasPython3) { ctx.skip(); return; }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-py-03-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    // Filename with a space — rejected by isValidFileName regex in both providers.
    const badName = path.join(tempDir, 'src', 'my file.py');
    const py = [
      'def hello(x):',
      '    if x:',
      '        return 1',
      '    return 0',
      '',
    ].join('\n');
    await fs.writeFile(badName, py);

    // 1) Descriptor provider throws (documented defect behavior).
    await expect(parsePythonFileMethods(badName)).rejects.toThrow(/Invalid file name/);

    // 2) AST provider silently filters the file out (no results, no error).
    // collectComplexity walks cwd; set up a git repo so changedFiles filtering works in CLI context.
    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });
    execSync('git add .', { stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { stdio: 'ignore' });
    // Modify to create diff.
    await fs.writeFile(badName, py + '# touch\n');

    const astResults = await pythonASTComplexityProvider.collectComplexity(tempDir);
    const names = astResults.map((r) => r.method);
    // DEFECT MANIFESTS: silently filtered — no "hello" returned for the spaced filename.
    expect(names).not.toContain('hello');
    expect(astResults.filter((r) => r.file.includes('my file'))).toHaveLength(0);

    // 3) CLI path: the spaced .py file is in diff but produces no changedFunctions (silently dropped).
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
    const fns = (output.changedFunctions ?? []).filter((f: any) => String(f.file).includes('my file'));
    // DEFECT MANIFESTS: no functions reported for the spaced filename.
    expect(fns).toHaveLength(0);
    expect([0, 1, undefined]).toContain(exitSpy.mock.calls[0]?.[0]);
  });
});
