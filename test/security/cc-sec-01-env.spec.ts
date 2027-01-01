/// <reference types="node" />
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, chmodSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execSync } from 'child_process';
import { execute } from '../../src/execute.js';

describe('CC-SEC-01-ENV: execute() pins GIT_CONFIG_NOSYSTEM/GIT_ATTR_NOSYSTEM', () => {
  let dir: string | undefined;
  let savedEnv: { ns: string | undefined; an: string | undefined; gs: string | undefined; gglobal: string | undefined } | undefined;

  beforeEach(() => {
    savedEnv = {
      ns: process.env.GIT_CONFIG_NOSYSTEM,
      an: process.env.GIT_ATTR_NOSYSTEM,
      gs: process.env.GIT_CONFIG_SYSTEM,
      gglobal: process.env.GIT_CONFIG_GLOBAL,
    };
  });

  afterEach(() => {
    if (savedEnv) {
      if (savedEnv.ns === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.ns;
      if (savedEnv.an === undefined) delete process.env.GIT_ATTR_NOSYSTEM;
      else process.env.GIT_ATTR_NOSYSTEM = savedEnv.an;
      if (savedEnv.gs === undefined) delete process.env.GIT_CONFIG_SYSTEM;
      else process.env.GIT_CONFIG_SYSTEM = savedEnv.gs;
      if (savedEnv.gglobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedEnv.gglobal;
      savedEnv = undefined;
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function makeFixture(): { dir: string; marker: string; sysconfig: string; repo: string } {
    const d = mkdtempSync(join(tmpdir(), 'cc-sec-01-env-'));
    const marker = join(d, 'marker');
    const script = join(d, 'conv.sh');
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\ncat "$1"\n`);
    chmodSync(script, 0o755);
    const sysconfig = join(d, 'sysconfig');
    writeFileSync(sysconfig, `[diff "marker"]\n\ttextconv = ${script}\n`);
    const repo = join(d, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, '.gitattributes'), '*.txt diff=marker\n');
    writeFileSync(join(repo, 'a.txt'), 'hello\n');
    execSync('git init', { cwd: repo, stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { cwd: repo, stdio: 'ignore' });
    execSync('git config user.name "CI"', { cwd: repo, stdio: 'ignore' });
    execSync('git add .', { cwd: repo, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: repo, stdio: 'ignore' });
    // Unstaged change so `git diff HEAD` has something to diff (triggers textconv).
    writeFileSync(join(repo, 'a.txt'), 'hello changed\n');
    return { dir: d, marker, sysconfig, repo };
  }

  test('control: driver executes when NOSYSTEM=0 (fixture is real)', () => {
    const f = makeFixture();
    dir = f.dir;
    execSync('git diff HEAD --unified=0', {
      cwd: f.repo,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_CONFIG_SYSTEM: f.sysconfig,
        GIT_CONFIG_NOSYSTEM: '0',
        GIT_ATTR_NOSYSTEM: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        HOME: f.dir,
      },
    });
    expect(existsSync(f.marker)).toBe(true);
  });

  test('execute() neutralizes system config + system gitattributes even when host env opts in', async () => {
    const f = makeFixture();
    dir = f.dir;
    process.env.GIT_CONFIG_NOSYSTEM = '0';
    process.env.GIT_ATTR_NOSYSTEM = '0';
    // Point system config at our marker driver to simulate a hostile system config.
    process.env.GIT_CONFIG_SYSTEM = f.sysconfig;
    const r = await execute('git', ['diff', 'HEAD', '--unified=0'], { cwd: f.repo });
    expect(r.exitCode).toBe(0);
    expect(existsSync(f.marker)).toBe(false); // env hardening wins over host env
  });

  test('normal git plumbing unaffected (rev-parse HEAD)', async () => {
    const f = makeFixture();
    dir = f.dir;
    const r = await execute('git', ['rev-parse', 'HEAD'], { cwd: f.repo });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });
});
