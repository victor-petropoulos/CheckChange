// Auto-cache T3 (plan 2026-12-21-auto-cache.md task 3): .gitignore self-write.
// T2 made writeEntry (src/cache.ts:230-252) call ensureCacheGitignore
// (src/cache.ts:207-213): a `*` .gitignore in the cache root's PARENT dir
// (.checkchange/.gitignore for the default root), written best-effort with
// `{ mode: 0o600, flag: 'wx' }` (O_EXCL = idempotent). This suite exercises
// the REAL getOrCompute → writeEntry path, the same seam test/cache-verbose.spec.ts
// uses (test/cache-verbose.spec.ts:157-166), plus the best-effort failure mode.

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
let tmpDir: string;

// Same fs-safety spy as cache-verbose.spec.ts:17-22 — the real openWithinRoot
// behavior, with a mock handle available for rejections.
const openWithinRootMock = vi.hoisted(() => vi.fn());
vi.mock('../src/fs-safety.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fs-safety.js')>();
  openWithinRootMock.mockImplementation(actual.openWithinRoot);
  return { ...actual, openWithinRoot: openWithinRootMock };
});

// Partial mock of the node:fs/promises namespace that cache.ts binds at
// src/cache.ts:11: only the .gitignore write target is rejected (path match);
// every other writeFile call — including the entry's tmp write — runs through
// the REAL implementation. ESM module namespaces are not configurable, so this
// must be vi.mock (inter-module), not vi.spyOn (same-module namespace).
const gitignoreRejectArmed = vi.hoisted(() => ({ value: false }));
const gitignoreRejectCalls = vi.hoisted(() => ({ value: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: async (p: string, data: unknown, opts?: unknown) => {
      if (gitignoreRejectArmed.value && p.endsWith('.gitignore') && p.includes('.checkchange')) {
        gitignoreRejectCalls.value++;
        const err = new Error('EACCES (simulated: unwritable .checkchange parent)') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return actual.writeFile(p, data as never, opts as never);
    },
  };
});

import { getOrCompute, resolveCacheRoot } from '../src/cache';

beforeEach(async () => {
  tmpDir = path.join(REPO_ROOT, 'test', 'tmp-cache-gitignore');
  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.mkdir(tmpDir, { recursive: true });
  gitignoreRejectArmed.value = false;
  gitignoreRejectCalls.value = 0;
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
  openWithinRootMock.mockClear();
  vi.restoreAllMocks();
});

const KEY = {
  kind: 'file',
  fileContent: 'gitignore-self-write',
  providerName: 'typescript-ts-morph',
  providerVersion: '0.5.14',
  filePath: 'src/gitignore-self-write.ts',
} as const;

function gitignorePath(): string {
  // Default root = realpath(cwd)/.checkchange/cache → the .gitignore lives in
  // .checkchange/ (dirname of the root), NOT inside the cache dir.
  return path.join(tmpDir, '.checkchange', '.gitignore');
}

/** Spread a key with a different content, preserving the literal 'file' kind. */
function keyWith(content: string) {
  return { ...KEY, fileContent: content } as const;
}

describe('auto-cache .gitignore self-write (T2/T3, plan 2026-12-21-auto-cache.md task 3)', () => {
  test('(g) first cache write creates .checkchange/.gitignore containing `*`', async () => {
    expect(fsSync.existsSync(gitignorePath())).toBe(false);

    const r = await getOrCompute(tmpDir, KEY, () => 'value-1');
    expect(r).toMatchObject({ hit: false, value: 'value-1' });

    const target = gitignorePath();
    expect(fsSync.existsSync(target)).toBe(true);
    expect(fsSync.readFileSync(target, 'utf8')).toBe('*');
  });

  test('(g) second write is idempotent (O_EXCL: no re-write, no append, mtime unchanged)', async () => {
    await getOrCompute(tmpDir, KEY, () => 'value-1');
    const target = gitignorePath();
    const stat1 = fsSync.statSync(target);

    await getOrCompute(tmpDir, keyWith('other-content'), () => 'value-2');
    const stat2 = fsSync.statSync(target);
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs); // 'wx' on an existing file is a no-op
    expect(fsSync.readFileSync(target, 'utf8')).toBe('*'); // no duplication
  });

  test('(g) cache root still functions after the .gitignore write (entry lands in the root)', async () => {
    const r = await getOrCompute(tmpDir, KEY, () => 'value-1');
    expect(r.hit).toBe(false);
    const root = resolveCacheRoot(tmpDir)!;
    const entries = await fs.readdir(path.join(root, 'entries'));
    expect(entries.length).toBe(1);
  });

  test('(h) best-effort .gitignore write failure does NOT throw and does NOT block the cache write', async () => {
    // Arm the .gitignore rejection: the partial node:fs/promises mock above
    // rejects ONLY writeFile calls targeting the .checkchange .gitignore; the
    // entry's tmp write (a different path) runs through the real implementation.
    gitignoreRejectArmed.value = true;

    const r = await getOrCompute(tmpDir, KEY, () => 'value-under-failure');
    expect(r).toEqual({ hit: false, value: 'value-under-failure', reason: 'absent' });
    // The gitignore write was attempted exactly once and rejected — swallowed.
    expect(gitignoreRejectCalls.value).toBe(1);
    // The .gitignore was NOT created (the write was rejected).
    expect(fsSync.existsSync(gitignorePath())).toBe(false);

    // The cache ENTRY was written despite the .gitignore failure.
    const root = resolveCacheRoot(tmpDir)!;
    const entries = await fs.readdir(path.join(root, 'entries'));
    expect(entries.length).toBe(1);
  });
});
