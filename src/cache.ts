// Incremental analysis cache (Experiment C, task C-3).
// Deterministic two-tier key cache: per-file complexity entries, per-run
// coverage entries, whole-run shard records. Never stale: ANY uncertainty
// (missing file, parse failure, key mismatch, oversized entry, guard failure,
// expired TTL) is a miss and the caller recomputes. Failures fall back to
// fresh computation; cache IO never throws and never logs. (mem:44542 §8)
//
// Cache invalidation (WP2.3):
// - Primary mechanism is key-format-change-orphaning: every key string embeds
//   CACHE_SCHEMA_VERSION, and a run shard's filename is the full 64-hex
//   sha256 of its canonical preimage. After a key-format or schema bump, old
//   key strings never match new key strings, so old entries are never served;
//   the orphaned files are reclaimed by TTL expiry (7 days) and LRU prune
//   (500 MB total cap) on later write-throughs.
// - CACHE_SCHEMA_VERSION provides explicit invalidation for future schema
//   changes: bump it whenever the key preimage or the stored record shape
//   changes. It is belt-and-suspenders over key-format-change-orphaning.
//   (Contract: ADR 0028, full shard digest.)

import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { createHash } from 'node:crypto';
import { access, constants, mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile, realpath, chmod } from 'node:fs/promises';
import { openWithinRoot } from './fs-safety.js';
import { findAllTypeScriptFilesUnderSourceRoots, parseFileMethods } from '@barney-media/crap-typescript-core';
import { getGitTrackedCodeFiles, complexityProvenance } from './complexity.js';
import type { ComplexityInfo } from './complexity.js';
import { readCoverage, coverageProvenance, scanCoberturaUnderTestResults, mergeCoverageResults, type CoverageResult } from './coverage.js';
import type { FunctionHits } from './coverage-providers/lcovProvider.js';
import type { TraceRun } from './execute.js';
import { type ParseFailure, sanitizeParseMessage, classifyParseError, languageForExtension } from './parse-failures.js';
import { registerProvider, providerRegistry, getProvider } from './evidence.js';

export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days, mtime-based (no clock in key)
export const MAX_CACHE_TOTAL_BYTES = 500 * 1024 * 1024; // 500MB total, LRU-pruned on write-through
export const MAX_CACHE_ENTRY_BYTES = 10 * 1024 * 1024; // 10MB per entry file; larger reads are misses
// Explicit key schema version: bump on any key-preimage or stored-record shape
// change. Embedded as the leading `v<version>:` segment of complexity/coverage
// keys and as the `schema` field of the run-shard preimage, so a bump orphans
// every old entry (see header: cache invalidation).
export const CACHE_SCHEMA_VERSION = '2';
const TMP_STALE_MS = 24 * 60 * 60 * 1000; // tmp.<pid> leftovers older than this are swept

export type MissReason = 'absent' | 'expired' | 'corrupt' | 'oversized' | 'guard';

export type CacheLookup<T> =
  | { hit: true; value: T }
  | { hit: false; value: T; reason: MissReason };

/** Run-shard key inputs (all values from the current run — deterministic). */
export interface RunKeyInputs {
  fileKeys: string[];
  coverageHash: string; // C-2 semantics: hex | 'absent' | 'malformed:<reason>'
  threshold: number;
  engine: string; // C-2 engineIdentity(): own-repo HEAD or version fallback
  base: string;
  intervalsSha256: string;
}

export type CacheKeyInput =
  | { kind: 'file'; filePath: string; fileContent: string; providerName: string; providerVersion: string; changedFilesHash?: string }
  | { kind: 'coverage'; coverageHash: string; providerName: string; providerVersion: string }
  | ({ kind: 'run' } & RunKeyInputs);

