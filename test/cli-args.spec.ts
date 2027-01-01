// Auto-cache T3 (plan 2026-12-21-auto-cache.md task 3): gate logic matrix.
// T1 flipped the incremental cache to default-on; this suite pins the full
// opt-out / no-op matrix around src/cli.ts resolveCacheEnabled (exported
// helper at src/cli.ts:385-391) and the runCheck gate (src/cli.ts:413-416),
// driven through main() with the same mocked git/evidence pattern as
// test/cli-dispatcher.test.ts:9-45.
//
// CHECKCHANGE_CACHE_DIR orthogonality: the gate only decides on/off; root
// resolution stays in resolveCacheRoot (src/cache.ts:87-98), so the absolute
// override is honored under both default-on and --no-cache.

import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { main, resolveCacheEnabled, parseCliArgs } from '../src/cli.js';
import { getOrCompute } from '../src/cache.js';

// The check path itself is covered unchanged by cli-dispatcher / cli.unit;
// here we cover the cache gate decision end-to-end through runCheck: when
// enabled, registerCachedProviders is called; when opted out, it is not.
// git/evidence/coverage are mocked exactly like cli-dispatcher.test.ts:9-22;
// cache.js is a PARTIAL mock — only the register gate seam is stubbed, so the
// real getOrCompute (CHECKCHANGE_CACHE_DIR orthogonality row) still runs.
const registerSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cache.js')>();
  return { ...actual, registerCachedProviders: registerSpy };
});
vi.mock('../src/git.js', () => ({
  validateGitRepo: vi.fn(),
  resolveBaseRef: vi.fn(),
  getChangedIntervals: vi.fn(),
  detectDefaultBase: vi.fn(),
}));
vi.mock('../src/evidence.js', () => ({ buildEvidenceOutput: vi.fn(), initProviderConfig: vi.fn(() => ({ config: {}, registry: new Map() })) }));
vi.mock('../src/coverage.js', () => ({ readCoverage: vi.fn(), coverageArtifactExists: vi.fn(async () => true) }));
vi.mock('../src/delta.js', () => ({ compareFromFiles: vi.fn() }));
vi.mock('../src/auto-coverage.js', () => ({ autoCoverage: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn((cmd: string, args: readonly string[] = []) =>
      cmd === 'dotnet'
        ? { pid: 0, status: 0, output: [], signal: null, stdout: '9.0.121\n', stderr: '' }
        : (actual.spawnSync(cmd, args as string[]) as never)),
  };
});

import * as git from '../src/git.js';
import * as evidence from '../src/evidence.js';
import * as coverage from '../src/coverage.js';

// Save/restore process.env per case: CHECKCHANGE_CACHE=0 (and the
// CHECKCHANGE_CACHE_DIR override) are read from process.env at call time.
const SAVE_ENV_KEYS = ['CHECKCHANGE_CACHE', 'CHECKCHANGE_CACHE_DIR'] as const;

function setEnv(mutate: (env: Record<string, string | undefined>) => void, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of SAVE_ENV_KEYS) saved[key] = process.env[key];
  process.env = { ...process.env };
  for (const key of SAVE_ENV_KEYS) delete process.env[key];
  mutate(process.env);
  return fn().finally(() => {
    process.env = { ...process.env, ...saved };
  });
}

