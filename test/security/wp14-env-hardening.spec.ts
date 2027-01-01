/**
 * WP1.4 Task 2 (RED) — child-process env hardening targets.
 *
 * Labels:
 * - RED-TARGET: fails now because hardened env is not applied; Task 3/4 will green it.
 *
 * Hardening definition (src/execute.ts): GIT_CONFIG_NOSYSTEM=1, GIT_ATTR_NOSYSTEM=1.
 * Approach: mock child_process and capture the env argument passed to the call.
 * This is hermetic (no real subprocess side effects) and asserts the exact boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const HARDENED_KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_ATTR_NOSYSTEM'] as const;

function assertHardenedEnv(env: unknown, label: string): void {
  expect(env, `${label}: env argument should be provided`).toBeTruthy();
  const rec = env as Record<string, string | undefined>;
  for (const key of HARDENED_KEYS) {
    expect(rec[key], `${label}: ${key} must be '1'`).toBe('1');
  }
}

describe('WP1.4 env hardening (subprocess trust boundary)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    process.env = { ...originalEnv, SENTINEL_AMBIENT: 'leak-me' };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('RED-TARGET genericCommand.ts:100-103 execFile merges HARDENED_CHILD_ENV (not PATH-only)', async () => {
    const execFileMock = vi.fn((...args: unknown[]) => {
      const cb = args[args.length - 1];
      if (typeof cb === 'function') {
        (cb as (err: null, stdout: string, stderr: string) => void)(null, '[]', '');
      }
      return {} as never;
    });

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return { ...actual, execFile: execFileMock };
    });

    const { createGenericCommandProvider } = await import('../../src/providers/genericCommand.js');

    // complexityCmd must be allowlisted (exact argv match). {cwd}/{ext}/{out} tokens
    // are substituted before the allowlist check in createGenericCommandProvider.
    const complexityCmd = 'tool analyze {ext}';
    const ext = '.cs';
    const cwd = '/tmp/wp14-generic';
    const expectedArgv = ['tool', 'analyze', ext]; // after token substitution

    const provider = createGenericCommandProvider(
      {
        language: 'csharp',
        extensions: [ext],
        complexityCmd,
        source: 'builtin',
      } as never,
      cwd,
      [expectedArgv],
    );

    expect(provider).not.toBeNull();
    await provider!.collectComplexity(cwd);

    expect(execFileMock).toHaveBeenCalled();
    const call = execFileMock.mock.calls[0] as unknown[];
    const options = call[2] as Record<string, unknown>;
    // RED: currently env is PATH-only ({ PATH: process.env.PATH ?? '' }).
    // Task 3 target: merge HARDENED_CHILD_ENV (GIT_CONFIG_NOSYSTEM/ATTR_NOSYSTEM = '1').
    assertHardenedEnv(options.env, 'genericCommand.execFile');
    expect((options.env as Record<string, string | undefined>).SENTINEL_AMBIENT).toBeUndefined();
  });

  it('RED-TARGET evidence.ts:89 execFileSync git rev-parse uses HARDENED_CHILD_ENV (not full ambient env)', async () => {
    const calls: Array<{ cmd: unknown; args: unknown; opts: unknown }> = [];

    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      return {
        ...actual,
        execFileSync: (cmd: unknown, args: unknown, opts: unknown) => {
          calls.push({ cmd, args, opts });
          // Return a fake SHA so engineIdentity() resolves cleanly.
          return 'deadbeef\n';
        },
      };
    });

    // engineIdentity() is invoked at the end of buildEvidenceOutput() (evidence.ts:1232).
    // Use a non-empty intervals map so we take the main path (empty intervals return early
    // before the evidence lineage/engineIdentity call). The temp cwd has no coverage/complexity
    // artifacts; buildEvidenceOutput handles those failures internally and still reaches the end.
    vi.resetModules();
    const mod = await import('../../src/evidence.js');
    const os = await import('node:os');
    const path = await import('node:path');
    const fs = await import('node:fs');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wp14-evidence-env-'));
    try {
      fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), 'export function a(){ return 1; }\n', 'utf8');
      // Non-empty interval for a supported file keeps us off the empty-interval early return.
      const intervals = new Map<string, { start: number; end: number }[]>([['src/a.ts', [{ start: 1, end: 1 }]]]);
      await mod.buildEvidenceOutput('HEAD', intervals, cwd, 30);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }

    const revParseCall = calls.find((c) => {
      const cmd = c.cmd as string;
      const args = c.args as string[] | undefined;
      return cmd === 'git' && Array.isArray(args) && args.includes('rev-parse') && args.includes('HEAD');
    });
    expect(revParseCall, 'expected a git rev-parse HEAD call captured from evidence engineIdentity()').toBeDefined();
    const options = (revParseCall as { opts: unknown }).opts as Record<string, unknown> | undefined;
    // RED: currently no env override is passed (inherits full process.env by default).
    // Task 4 target: pass HARDENED_CHILD_ENV (or merged env containing it).
    assertHardenedEnv(options?.env, 'evidence.git rev-parse');
  });
});