function sha256Hex(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Containment guard: candidate must resolve (realpath) inside root. Root may
 * not exist yet (first write): lexical containment against root applies then.
 * For existing candidates, realpath failure is a validation failure — no
 * lexical authorization. Not-yet-created leaves are checked against their
 * deepest EXISTING ancestor (a symlinked ancestor must still resolve inside
 * root). Best-effort against TOCTOU swaps: see fs-safety.ts header.
 */
async function isWithin(candidate: string, root: string): Promise<boolean> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    // Root does not exist yet: nothing to canonicalize; lexical check against root.
    const rel = path.relative(root, candidate);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  }
  try {
    const realCandidate = await realpath(candidate);
    const rel = path.relative(realRoot, realCandidate);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    // Leaf absent: canonicalize the deepest existing ancestor. The walk starts
    // at the candidate's immediate parent and climbs, so the parent directory
    // is the first ancestor checked (WP12-02).
    let ancestor = path.dirname(candidate);
    for (;;) {
      try {
        const realAncestor = await realpath(ancestor);
        const rel = path.relative(realRoot, realAncestor);
        return !rel.startsWith('..') && !path.isAbsolute(rel);
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
    }
  }
}

/**
 * Cache root resolution and the allowed-root rule:
 * - Default: realpath(cwd)/.checkchange/cache — always inside the analyzed repo.
 * - CHECKCHANGE_CACHE_DIR override: must be an ABSOLUTE path whose realpath
 *   resolves. It MAY live outside cwd (operator explicitly opts in, e.g. a CI
 *   shared cache dir); "escaping the allowed root" therefore means an ENTRY
 *   escaping the resolved root — every cache path is isWithin-checked against
 *   the resolved root on read and write, so symlinked or swapped entries that
 *   resolve outside it are rejected as misses ('guard'). Relative overrides and
 *   unresolvable paths are rejected outright (null => caching disabled).
 */
export function resolveCacheRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.CHECKCHANGE_CACHE_DIR;
  try {
    if (override !== undefined && override !== '') {
      if (!path.isAbsolute(override)) return null;
      return fsSync.realpathSync(override);
    }
    const repoRoot = fsSync.realpathSync(cwd);
    // CC-SEC-02 / A-02 (ADR 0026): every existing component of the default root
    // must resolve inside the canonical repo root. A symlink that escapes
    // rejects the root outright (null => caching disabled); never lexically
    // authorized. Absent components are fine — writeEntry creates them under
    // the validated root and re-checks containment.
    let componentPath = repoRoot;
    for (const part of ['.checkchange', 'cache']) {
      componentPath = path.join(componentPath, part);
      let real: string;
      try {
        real = fsSync.realpathSync(componentPath);
      } catch {
        continue; // absent — nothing to validate yet (also covers nested-absent after WP12-06)
      }
      const rel = path.relative(repoRoot, real);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        cacheWarnings.push(`Warning: cache root rejected by containment guard (symlink escapes repository): ${componentPath}`);
        return null;
      }
    }
    return path.join(repoRoot, '.checkchange', 'cache');
  } catch {
    return null;
  }
}

// ---- Key derivation (deterministic; fixed property order in all templates) ----

/** Tier (a): per-file complexity entry key = v<schema>:sha256(fileContent):providerName:providerVersion:repo-relative file path, plus optional changed-file scope. */
export function complexityFileKey(fileContent: string, providerName: string, providerVersion: string, filePath: string, changedFilesHash?: string): string {
  const base = `v${CACHE_SCHEMA_VERSION}:${sha256Hex(fileContent)}:${providerName}:${providerVersion}:${filePath}`;
  return changedFilesHash === undefined ? base : `${base}:changed:${changedFilesHash}`;
}

/** Tier (b): per-run coverage entry key = v<schema>:providerName:coverageHash:providerVersion. */
export function coverageEntryKey(providerName: string, coverageHash: string, providerVersion: string): string {
  return `v${CACHE_SCHEMA_VERSION}:${providerName}:${coverageHash}:${providerVersion}`;
}

/** Whole-run shard: full sha256 (64 hex chars) over canonical JSON including CACHE_SCHEMA_VERSION; used verbatim as the shard filename. */
export function runShardKey(inputs: RunKeyInputs): string {
  const canonical = JSON.stringify({
    base: inputs.base,
    coverageHash: inputs.coverageHash,
    engine: inputs.engine,
    fileKeys: [...inputs.fileKeys].sort(),
    intervalsSha256: inputs.intervalsSha256,
    schema: CACHE_SCHEMA_VERSION,
    threshold: String(inputs.threshold),
  });
  return sha256Hex(canonical);
}

