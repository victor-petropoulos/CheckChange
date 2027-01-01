/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync, spawnSync } from 'child_process';

const hasPython3 = spawnSync('python3', ['--version']).status === 0;

// Hermetic CC-PY-01 (dynamic closure check): Python class method + LCOV coverage.
// Python AST complexity emits bare method name (render) while descriptor emits
// class-qualified key (Widget.render). attribution.ts:183-190 adds an unqualified
// alias so lookup can resolve. This test records whether the bridge closes the case.
describe('cc-py-01 alias bridge (hermetic, in-process)', () => {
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

  test('class method coverage attributed via alias bridge (dynamic outcome)', async (ctx) => {
    if (!hasPython3) { ctx.skip(); return; }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-py-01-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    // Class method: AST provider emits method "render" (bare). Descriptor emits
    // containerName "Widget", functionName "render" => qualified key Widget.render:N.
    const py = [
      'class Widget:',
      '    def render(self, flag):',
      '        if flag:',
      '            return 1',
      '        return 2',
      '',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, 'src', 'widget.py'), py);

    execSync('git init', { stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { stdio: 'ignore' });
    execSync('git config user.name "CI"', { stdio: 'ignore' });
    execSync('git add .', { stdio: 'ignore' });
    execSync('git commit -m "initial commit"', { stdio: 'ignore' });

    // Change the method so it appears in diff (supported .py interval).
    const py2 = [
      'class Widget:',
      '    def render(self, flag):',
      '        if flag:',
      '            return 10',
      '        return 20',
      '',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, 'src', 'widget.py'), py2);

    // LCOV covering the render method body lines (lines 2-5 in the file).
    // TN omitted; SF uses relative path as emitted by provider.
    const lcov = [
      'TN:',
      'SF:src/widget.py',
      'DA:1,1',
      'DA:2,1',
      'DA:3,1',
      'DA:4,1',
      'DA:5,0',
      'LF:5',
      'LH:4',
      'end_of_record',
      '',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, 'lcov.info'), lcov);

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--coverage-file', 'lcov.info', '--json', '--no-auto-coverage', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
    }

    const jsonCall = logSpy.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('{'));
    expect(jsonCall).toBeDefined();
    const output = JSON.parse(jsonCall as string);
    const fns = output.changedFunctions ?? [];
    const render = fns.find((f: any) => (f.method === 'render' || f.name === 'render') && String(f.file).endsWith('widget.py'));

    // Dynamic closure check: record actual outcome.
    // Bridge closes case when alias resolves bare name -> descriptor and coverage is attributed.
    const coverageVal = render?.coveragePercent ?? render?.coverage ?? null;
    const bridgeClosesCase = render != null && coverageVal !== null && coverageVal !== undefined;
    // Persist outcome for register (test artifact evidence).
    const outcome = {
      defect: 'CC-PY-01',
      bridgeClosesCase,
      observed: render ? { method: render.method ?? render.name, file: render.file, coverage: coverageVal, coverageKind: render.coverageKind, crap: render.crap } : null,
    };
    const outcomePath = path.join(originalCwd, '.opencode/scratch/wp02-defect-corpus/cc-py-01-outcome.json');
    await fs.mkdir(path.dirname(outcomePath), { recursive: true });
    await fs.writeFile(outcomePath, JSON.stringify(outcome, null, 2));

    // Assert the observed reality (dynamic outcome recorded above).
    // Per current code (attribution.ts:183-190 alias bridge) this SHOULD close the case.
    expect(render).toBeDefined();
    expect(bridgeClosesCase).toBe(true);
    expect(coverageVal).not.toBeNull();
    // Exit code not asserted as 0/1 since gate depends on thresholds; attribution is the subject.
  });
});
