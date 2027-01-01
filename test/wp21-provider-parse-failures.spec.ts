/// <reference types="node" />
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFileSync, rmSync, chmodSync } from 'fs';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'node:child_process';
import { pythonASTComplexityProvider } from '../src/complexity-providers/pythonASTComplexityProvider.js';
import type { ParseFailure } from '../src/parse-failures.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
const realSpawnSync = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).spawnSync;

describe('wp21 python provider parse failures', () => {
  let tmpDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmpDir = await mkdtemp(join(tmpdir(), 'wp21-py-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.mocked(spawnSync).mockImplementation(realSpawnSync);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('malformed changed .py records syntax-error failure; valid .py still measured', async () => {
    writeFileSync(join(tmpDir, 'bad.py'), 'def broken(:\n    pass\n', 'utf8');
    writeFileSync(join(tmpDir, 'good.py'), 'def good():\n    return 1\n', 'utf8');
    const failures: ParseFailure[] = [];
    const result = await pythonASTComplexityProvider.collectComplexity(
      tmpDir, undefined, new Set(['bad.py', 'good.py']), failures
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]!.file).toBe('bad.py');
    expect(failures[0]!.language).toBe('python');
    expect(failures[0]!.provider).toBe('python stdlib ast');
    expect(failures[0]!.category).toBe('syntax-error');
    expect(result.some((r) => r.method === 'good')).toBe(true);
  });

  test('missing python3 records missing-dependency', async () => {
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: readonly string[], opts?: unknown) =>
      cmd === 'python3'
        ? { status: null, error: Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }
        : realSpawnSync(cmd, args as string[], opts as never)) as never);
    writeFileSync(join(tmpDir, 'bad.py'), 'def broken(:\n    pass\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['bad.py']), failures);
    expect(failures.some((f) => f.category === 'missing-dependency')).toBe(true);
  });

  test('unreadable .py records unreadable', async (ctx) => {
    if (process.getuid?.() === 0 || process.platform === 'win32') ctx.skip('root or Windows ACLs can read chmod-000 files');
    const file = join(tmpDir, 'locked.py');
    writeFileSync(file, 'def locked():\n    return 1\n', 'utf8');
    chmodSync(file, 0o000);
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['locked.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.category).toBe('unreadable');
  });

  test('python3 non-zero exit records provider-crash', async () => {
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: readonly string[], opts?: unknown) =>
      cmd === 'python3'
        ? { status: 1, stdout: '', stderr: 'boom' }
        : realSpawnSync(cmd, args as string[], opts as never)) as never);
    writeFileSync(join(tmpDir, 'bad.py'), 'def broken(:\n    pass\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['bad.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.category).toBe('provider-crash');
  });

  test('python3 ETIMEDOUT error records timeout', async () => {
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: readonly string[], opts?: unknown) =>
      cmd === 'python3'
        ? { status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawn timeout'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' }
        : realSpawnSync(cmd, args as string[], opts as never)) as never);
    writeFileSync(join(tmpDir, 'slow.py'), 'def slow():\n    return 1\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['slow.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.category).toBe('timeout');
  });

  test('python3 signal kill without error records timeout', async () => {
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: readonly string[], opts?: unknown) =>
      cmd === 'python3'
        ? { status: null, signal: 'SIGTERM', stdout: '', stderr: '' }
        : realSpawnSync(cmd, args as string[], opts as never)) as never);
    writeFileSync(join(tmpDir, 'slow.py'), 'def slow():\n    return 1\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['slow.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.category).toBe('timeout');
  });

  test('very long malformed line yields message <= 2001 chars (S3)', async () => {
    writeFileSync(join(tmpDir, 'long.py'), 'def broken(: ' + 'a'.repeat(5000) + '\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['long.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.message.length).toBeLessThanOrEqual(2001);
  });

  test('invalid non-array envelope records provider-crash without throwing (S4)', async () => {
    vi.mocked(spawnSync).mockImplementation(((cmd: string, args: readonly string[], opts?: unknown) =>
      cmd === 'python3'
        ? { status: 0, stdout: '{"foo":1}', stderr: '' }
        : realSpawnSync(cmd, args as string[], opts as never)) as never);
    writeFileSync(join(tmpDir, 'bad.py'), 'def broken(:\n    pass\n', 'utf8');
    const failures: ParseFailure[] = [];
    await pythonASTComplexityProvider.collectComplexity(tmpDir, undefined, new Set(['bad.py']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.category).toBe('provider-crash');
  });
});

describe('wp21 csharp provider parse failures', () => {
  let tmpDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmpDir = await mkdtemp(join(tmpdir(), 'wp21-cs-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('provider throw records a structured failure instead of silent skip', async () => {
    vi.doMock('../src/complexity-providers/csharpDescriptorProvider.js', async () => {
      const actual = await vi.importActual<object>('../src/complexity-providers/csharpDescriptorProvider.js');
      return { ...actual, analyzeCsharpFile: vi.fn(async () => { throw new Error('Invalid file name: bad;path.cs'); }) };
    });
    vi.resetModules();
    const { csharpComplexityProvider: fresh } = await import('../src/complexity-providers/csharpComplexityProvider.js');
    writeFileSync(join(tmpDir, 'Class1.cs'), 'public class Class1 { public void M() {} }\n', 'utf8');
    const failures: ParseFailure[] = [];
    await fresh.collectComplexity(tmpDir, undefined, new Set(['Class1.cs']), failures);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.file).toBe('Class1.cs');
    expect(failures[0]!.language).toBe('csharp');
    expect(failures[0]!.category).toBe('unreadable');
  });
});