function describeKey(root: string, key: CacheKeyInput): { filePath: string; keyString: string } {
  if (key.kind === 'file') {
    const keyString = complexityFileKey(key.fileContent, key.providerName, key.providerVersion, key.filePath, key.changedFilesHash);
    return { filePath: path.join(root, 'entries', `${sha256Hex(keyString)}.json`), keyString };
  }
  if (key.kind === 'coverage') {
    const keyString = coverageEntryKey(key.providerName, key.coverageHash, key.providerVersion);
    return { filePath: path.join(root, 'entries', `${sha256Hex(keyString)}.json`), keyString };
  }
  // Run shards: filename is the full 64-hex digest (runs/<64hex>.json); record key is `run:<64hex>`.
  const shard = runShardKey(key);
  return { filePath: path.join(root, 'runs', `${shard}.json`), keyString: `run:${shard}` };
}

// ---- Storage ----

async function bestEffortUnlink(p: string): Promise<boolean> {
  try {
    await unlink(p);
    return true;
  } catch {
    return false;
  }
}

async function readEntry<T>(filePath: string, keyString: string, root: string):
  Promise<{ ok: true; value: T } | { ok: false; reason: MissReason }> {
  let handle;
  try {
    handle = await openWithinRoot(root, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return { ok: false, reason: 'absent' };
    }
    if (error instanceof Error && error.message.startsWith('openWithinRoot: candidate')) {
      return { ok: false, reason: 'guard' };
    }
    return { ok: false, reason: 'corrupt' };
  }

  let raw: string;
  try {
    const st = await handle.stat();
    if (st.size > MAX_CACHE_ENTRY_BYTES) {
      await bestEffortUnlink(filePath);
      return { ok: false, reason: 'oversized' };
    }
    if (Date.now() - st.mtimeMs > CACHE_TTL_MS) {
      await bestEffortUnlink(filePath);
      return { ok: false, reason: 'expired' };
    }
    raw = await handle.readFile('utf8');
  } catch {
    return { ok: false, reason: 'corrupt' };
  } finally {
    await handle.close().catch(() => undefined);
  }

  let parsed: { key: string; value: T } | null = null;
  try {
    const p: unknown = JSON.parse(raw);
    if (typeof p === 'object' && p !== null && 'key' in p && 'value' in p) {
      const rec = p as { key: unknown; value: unknown };
      if (typeof rec.key === 'string') parsed = { key: rec.key, value: rec.value as T };
    }
  } catch {
    // fall through to corrupt
  }
  if (parsed === null || parsed.key !== keyString) {
    await bestEffortUnlink(filePath);
    return { ok: false, reason: 'corrupt' };
  }
  return { ok: true, value: parsed.value };
}

/**
 * Self-ignoring cache dir: write `*` to the cache root's PARENT .gitignore
 * (.checkchange/.gitignore for the default root) so cache artifacts never
 * pollute a consumer repo's git status. Best effort: 'wx' makes an existing
 * file a no-op (idempotent), and every error is swallowed — never throws,
 * never logs.
 */
async function ensureCacheGitignore(root: string): Promise<void> {
  try {
    await writeFile(path.join(path.dirname(root), '.gitignore'), '*', { mode: 0o600, flag: 'wx' });
  } catch {
    // best effort: already present or unwritable parent is fine
  }
}

/**
 * Atomic write: tmp.<pid> (0600) + rename; containment-checked; never throws.
 *
 * Order matters: containment of the parent dir is settled BEFORE the first
 * mutating op, so a `filePath` whose parent resolves outside `root` returns
 * false having created nothing (no mkdir, no chmod, no tmp file). Both rename
 * endpoints are re-checked after the write because either can be swapped
 * between the precheck and the rename. The guard is best-effort — see isWithin.
 *
 * `flag: 'wx'` is the other half of that ordering: O_EXCL fails the tmp create
 * with EEXIST when anything already holds that name, so a symlink planted at
 * tmp is never written THROUGH — the link target is untouched. The catch arm
 * unlinks the name (unlink never follows a symlink), so a later write retries
 * on a clean slot. A stale tmp left by a crashed run costs one skipped write.
 */
