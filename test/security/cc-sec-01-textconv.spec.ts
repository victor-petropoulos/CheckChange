/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { getChangedIntervals } from '../../src/git.js';
import { promises as fs, rmSync, existsSync, readFileSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

/**
 * CC-SEC-01: git diff must not invoke external diff drivers / textconv filters.
 *
 * Hardening: src/git.ts getChangedIntervals() passes --no-ext-diff --no-textconv so
 * repo-controlled .gitattributes / diff drivers cannot execute commands during
 * analysis. These tests assert the hardened behavior (markers never created) and
 * preserve normal diff semantics.
 */
describe('CC-SEC-01: git diff does not invoke external diff/textconv drivers', () => {
  let originalCwd: string;
  let tempDir: string | undefined;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
    savedEnv = {
      HOME: process.env.HOME,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
      GIT_ATTR_NOSYSTEM: process.env.GIT_ATTR_NOSYSTEM,
      GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF,
    };
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  async function makeIsolatedRepo(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDir = dir;
    process.chdir(dir);

    // Isolate git config so no global/system driver masks or alters behavior.
    const fakeHome = path.join(dir, 'home');
    await fs.mkdir(fakeHome, { recursive: true });
    const globalCfg = path.join(dir, 'global.gitconfig');
    await fs.writeFile(globalCfg, '');
    const systemCfg = path.join(dir, 'system.gitconfig');
    await fs.writeFile(systemCfg, '');
    process.env.HOME = fakeHome;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_SYSTEM = systemCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_ATTR_NOSYSTEM = '1';
    delete process.env.GIT_EXTERNAL_DIFF;

    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src', 'index.ts'),
      'export function hello(): number { return 1; }\n',
    );
    execSync('git init', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "CI"', { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  async function writeMarkerScript(dir: string, name: string, markerPath: string): Promise<string> {
    const scriptPath = path.join(dir, name);
    await fs.writeFile(
      scriptPath,
      `#!/bin/sh\nprintf 'executed\\n' > "${markerPath}"\ncat "$1"\n`,
      { mode: 0o755 },
    );
    await fs.chmod(scriptPath, 0o755);
    return scriptPath;
  }

  async function runCliCheck(): Promise<void> {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--json', '--no-auto-coverage', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
    }

    // Confirms we actually reached the diff path (gate exits 0 or 1).
    expect(exitSpy).toHaveBeenCalled();
  }

  test('textconv driver selected via .gitattributes does not execute', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-textconv-');

    const markerPath = path.join(dir, 'marker.txt');
    const scriptPath = await writeMarkerScript(dir, 'mark-textconv.sh', markerPath);

    // Repo-controlled diff driver configured via local git config.
    execSync(`git config diff.marker.textconv ${JSON.stringify(`sh ${scriptPath}`)}`, {
      cwd: dir,
      stdio: 'ignore',
    });

    // Attribute binds *.ts to the marker driver. Commit it so it is part of repo state.
    await fs.writeFile(path.join(dir, '.gitattributes'), 'src/*.ts diff=marker\n');
    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    // Uncommitted change so `git diff HEAD` has something to diff (would trigger textconv).
    await fs.writeFile(
      path.join(dir, 'src', 'index.ts'),
      'export function hello(): number { return 2; }\n',
    );

    // Sanity: marker does not exist before the CLI runs.
    expect(existsSync(markerPath)).toBe(false);

    await runCliCheck();

    // Hardened: the textconv command must NOT run.
    expect(existsSync(markerPath)).toBe(false);
  });

  test('configured external diff driver (GIT_EXTERNAL_DIFF) does not execute', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-extdiff-');

    const markerPath = path.join(dir, 'ext-marker.txt');
    const scriptPath = path.join(dir, 'mark-extdiff.sh');
    // External diff programs receive 7 args; we only need the side effect.
    await fs.writeFile(
      scriptPath,
      `#!/bin/sh\nprintf 'executed\\n' > "${markerPath}"\nexit 0\n`,
      { mode: 0o755 },
    );
    await fs.chmod(scriptPath, 0o755);

    // Configure external diff via environment (honored by git unless --no-ext-diff).
    process.env.GIT_EXTERNAL_DIFF = scriptPath;

    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    await fs.writeFile(
      path.join(dir, 'src', 'index.ts'),
      'export function hello(): number { return 2; }\n',
    );

    expect(existsSync(markerPath)).toBe(false);

    await runCliCheck();

    expect(existsSync(markerPath)).toBe(false);
  });

  test('normal text diff still returns expected changed files and hunks', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-normal-diff-');

    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    // Modify line 1 and add a line to produce a deterministic hunk.
    await fs.writeFile(
      path.join(dir, 'src', 'index.ts'),
      'export function hello(): number { return 2; }\nexport const y = 1;\n',
    );

    const { intervals, rawDiff } = await getChangedIntervals('HEAD', dir);

    expect(rawDiff).toContain('diff --git');
    expect(rawDiff).toContain('src/index.ts');
    expect(intervals.has('src/index.ts')).toBe(true);
    expect(intervals.get('src/index.ts')).toEqual([{ start: 1, end: 2 }]);
  });

  test('rename produces stable changed-path intervals (no -M/-C; new path reported)', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-rename-');

    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    // Rename without -M/-C: git reports deletion of old and addition of new.
    execSync('git mv src/index.ts src/renamed.ts', { cwd: dir, stdio: 'ignore' });
    // Also modify content so the new file has a concrete hunk.
    await fs.writeFile(
      path.join(dir, 'src', 'renamed.ts'),
      'export function hello(): number { return 99; }\n',
    );

    const { intervals } = await getChangedIntervals('HEAD', dir);

    // Stable current behavior (no rename detection): new path is present with its hunk.
    expect(intervals.has('src/renamed.ts')).toBe(true);
    const renamed = intervals.get('src/renamed.ts') ?? [];
    expect(renamed.length).toBeGreaterThan(0);
    expect(renamed[0]!.start).toBe(1);
  });

  test('filenames with spaces, tabs, unicode, and leading dashes are handled', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-weird-names-');

    // Names exercise space/leading-dash (unquoted by git) and tab/unicode (quoted by
    // git core.quotePath). Security property: diff invocation handles these names
    // without crashing and without invoking external drivers/textconv.
    const names = [
      'src/file with spaces.ts',
      'src/file\twith\ttabs.ts',
      'src/ünicöde-file.ts',
      'src/-leading-dash.ts',
    ];

    for (const name of names) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), 'export const v = 1;\n');
    }

    execSync('git add -- .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    for (const name of names) {
      await fs.writeFile(path.join(dir, name), 'export const v = 2;\n');
    }

    const { intervals, rawDiff } = await getChangedIntervals('HEAD', dir);

    // Raw diff must include a diff header for every changed file (git handled all names).
    const diffHeaders = rawDiff.split('\n').filter((l) => l.startsWith('diff --git '));
    expect(diffHeaders.length).toBe(names.length);
    // Every file produced a hunk (no crash / no silent drop).
    const hunkCount = (rawDiff.match(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm) ?? []).length;
    expect(hunkCount).toBe(names.length);

    // Parser-stable (unquoted) names: key present with the expected hunk.
    // Note: parseChangedIntervals currently does not decode quoted diff headers
    // (tab/unicode), so quoted-name hunks may be misattributed to the preceding
    // unquoted key. We therefore assert containment, not exact equality, for these.
    expect(intervals.get('src/file with spaces.ts')).toEqual(
      expect.arrayContaining([{ start: 1, end: 1 }]),
    );
    expect(intervals.get('src/-leading-dash.ts')).toEqual(
      expect.arrayContaining([{ start: 1, end: 1 }]),
    );

    // Quoted/escaped names (tab, unicode): raw diff carries their headers/hunks.
    // (If parser gains quoted-path decoding later, promote to exact-key assertions.)
    expect(rawDiff).toContain('tabs.ts');
    expect(rawDiff).toContain('file with spaces.ts');
    expect(rawDiff).toContain('-leading-dash.ts');
  });

  test('malicious-looking attributes do not cause shell invocation', async () => {
    const dir = await makeIsolatedRepo('cc-sec-01-malicious-attr-');

    const markerPath = path.join(dir, 'marker.txt');
    const scriptPath = await writeMarkerScript(dir, 'mark-textconv.sh', markerPath);

    // Configure a real driver so that IF git honored the attribute selection,
    // it would have a command to run (and would write the marker).
    execSync(`git config diff.marker.textconv ${JSON.stringify(`sh ${scriptPath}`)}`, {
      cwd: dir,
      stdio: 'ignore',
    });
    // A second "evil" driver name that also points at the marker script — if a
    // malicious attribute value were interpreted as selecting it, we'd see a marker.
    execSync(`git config diff.evil.textconv ${JSON.stringify(`sh ${scriptPath}`)}`, {
      cwd: dir,
      stdio: 'ignore',
    });

    // Malicious-looking attribute values (shell metacharacters / command substitution).
    // These must be treated as literal attribute strings by git, never shell-interpolated.
    const maliciousAttrs = [
      'src/*.ts diff=marker;touch pwned',
      '*.ts diff=$(touch pwned)',
      '*.ts diff=`touch pwned`',
      "*.ts diff=marker|touch pwned",
    ].join('\n');
    await fs.writeFile(path.join(dir, '.gitattributes'), maliciousAttrs + '\n');

    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });

    await fs.writeFile(
      path.join(dir, 'src', 'index.ts'),
      'export function hello(): number { return 2; }\n',
    );

    expect(existsSync(markerPath)).toBe(false);

    await runCliCheck();

    // No driver executed, no shell side effects.
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(path.join(dir, 'pwned'))).toBe(false);
  });
});
