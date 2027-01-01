/// <reference types="node" />
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../../src/cli.js';
import { promises as fs, mkdtempSync, rmSync, existsSync, readdirSync, symlinkSync, realpathSync, chmodSync, mkdirSync, writeFileSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

describe('CC-SEC-02: default cache root containment (defect-fixed)', () => {
  let originalCwd: string;
  let tempDir: string | undefined;
  let outsideDir: string | undefined;
  let savedCacheDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
    savedCacheDir = process.env.CHECKCHANGE_CACHE_DIR;
    delete process.env.CHECKCHANGE_CACHE_DIR;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    if (savedCacheDir === undefined) delete process.env.CHECKCHANGE_CACHE_DIR;
    else process.env.CHECKCHANGE_CACHE_DIR = savedCacheDir;
    if (tempDir !== undefined) {
      try {
        // restore permissions in case a test chmod'd to 000
        chmodSync(path.join(tempDir, '.checkchange'), 0o755);
      } catch {
        // ignore
      }
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    if (outsideDir !== undefined) {
      rmSync(outsideDir, { recursive: true, force: true });
      outsideDir = undefined;
    }
  });

  async function makeRepo(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-repo-'));
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function hello(): number { return 1; }\n');
    execSync('git init', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "ci@example.com"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "CI"', { cwd: dir, stdio: 'ignore' });
    execSync('git add .', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -m "initial"', { cwd: dir, stdio: 'ignore' });
    writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function hello(): number { return 2; }\n');
    return dir;
  }

  function countFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) out.push(p);
      }
    };
    if (existsSync(dir)) walk(dir);
    return out;
  }

  async function runCheck(): Promise<ReturnType<typeof vi.spyOn>> {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--json', '--no-auto-coverage', '--verbose', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
    }
    return exitSpy;
  }

  function stderrText(): string {
    return (console.error as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c.join(' ')).join('\n');
  }

  test('.checkchange symlink outside repo: no writes outside; cache disabled with visible warning', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    symlinkSync(outsideDir, path.join(tempDir, '.checkchange'));
    process.chdir(tempDir);
    expect(countFiles(outsideDir)).toHaveLength(0);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    expect(countFiles(outsideDir)).toHaveLength(0); // inverted defect assertion (was toBeGreaterThan(0))
    expect(stderrText()).toMatch(/containment guard/i); // visible rejection, Q2 default
  });

  test('.checkchange/cache symlink outside repo: no writes outside; visible warning', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    mkdirSync(path.join(tempDir, '.checkchange'), { recursive: true });
    symlinkSync(outsideDir, path.join(tempDir, '.checkchange', 'cache'));
    process.chdir(tempDir);
    expect(countFiles(outsideDir)).toHaveLength(0);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    expect(countFiles(outsideDir)).toHaveLength(0);
    expect(stderrText()).toMatch(/containment guard/i);
  });

  test('existing cache entry symlink to outside file: read guard rejects (miss), outside file not modified', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    const outsideFile = path.join(outsideDir, 'sentinel.json');
    writeFileSync(outsideFile, '{"original":true}');
    const outsideStatBefore = (await fs.stat(outsideFile)).mtimeMs;

    // Plant a real cache structure with an entry that is a symlink to the outside file.
    const entriesDir = path.join(tempDir, '.checkchange', 'cache', 'entries');
    mkdirSync(entriesDir, { recursive: true });
    symlinkSync(outsideFile, path.join(entriesDir, 'planted-entry.json'));

    process.chdir(tempDir);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();

    // Outside sentinel must not be modified or replaced.
    expect(existsSync(outsideFile)).toBe(true);
    expect((await fs.readFile(outsideFile, 'utf8'))).toBe('{"original":true}');
    expect((await fs.stat(outsideFile)).mtimeMs).toBe(outsideStatBefore);
    // No new files created outside (only the sentinel we made).
    expect(countFiles(outsideDir)).toEqual([outsideFile]);
  });

  test('broken .checkchange symlink: no escape; run completes (cache miss semantics)', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    symlinkSync(path.join(tempDir, 'no-such-target'), path.join(tempDir, '.checkchange'));
    process.chdir(tempDir);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    // No writes outside; run completed.
    expect(countFiles(outsideDir)).toHaveLength(0);
    // Broken symlink must not be materialized into a real outside write.
    expect(existsSync(path.join(tempDir, 'no-such-target'))).toBe(false);
  });

  test('permission denied on .checkchange dir: no outside writes; run terminates safely (no crash)', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    const dotDir = path.join(tempDir, '.checkchange');
    mkdirSync(dotDir, { recursive: true });
    chmodSync(dotDir, 0o000);
    process.chdir(tempDir);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const originalArgv = process.argv;
    try {
      process.argv = ['node', 'cli.js', '--base', 'HEAD', '--json', '--no-auto-coverage', '--verbose', 'check'];
      await main();
    } finally {
      process.argv = originalArgv;
      // restore so afterEach cleanup can rm the repo
      try { chmodSync(dotDir, 0o755); } catch { /* ignore */ }
    }
    expect(exitSpy).toHaveBeenCalled(); // terminates safely (process.exit invoked, no unhandled crash/timeout)
    expect(countFiles(outsideDir)).toHaveLength(0);
    // No cache files written inside the inaccessible dir (best-effort check after restore).
    const insideCount = countFiles(dotDir).length;
    expect(insideCount).toBe(0);
  });

  test('repo root accessed through a symlink: cache lands inside the REAL repo root, no outside files', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    const repoLink = path.join(outsideDir, 'repo-link');
    symlinkSync(tempDir, repoLink);
    process.chdir(repoLink);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    // No files written into the outside dir (other than the symlink entry itself).
    const outsideFiles = countFiles(outsideDir);
    expect(outsideFiles).toHaveLength(0);
    // Cache should land inside the real repo root.
    const realCacheDir = path.join(realpathSync(tempDir), '.checkchange', 'cache');
    expect(existsSync(realCacheDir)).toBe(true);
    expect(countFiles(realCacheDir).length).toBeGreaterThan(0);
  });

  test('explicit CHECKCHANGE_CACHE_DIR outside repo (absolute) is honored (operator override)', async () => {
    tempDir = await makeRepo();
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-sec-02-outside-'));
    process.env.CHECKCHANGE_CACHE_DIR = outsideDir;
    process.chdir(tempDir);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    // Override honored: cache files land inside the explicit outside dir.
    expect(countFiles(outsideDir).length).toBeGreaterThan(0);
    // No default .checkchange/cache created inside repo when override is active.
    expect(existsSync(path.join(tempDir, '.checkchange', 'cache', 'entries'))).toBe(false);
  });

  test('regression baseline: no .checkchange at all -> cache created inside repo', async () => {
    tempDir = await makeRepo();
    process.chdir(tempDir);
    expect(existsSync(path.join(tempDir, '.checkchange'))).toBe(false);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    const cacheDir = path.join(tempDir, '.checkchange', 'cache');
    expect(existsSync(cacheDir)).toBe(true);
    expect(countFiles(cacheDir).length).toBeGreaterThan(0);
  });

  test('regression baseline: real .checkchange dir -> writes inside repo', async () => {
    tempDir = await makeRepo();
    mkdirSync(path.join(tempDir, '.checkchange'), { recursive: true });
    process.chdir(tempDir);
    const exitSpy = await runCheck();
    expect(exitSpy).toHaveBeenCalled();
    const cacheDir = path.join(tempDir, '.checkchange', 'cache');
    expect(existsSync(cacheDir)).toBe(true);
    expect(countFiles(cacheDir).length).toBeGreaterThan(0);
  });
});