async function writeEntry(filePath: string, root: string, payload: { key: string; value: unknown }): Promise<boolean> {
  const tmp = `${filePath}.tmp.${process.pid}`;
  const dir = path.dirname(filePath);
  try {
    if (!(await isWithin(dir, root))) return false;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Strict perms regardless of umask: mkdir mode is masked by umask, chmod is not.
    await chmod(dir, 0o700);
    await chmod(root, 0o700); // cache root itself — root passed explicitly, no dirname guessing
    await ensureCacheGitignore(root); // best effort, swallows errors; never blocks the cache write
    await writeFile(tmp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
    await chmod(tmp, 0o600);
    if (!(await isWithin(tmp, root)) || !(await isWithin(filePath, root))) {
      await bestEffortUnlink(tmp);
      return false;
    }
    await rename(tmp, filePath);
    return true;
  } catch {
    await bestEffortUnlink(tmp);
    return false;
  }
}

/** Bump atime AND mtime on hit: LRU ordering + TTL refresh. Best effort. */
async function bumpTimes(filePath: string): Promise<void> {
  const now = new Date();
  try {
    await utimes(filePath, now, now);
  } catch {
    // best effort
  }
}

/** TTL sweep + stale-tmp sweep + 500MB LRU prune. Runs on write-through; never throws. */
async function prune(root: string): Promise<void> {
  const files: { p: string; atimeMs: number; size: number }[] = [];
  const now = Date.now();
  for (const dir of [path.join(root, 'entries'), path.join(root, 'runs')]) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const p = path.join(dir, name);
      try {
        if (!(await isWithin(p, root))) continue; // defense in depth: skip paths escaping root
        const st = await stat(p);
        if (!st.isFile()) continue;
        if (name.includes('.tmp.') && now - st.mtimeMs > TMP_STALE_MS) {
          await bestEffortUnlink(p);
          continue;
        }
        if (now - st.mtimeMs > CACHE_TTL_MS) {
          await bestEffortUnlink(p);
          continue;
        }
        files.push({ p, atimeMs: st.atimeMs, size: st.size });
      } catch {
        continue;
      }
    }
  }
  let total = 0;
  for (const f of files) total += f.size;
  if (total <= MAX_CACHE_TOTAL_BYTES) return;
  files.sort((a, b) => a.atimeMs - b.atimeMs); // least-recently-accessed first
  for (const f of files) {
    if (total <= MAX_CACHE_TOTAL_BYTES) break;
    if (await bestEffortUnlink(f.p)) total -= f.size;
  }
}

// ---- Public API ----

/**
 * Lookup `key` in the cache; on miss (or any uncertainty) run `compute`,
 * write through, and return the computed value with `hit: false`.
 * Value must be JSON-serializable (the cache stores `{key, value}` as JSON).
 * Never throws on cache IO; `compute` errors propagate to the caller.
 */
export async function getOrCompute<T>(
  cwd: string,
  key: CacheKeyInput,
  compute: () => T | Promise<T>,
): Promise<CacheLookup<T>> {
  const root = resolveCacheRoot(cwd);
  if (root === null) {
    const value = await compute();
    return { hit: false, value, reason: 'guard' };
  }
  const { filePath, keyString } = describeKey(root, key);
  const read = await readEntry<T>(filePath, keyString, root);
  if (read.ok) {
    await bumpTimes(filePath);
    return { hit: true, value: read.value };
  }
  const value = await compute();
  const wrote = await writeEntry(filePath, root, { key: keyString, value });
  if (wrote) await prune(root);
  return { hit: false, value, reason: read.reason };
}