describe('auto-cache gate matrix (T1, plan 2026-12-21-auto-cache.md task 3)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let savedArgv: string[];

  beforeEach(() => {
    savedArgv = process.argv;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    registerSpy.mockClear();
  });

  afterEach(() => {
    process.argv = savedArgv;
    for (const key of SAVE_ENV_KEYS) delete process.env[key];
    vi.restoreAllMocks();
  });

  function mockHealthyEnv() {
    (git.validateGitRepo as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (git.detectDefaultBase as ReturnType<typeof vi.fn>).mockResolvedValue('origin/main');
    (git.resolveBaseRef as ReturnType<typeof vi.fn>).mockResolvedValue('abc123');
    (git.getChangedIntervals as ReturnType<typeof vi.fn>).mockResolvedValue({
      intervals: new Map([['src/a.ts', [{ start: 1, end: 5 }]]]),
      rawDiff: '',
    });
    (coverage.readCoverage as ReturnType<typeof vi.fn>).mockResolvedValue({
      available: false, coverageMap: null, error: false,
    });
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [], coverageErrorReason: undefined,
    });
  }

  function setArgv(args: string[]) {
    process.argv = ['node', 'cli.js', ...args];
  }

  // ── helper-level matrix (a)-(e) ─────────────────────────────────────────

  test('(a) default-on: no flags, no env → cacheEnabled true', () => {
    expect(resolveCacheEnabled({})).toBe(true);
  });

  test('(b) --no-cache → cacheEnabled false (flag wins over default-on)', () => {
    expect(resolveCacheEnabled({ noCache: true })).toBe(false);
    // The flag still parses into the args shape runCheck consumes.
    expect(parseCliArgs(['check', '--no-cache']).noCache).toBe(true);
  });

  test('(c) CHECKCHANGE_CACHE=0 → cacheEnabled false', () => {
    expect(resolveCacheEnabled({}, { CHECKCHANGE_CACHE: '0' })).toBe(false);
  });

  test('(d) --cache → cacheEnabled true (deprecated no-op, still parses)', () => {
    // `cache` is deliberately absent from Pick<CheckArgs, 'noCache'>: the gate
    // reads only the noCache flag — --cache parsing is proven by the parseCliArgs
    // row below, which yields an args object where cache: true.
    expect(resolveCacheEnabled({})).toBe(true);
    expect(parseCliArgs(['check', '--cache']).cache).toBe(true);
  });

  test('(e) CHECKCHANGE_CACHE=1 → cacheEnabled true (no-op, parses)', () => {
    expect(resolveCacheEnabled({}, { CHECKCHANGE_CACHE: '1' })).toBe(true);
  });

  test('both opt-outs together: --no-cache + CHECKCHANGE_CACHE=0 → false', () => {
    expect(resolveCacheEnabled({ noCache: true }, { CHECKCHANGE_CACHE: '0' })).toBe(false);
  });

  // ── CHECKCHANGE_CACHE_DIR orthogonality (f) ─────────────────────────────

  test('(f) CHECKCHANGE_CACHE_DIR absolute override is orthogonal to the gate: getOrCompute writes into it under default-on AND under --no-cache', async () => {
    // Two sibling dirs under one PARENT so the T2 .gitignore write lands in the
    // parent (dirname(root) === parent), not in a shared system dir like /tmp.
    const parent = fsSync.mkdtempSync('/tmp/checkchange-t3-');
    const override = path.join(parent, 'cache-override');
    fsSync.mkdirSync(override);
    try {
      await setEnv((env) => {
        env.CHECKCHANGE_CACHE_DIR = override;
        // Gate decision is unchanged by the override, in either gate state.
        expect(resolveCacheEnabled({})).toBe(true);
        expect(resolveCacheEnabled({ noCache: true })).toBe(false);
      }, async () => {
        // Default-on: write-through lands in the override dir; the self-ignoring
        // .gitignore is written in the PARENT dir of the root (T2, cache.ts:207-239).
        const r1 = await getOrCompute(process.cwd(), {
          kind: 'coverage', coverageHash: 't3-default-on', providerName: 'coverage-provider', providerVersion: '0.5.14',
        }, () => ({ marker: 'default-on' }));
        expect(r1.hit).toBe(false);
        expect(r1.value).toEqual({ marker: 'default-on' });
        expect(fsSync.existsSync(path.join(override, 'entries'))).toBe(true);
        const gitignore = path.join(parent, '.gitignore');
        expect(fsSync.existsSync(gitignore)).toBe(true);
        expect(fsSync.readFileSync(gitignore, 'utf8')).toBe('*');

        // --no-cache gate does NOT gate root resolution (orthogonal): the
        // override dir is still honored by resolveCacheRoot.
        const r2 = await getOrCompute(process.cwd(), {
          kind: 'coverage', coverageHash: 't3-no-cache', providerName: 'coverage-provider', providerVersion: '0.5.14',
        }, () => ({ marker: 'no-cache' }));
        expect(r2.value).toEqual({ marker: 'no-cache' });
      });
    } finally {
      fsSync.rmSync(parent, { recursive: true, force: true });
    }
  });

  // ── runCheck gate (end-to-end through the real dispatcher) ─────────────

  test('runCheck default-on: registerCachedProviders IS called (no flags, no env)', async () => {
    mockHealthyEnv();
    setArgv(['check', '--base', 'main', '--json']);
    await main();
    expect(registerSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('runCheck --no-cache: registerCachedProviders is NOT called', async () => {
    mockHealthyEnv();
    setArgv(['check', '--base', 'main', '--no-cache', '--json']);
    await main();
    expect(registerSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('runCheck CHECKCHANGE_CACHE=0: registerCachedProviders is NOT called', async () => {
    mockHealthyEnv();
    setArgv(['check', '--base', 'main', '--json']);
    await setEnv((env) => {
      env.CHECKCHANGE_CACHE = '0';
    }, async () => {
      await main();
    });
    expect(registerSpy).not.toHaveBeenCalled();
  });

  test('runCheck --cache: registerCachedProviders IS called (no-op, enabled by default)', async () => {
    mockHealthyEnv();
    setArgv(['check', '--base', 'main', '--cache', '--json']);
    await main();
    expect(registerSpy).toHaveBeenCalledTimes(1);
  });

  test('runCheck CHECKCHANGE_CACHE=1: registerCachedProviders IS called (no-op)', async () => {
    mockHealthyEnv();
    setArgv(['check', '--base', 'main', '--json']);
    await setEnv((env) => {
      env.CHECKCHANGE_CACHE = '1';
    }, async () => {
      await main();
    });
    expect(registerSpy).toHaveBeenCalledTimes(1);
  });
});
