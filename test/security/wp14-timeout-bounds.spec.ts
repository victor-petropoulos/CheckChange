/**
 * WP1.4 Task 2 (RED) — subprocess output-bound hardening targets.
 *
 * Labels:
 * - RED-TARGET: fails now because maxBuffer bound is missing; Task 3/5 will add it.
 * - REGRESSION-LOCK: documents current bounded/timeout behavior (may pass now).
 *
 * Known gap (documented, NOT asserted as red): auto-coverage.ts:103 spawnSync has
 * no maxBuffer by design (test-framework output can be large). Plan task 5 rejected
 * adding maxBuffer there. We lock timeout behavior instead.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('WP1.4 timeout/output bounds (subprocess trust boundary)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('RED-TARGET coverage.ts:90 python coverage conversion spawnSync uses maxBuffer 100_000_000', async () => {
    const spawnSyncMock = vi.fn(() => ({
      status: 1,
      stdout: '',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    }));

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });

    const cwd = makeTempDir('wp14-cov-');
    try {
      // A minimal coverage.xml triggers the python-coverage conversion branch,
      // which calls spawnSync('coverage', ['json', ...]) at coverage.ts:90.
      fs.writeFileSync(path.join(cwd, 'coverage.xml'), '<coverage></coverage>', 'utf8');

      const { readCoverage } = await import('../../src/coverage.js');
      await readCoverage(cwd);

      expect(spawnSyncMock).toHaveBeenCalled();
      const conversionCall = spawnSyncMock.mock.calls.find((call) => {
        const args = (call as unknown[])[1] as string[] | undefined;
        return Array.isArray(args) && args.includes('json');
      });
      expect(conversionCall).toBeDefined();
      const options = (conversionCall as unknown[])[2] as Record<string, unknown>;
      // RED: currently unbounded (maxBuffer undefined). Task 3 target: 100_000_000.
      expect(options.maxBuffer).toBe(100_000_000);
      // Timeout should remain bounded (existing behavior).
      expect(options.timeout).toBe(30_000);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('RED-TARGET runner-detection.ts:150 version probe spawnSync uses maxBuffer 1_000_000', async () => {
    const spawnSyncMock = vi.fn(() => ({
      status: 0,
      stdout: '1.0.0\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    }));

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });

    const cwd = makeTempDir('wp14-runner-');
    try {
      // Source file presence is required for provider selection.
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'src', 'foo.ts'), 'export const x = 1;\n', 'utf8');

      const { deriveRegistry } = await import('../../src/providers/config.js');
      const { resolveRunner } = await import('../../src/providers/runner-detection.js');

      const registry = deriveRegistry({
        version: 1,
        providers: [{
          language: 'typescript',
          extensions: ['.ts'],
          testRunners: [{
            name: 'fake-runner',
            configFiles: [],
            binaryProbes: ['fake-runner --version-probe'],
            command: ['fake-runner', 'run'],
            artifact: 'coverage/coverage-final.json',
          }],
        }],
      }, 'builtin');

      resolveRunner(cwd, registry);

      expect(spawnSyncMock).toHaveBeenCalled();
      const probeCall = spawnSyncMock.mock.calls[0] as unknown[];
      expect(probeCall[0]).toBe('fake-runner');
      expect(probeCall[1]).toEqual(['--version-probe', '--version']);
      const options = probeCall[2] as Record<string, unknown>;
      // RED: currently unbounded (maxBuffer undefined). Task 5 target: 1_000_000.
      expect(options.maxBuffer).toBe(1_000_000);
      expect(options.timeout).toBe(10_000);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('RED-TARGET csharpDescriptorProvider.ts:272 dotnet --version probe uses maxBuffer 1_000_000', async () => {
    const spawnSyncMock = vi.fn(() => ({
      status: 0,
      stdout: '8.0.100\n',
      stderr: '',
      pid: 0,
      output: [],
      signal: null,
    }));

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });

    const { probeDotnetSdk } = await import('../../src/complexity-providers/csharpDescriptorProvider.js');
    probeDotnetSdk();

    expect(spawnSyncMock).toHaveBeenCalled();
    const call = spawnSyncMock.mock.calls[0] as unknown[];
    expect(call[0]).toBe('dotnet');
    expect(call[1]).toEqual(['--version']);
    const options = call[2] as Record<string, unknown>;
    // RED: currently unbounded (maxBuffer undefined). Task 5 target: 1_000_000.
    expect(options.maxBuffer).toBe(1_000_000);
    expect(options.timeout).toBe(10_000);
  });

  it('RED-TARGET csharpDescriptorProvider.ts:361 rich vehicle spawn uses maxBuffer 10_000_000', async () => {
    const spawnSyncMock = vi.fn((cmd: string, args: string[]) => {
      // Probe call (dotnet --version) — succeed so rich path is attempted.
      if (cmd === 'dotnet' && Array.isArray(args) && args[0] === '--version') {
        return { status: 0, stdout: '8.0.100\n', stderr: '', pid: 0, output: [], signal: null };
      }
      // Vehicle call — return a valid-shaped payload so the call completes.
      return {
        status: 0,
        stdout: JSON.stringify({ methods: [] }),
        stderr: '',
        pid: 0,
        output: [],
        signal: null,
      };
    });

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });

    // Mock coverage locator to return a fake cobertura path so the rich path proceeds
    // to the vehicle spawn (otherwise it degrades before spawn).
    vi.doMock('../../src/coverage.js', async () => {
      const actual = await vi.importActual<typeof import('../../src/coverage.js')>('../../src/coverage.js');
      return { ...actual, scanCoberturaUnderTestResults: vi.fn(() => '/tmp/fake-coverage.cobertura.xml') };
    });

    const cwd = makeTempDir('wp14-csharp-');
    try {
      const targetFile = path.join(cwd, 'Calculator.cs');
      fs.writeFileSync(targetFile, 'class C { void M() {} }', 'utf8');
      // Also place a cobertura file so findCobertura's direct path check can work.
      fs.writeFileSync(path.join(cwd, 'coverage.cobertura.xml'), '<coverage/>', 'utf8');

      const { runRichSdkAnalysis } = await import('../../src/complexity-providers/csharpDescriptorProvider.js');
      await runRichSdkAnalysis(targetFile);

      const vehicleCall = spawnSyncMock.mock.calls.find((call) => {
        const args = (call as unknown[])[1] as string[] | undefined;
        return Array.isArray(args) && args.includes('analyze');
      });
      expect(vehicleCall).toBeDefined();
      const options = (vehicleCall as unknown[])[2] as Record<string, unknown>;
      // RED: currently unbounded (maxBuffer undefined). Task 5 target: 10_000_000.
      expect(options.maxBuffer).toBe(10_000_000);
      expect(options.timeout).toBe(10_000);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('REGRESSION-LOCK prepare.ts install action already bounds execFile maxBuffer at 10_000_000 and timeout 60_000', async () => {
    const execFileMock = vi.fn((...args: unknown[]) => {
      // execFile signature: (cmd, args, opts, cb)
      const cb = args[args.length - 1];
      if (typeof cb === 'function') {
        (cb as (err: null, stdout: string, stderr: string) => void)(null, '', '');
      }
      return {} as never;
    });

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, execFile: execFileMock };
    });

    const cwd = makeTempDir('wp14-prepare-');
    try {
      const { executeInstallPlan } = await import('../../src/providers/prepare.js');
      await executeInstallPlan(
        [{
          language: 'javascript',
          actions: [{
            kind: 'install-lockfile',
            command: ['npm', 'install', '-D', 'vitest'],
            packages: ['vitest'],
            description: 'install vitest',
          }],
          configUpdates: {},
        }],
        { cwd, dryRun: false, json: false, yes: true },
      );

      expect(execFileMock).toHaveBeenCalled();
      const call = execFileMock.mock.calls[0] as unknown[];
      const options = call[2] as Record<string, unknown>;
      // Control (already bounded) — should PASS now.
      expect(options.maxBuffer).toBe(10_000_000);
      expect(options.timeout).toBe(60_000);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('REGRESSION-LOCK auto-coverage.ts:103 enforces COV_TIMEOUT 120s and reports timeout (no maxBuffer by design)', async () => {
    const spawnSyncMock = vi.fn(() => ({
      status: null,
      stdout: '',
      stderr: '',
      pid: 123,
      output: [],
      signal: 'SIGTERM',
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    }));

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, spawnSync: spawnSyncMock };
    });

    const cwd = makeTempDir('wp14-autocov-');
    try {
      // Minimal TS project so runner detection can resolve vitest.
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
        name: 'tmp', devDependencies: { vitest: '^1.0.0' },
      }), 'utf8');
      fs.writeFileSync(path.join(cwd, 'vitest.config.ts'), 'export default {}', 'utf8');
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');

      const { autoCoverage } = await import('../../src/auto-coverage.js');
      const result = autoCoverage(cwd);

      expect(spawnSyncMock).toHaveBeenCalled();
      const options = (spawnSyncMock.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
      // Timeout is bounded (documented behavior) — PASS now.
      expect(options.timeout).toBe(120_000);
      // Known gap: no maxBuffer (by design) — assert it is absent/undefined so the gap stays visible.
      expect(options.maxBuffer).toBeUndefined();
      // Timeout is reported as a hint, not a throw.
      expect(result.generatedPaths).toEqual([]);
      expect(result.hint).toContain('timed out after 120s');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