/** Wipe the resolved cache dir. Returns false when the root is unusable. */
export async function clear(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const root = resolveCacheRoot(cwd, env);
  if (root === null) return false;
  try {
    await rm(root, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ---- cached providers (Experiment C, C-4 seam moved from cli.ts) ----
// Re-registers JS/TS extensions (per-file complexity cache via parseFileMethods)
// and .py (coverage cache only). Parse/conversion failures collect into a
// warnings buffer instead of console output — the CLI decides routing.

type CoverageMapValue = NonNullable<CoverageResult['coverageMap']> extends Map<string, infer V> ? V : never;

/** Coverage cache payload: CoverageResult with the Maps serialized to entries. */
export interface CachedCoverageValue extends Omit<CoverageResult, 'coverageMap' | 'functionCoverage'> {
  coverageEntries: [string, CoverageMapValue][] | null;
  functionCoverageEntries: [string, FunctionHits[]][] | null;
}

const cacheWarnings: string[] = [];
export function getCacheWarnings(): readonly string[] {
  return cacheWarnings;
}
export function clearCacheWarnings(): void {
  cacheWarnings.length = 0;
}

async function cachedTsCollectComplexity(
  cwd: string,
  _trace?: TraceRun,
  changedFiles?: ReadonlySet<string>,
  parseFailures?: ParseFailure[],
): Promise<ComplexityInfo[]> {
  const sourceRoots = await findAllTypeScriptFilesUnderSourceRoots(cwd);
  const fileSet = new Set<string>([...sourceRoots, ...getGitTrackedCodeFiles(cwd)]);
  const changedFilesHash = changedFiles
    ? sha256Hex(JSON.stringify([...changedFiles].sort()))
    : undefined;
  const results: ComplexityInfo[] = [];
  for (const filePath of fileSet) {
    const rel = path.relative(cwd, filePath).replace(/\\/g, '/');
    if (changedFiles && !changedFiles.has(rel)) continue;
    try {
      const content = await readFile(filePath, 'utf8');
      const key: CacheKeyInput = {
        kind: 'file',
        filePath: rel,
        fileContent: content,
        providerName: complexityProvenance.tool,
        providerVersion: complexityProvenance.version,
        ...(changedFilesHash === undefined ? {} : { changedFilesHash }),
      };
      const lookup = await getOrCompute(cwd, key, async () => {
        const methods = await parseFileMethods(filePath);
        return methods.map((d) => ({
          file: rel,
          method: d.containerName ? `${d.containerName}.${d.functionName}` : d.functionName,
          lineStart: d.startLine,
          lineEnd: d.endLine,
          cc: d.complexity,
        }));
      });
      results.push(...lookup.value);
    } catch (err) {
      // S1: warning channel uses the repo-relative path + sanitized message, never
      // the absolute filePath or raw parser output.
      const safeMessage = sanitizeParseMessage(err instanceof Error ? err.message : String(err), path.resolve(cwd));
      if (parseFailures) {
        parseFailures.push({
          file: rel,
          language: languageForExtension(rel),
          provider: complexityProvenance.tool,
          category: classifyParseError(err, path.resolve(cwd)),
          message: safeMessage,
        });
      }
      cacheWarnings.push(`Warning: failed to parse ${rel}, skipping: ${safeMessage}`);
    }
  }
  return results;
}

async function cachedReadCoveragePath(coveragePath: string, cwd: string, isExplicit = false): Promise<CoverageResult> {
  // isExplicit = false default is LOAD-BEARING: findCoverageCandidate and the
  // TestResults scan call with 2 args and must be treated as auto-discovered.
  try {
    // CC-SEC-03 / A-13: auto-discovered artifacts go through the same
    // containment as the uncached path (openWithinRoot) BEFORE hashing or
    // caching; explicit --coverage-file keeps its documented exception.
    const content = isExplicit
      ? await readFile(coveragePath)
      : await (async () => {
          const handle = await openWithinRoot(cwd, coveragePath);
          try {
            return await handle.readFile();
          } finally {
            await handle.close();
          }
        })();
    const coverageHash = createHash('sha256').update(content).digest('hex');
    const key: CacheKeyInput = {
      kind: 'coverage',
      coverageHash,
      providerName: coverageProvenance.tool,
      providerVersion: coverageProvenance.version,
    };
    const lookup = await getOrCompute<CachedCoverageValue>(cwd, key, async () => {
      const result = await readCoverage(cwd, coveragePath);
      const value: CachedCoverageValue = {
        available: result.available,
        coverageEntries: result.coverageMap ? [...result.coverageMap.entries()] : null,
        functionCoverageEntries: result.functionCoverage ? [...result.functionCoverage.entries()] : null,
        error: result.error,
      };
      if (result.reason !== undefined) value.reason = result.reason;
      if (result.contentSha256 !== undefined) value.contentSha256 = result.contentSha256;
      if (result.artifacts !== undefined) value.artifacts = result.artifacts;
      return value;
    });
    const out: CoverageResult = {
      available: lookup.value.available,
      coverageMap: lookup.value.coverageEntries ? new Map(lookup.value.coverageEntries) : null,
      error: lookup.value.error,
    };
    if (lookup.value.reason !== undefined) out.reason = lookup.value.reason;
    if (lookup.value.contentSha256 !== undefined) out.contentSha256 = lookup.value.contentSha256;
    if (lookup.value.artifacts !== undefined) out.artifacts = lookup.value.artifacts;
    if (lookup.value.functionCoverageEntries) out.functionCoverage = new Map(lookup.value.functionCoverageEntries);
    return out;
  } catch {
    // CC-SEC-03 / A-13 + WP2.4 CC-CACHE-03: every read/guard failure normalizes
    // to the one failure taxonomy the uncached path produces (readCoverageFile,
    // coverage.ts:1057-1059): available:true + error:true + canonical reason
    // 'malformed'. The raw errno/guard message is never surfaced or cached — it
    // can embed absolute paths and is not a coverage failure category.
    return { available: true, coverageMap: null, error: true, reason: 'malformed' };
  }
}

// ponytail: extracted candidate-search loop from cachedReadCoverage to reduce CRAP.
// Iterates coverageCandidates; ACCUMULATES every accessible, non-error result and
// composes them with mergeCoverageResults — the same accumulate-then-reduce seam
// the uncached readCoverage applies (src/coverage.ts, WS2.1/WP2.2). A repo emitting
// more than one coverage format (Coverlet Cobertura + an Istanbul coverage.json) had
// every artifact after the first silently dropped on this path too.
//
// Symmetry is trivial here because the cache is keyed PER ARTIFACT
// (`{kind:'coverage', coverageHash}` over one file's bytes, :390-391): each component
// is cached and invalidated independently by its own artifact hash, and the merge
// happens in memory after the per-artifact lookup — so merging cannot serve a stale
// union that no single artifact's hash would have invalidated.
//
// @lineage mirrors readCoverage: artifacts are sorted by path then sha256, and
// `contentSha256` is the single artifact's raw-bytes hash or the deterministic
// multi-artifact fingerprint over the sorted records (see mergeCoverageResults).
//
// Returns null when no candidate was accessible, leaving the TestResults scan
// reachable; returns malformed when accessible candidates all failed conversion.
async function findCoverageCandidate(candidates: string[], cwd: string): Promise<CoverageResult | null> {
  const successful: CoverageResult[] = [];
  let anyAccessible = false;
  for (const candidate of candidates) {
    const filePath = path.join(cwd, candidate);
    try {
      await access(filePath, constants.R_OK);
      anyAccessible = true;
      const result = await cachedReadCoveragePath(filePath, cwd);
      if (!result.error) {
        if (result.coverageMap) successful.push(result);
        continue;
      }
      cacheWarnings.push(`Coverage conversion failed for ${filePath}: ${result.reason}`);
    } catch {
      // not accessible, continue
    }
  }
  if (successful.length === 0) {
    // Distinguish "no candidates found" from "candidates found but all failed conversion".
    // The uncached path returns error:true/malformed when a file exists but can't convert;
    // returning null here would let cachedReadCoverage fall through to available:false.
    if (anyAccessible) return { available: true, coverageMap: null, error: true, reason: 'malformed' };
    return null;
  }
  return mergeCoverageResults(successful);
}

async function cachedReadCoverage(cwd: string, coverageFile?: string): Promise<CoverageResult> {
  if (coverageFile !== undefined && coverageFile !== null && coverageFile !== '') {
    const coveragePath = path.isAbsolute(coverageFile) ? coverageFile : path.resolve(cwd, coverageFile);
    // Explicit --coverage-file follows symlinks intentionally (parity with uncached stat).
    try {
      await access(coveragePath, constants.R_OK);
    } catch {
      return { available: true, coverageMap: null, error: true, reason: 'missing' };
    }
    return cachedReadCoveragePath(coveragePath, cwd, true);
  }
  // Config-driven: collect coverageFiles from all providers in registry
  const registry = providerRegistry();
  const coverageCandidates = registry
    ? [...new Set([...registry.values()].flatMap((r) => r.coverageFiles))]
    : ['.coverage', 'coverage.xml', 'coverage.json', 'coverage/coverage-final.json']; // builtin defaults
  // Coverlet parity (GAP: cached C# runs reported "no coverage"). `dotnet test
  // --collect:"XPlat Code Coverage"` writes TestResults/<GUID>/coverage.cobertura.xml,
  // a per-run GUID no literal config candidate can name — so this scan is the ONLY
  // way a cached C# run reaches that artifact. It runs LAST, after every literal
  // candidate failed to produce a map, which is the same precedence the uncached
  // path applies (`if (mergedMap !== null) return` before its scan): a readable or
  // convertible literal candidate still wins, and `--coverage-file` still
  // short-circuits everything above. WS2.2 made the literal side merge rather than
  // take the first hit, so both paths now agree on the accumulated result.
  //
  // When the scan FINDS an artifact that then fails conversion, findCoverageCandidate
  // now returns error:true/malformed (matching the uncached path) rather than falling
  // through to available:false. This was a residual limit before auto-cache made the
  // cached path the default for every run.
  const found = await findCoverageCandidate(coverageCandidates, cwd);
  if (found) return found;
  const scanned = scanCoberturaUnderTestResults(cwd);
  if (scanned !== null) {
    const result = await cachedReadCoveragePath(scanned, cwd);
    if (!result.error) return result;
    cacheWarnings.push(`Coverage conversion failed for ${scanned}: ${result.reason}`);
    return { available: true, coverageMap: null, error: true, reason: 'malformed' }; // WP1.3/A-13: mirror uncached artifactFound taxonomy (coverage.ts:683-687)
  }
  return { available: false, coverageMap: null, error: false };
}

export function registerCachedProviders(): void {
  cacheWarnings.length = 0; // reset per registration — in-process re-invocations must not accumulate stale warnings
  const registry = providerRegistry();
  if (!registry) return; // no config loaded yet
  // Collect unique providers to avoid double-registration
  const seen = new Set<string>();
  for (const [ext, resolved] of registry) {
    const key = resolved.language;
    // ponytail: snapshot original BEFORE registerProvider overwrites same ext
    const orig = getProvider(ext);
    if (seen.has(key)) {
      // Same language, different ext — register same cached factory.
      // Skip non-TS duplicates with no real provider: a stub would shadow
      // evidence.ts's collectComplexity() fallback (src/evidence.ts:1084).
      if (!seen.has(`cached:${key}`) && !orig) continue;
      registerProvider(ext, seen.has(`cached:${key}`) ? {
        collectComplexity: cachedTsCollectComplexity,
        readCoverage: cachedReadCoverage,
      } : {
        // Use snapshot: resolved is ResolvedProvider (no collectComplexity method)
        collectComplexity: (cwd: string, trace?: TraceRun, changedFiles?: ReadonlySet<string>, parseFailures?: ParseFailure[]) => {
          if (!orig) return Promise.resolve([]);
          return orig.collectComplexity(cwd, trace, changedFiles, parseFailures);
        },
        readCoverage: cachedReadCoverage,
      });
      continue;
    }
    seen.add(key);
    if (resolved.language === 'typescript') {
      registerProvider(ext, {
        collectComplexity: cachedTsCollectComplexity,
        readCoverage: cachedReadCoverage,
      });
      seen.add(`cached:${key}`);
    } else {
      // Non-TS: cache coverage only; complexity passes through unchanged.
      // Skip when no real provider exists — registering a stub would shadow
      // evidence.ts's collectComplexity() fallback (src/evidence.ts:1084).
      if (!orig) continue;
      registerProvider(ext, {
        // Lazy-load original provider's collectComplexity to avoid circular deps
        collectComplexity: async (cwd: string, trace?: TraceRun, changedFiles?: ReadonlySet<string>, parseFailures?: ParseFailure[]) => {
          return orig.collectComplexity(cwd, trace, changedFiles, parseFailures);
        },
        readCoverage: cachedReadCoverage,
      });
    }
  }
}
