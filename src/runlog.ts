/**
 * Run-log dir owner: .checkchange/runs/ + .checkchange/index.jsonl.
 * Mirrors CheckTest src/runlog.ts mechanics (Q6, spec §5): naming scheme,
 * index-line shape, retention pruning, log-max stub, never-throws contract.
 * Failure semantics: writeRunLog catches every I/O error and returns an
 * optional `checkchange: warning: ...` string the CLI prints on stderr;
 * the run's exit code, verdict, and stdout are untouched.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Checkchange index fields — spec §5 field list, verbatim. */
export interface RunLogIndexFields {
  repo: string;
  base: string;
  gate: string;
  completeness: string;
  evaluatedCount: number;
  notEvaluatedCount: number;
  crapThreshold: number;
  correlationId: string;
  analysisStatus: string;
}

/** Full index-line input: caller fields + writer-owned framing (ts, reportPath). */
export interface RunLogIndexInput extends RunLogIndexFields {
  ts: string;
  reportPath: string;
}

/** Optional size/retention limits (spec §5: --log-max / --log-retention). */
export interface RunLogLimits {
  /** Cap one run log's bytes; an oversized report is logged as a small stub. */
  maxBytes?: number;
  /** Keep at most N run logs; older run files + index lines are pruned. */
  retention?: number;
}

/** Log root: CHECKCHANGE_LOG_DIR (absolute operator override, exempt from
 *  repo-local containment — ADR 0026 decision 2 symmetry) when set, else
 *  <realpath(cwd)>/.checkchange validated against the canonical repo root.
 *  Returns null when the root is rejected (CC-LOG-01 / A-12). */
export function resolveLogRoot(cwd: string): string | null {
  const override = process.env.CHECKCHANGE_LOG_DIR;
  try {
    if (override !== undefined && override !== '') {
      if (!isAbsolute(override)) return null;
      // WP12-04: symmetric with resolveCacheRoot's override branch — the
      // override path must resolve; nonexistent paths reject to null.
      try {
        return join(realpathSync(override), '.checkchange');
      } catch {
        return null;
      }
    }
    const repoRoot = realpathSync(cwd);
    const dir = join(repoRoot, '.checkchange');
    try {
      const real = realpathSync(dir);
      const rel = relative(repoRoot, real);
      if (rel.startsWith('..') || isAbsolute(rel)) return null; // symlink escape
    } catch {
      // absent — writeRunLog creates it under the validated repoRoot
    }
    return dir;
  } catch {
    return null;
  }
}

/** Collision-safe run filename: <UTC-compact>-<pid>-<rand6>.json (CheckTest runlog.ts:112-115). */
export function buildRunFileName(now: Date = new Date(), rand6: string = randomBytes(3).toString('hex')): string {
  const compact = now.toISOString().replace(/[-:.]/g, '');
  return `${compact}-${process.pid}-${rand6}.json`;
}

/** One index line. Fixed key order: logSchemaVersion, ts, repo, base, gate,
 *  completeness, evaluatedCount, notEvaluatedCount, crapThreshold,
 *  correlationId, analysisStatus, reportPath. */
export function buildIndexLine(input: RunLogIndexInput): string {
  return JSON.stringify({
    logSchemaVersion: 1,
    ts: input.ts,
    repo: input.repo,
    base: input.base,
    gate: input.gate,
    completeness: input.completeness,
    evaluatedCount: input.evaluatedCount,
    notEvaluatedCount: input.notEvaluatedCount,
    crapThreshold: input.crapThreshold,
    correlationId: input.correlationId,
    analysisStatus: input.analysisStatus,
    reportPath: input.reportPath,
  });
}

/**
 * Write one run log. Creates .checkchange/runs/, writes the report
 * byte-for-byte (or a valid-JSON truncation stub), appends one index line,
 * prunes when limits.retention is set. Never throws: returns undefined or a
 * `checkchange: warning: ...` string.
 *
 * Gitignore: the cache dir already self-ignores .checkchange/ via
 * cache.ts:209 (`<cacheRoot-parent>/.gitignore` = `.checkchange/.gitignore`
 * containing `*`), so runs/ and index.jsonl are invisible to git without a
 * repo-root .gitignore change. No repo .gitignore append here (plan Q-A1).
 * Caveat (F-6): with --no-cache the cache dir is not created, so the
 * self-ignoring .checkchange/.gitignore is absent and run logs would show up
 * as untracked files; callers using --no-cache must accept that or ignore
 * .checkchange/ themselves.
 */
export function writeRunLog(
  root: string,
  reportJson: string,
  indexLine: RunLogIndexFields,
  limits: RunLogLimits = {},
): string | undefined {
  const dir = resolveLogRoot(root); // root here is the repository cwd, passed from cli.ts:482 (WP12-03)
  if (dir === null) {
    return 'checkchange: warning: run-log root rejected (containment guard or invalid CHECKCHANGE_LOG_DIR); skipping run log';
  }
  try {
    // Component-level symlink rejection (defense in depth; applies to override
    // roots too — a swapped runs/ or index.jsonl never writes through).
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      // dir absent on first write — mkdirSync below creates it under validated root
      realDir = dir;
    }
    for (const component of [join(dir, 'runs'), join(dir, 'index.jsonl')]) {
      try {
        const rel = relative(realDir, realpathSync(component));
        if (rel.startsWith('..') || isAbsolute(rel)) {
          return 'checkchange: warning: run-log path rejected by containment guard; skipping run log';
        }
      } catch {
        // component absent — fine
      }
    }
    const now = new Date();
    const name = buildRunFileName(now);
    mkdirSync(join(dir, 'runs'), { recursive: true });
    const sizeBytes = Buffer.byteLength(reportJson, 'utf8');
    const body =
      limits.maxBytes !== undefined && sizeBytes > limits.maxBytes
        ? JSON.stringify({ logTruncated: true, maxBytes: limits.maxBytes, sizeBytes })
        : reportJson;
    writeFileSync(join(dir, 'runs', name), body, 'utf8');
    const line = buildIndexLine({ ...indexLine, ts: now.toISOString(), reportPath: `.checkchange/runs/${name}` });
    appendFileSync(join(dir, 'index.jsonl'), `${line}\n`, 'utf8');
  } catch (error) {
    return `checkchange: warning: could not write run log: ${(error as Error).message}`;
  }
  if (limits.retention !== undefined) {
    try {
      pruneRunLogs(dir, limits.retention);
    } catch (error) {
      return `checkchange: warning: could not prune run logs: ${(error as Error).message}`;
    }
  }
  return undefined;
}

/**
 * --log-retention: keep the newest N index lines, delete the run files they
 * pointed at. Index line order IS write order, so pruning by it is
 * deterministic and a surviving pointer never outlives its report
 * (CheckTest runlog.ts:203-232 semantics). Best-effort: a corrupt pointer
 * line names no file; the index rewrite still applies.
 */
function pruneRunLogs(dir: string, retention: number): void {
  const indexPath = join(dir, 'index.jsonl');
  if (!existsSync(indexPath)) return;
  const lines = readFileSync(indexPath, 'utf8').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length <= retention) return;
  const pruned = lines.slice(0, lines.length - retention);
  writeFileSync(indexPath, `${lines.slice(lines.length - retention).join('\n')}\n`, 'utf8');
  const runsDir = join(dir, 'runs');
  for (const line of pruned) {
    let name: string | undefined;
    try {
      const parsed = JSON.parse(line) as { reportPath?: unknown };
      if (typeof parsed.reportPath === 'string') name = parsed.reportPath.split('/').pop();
    } catch {
      // corrupt pointer line — index rewrite still applied
    }
    if (name !== undefined && name !== '') {
      try { unlinkSync(join(runsDir, name)); } catch { /* already absent */ }
    }
  }
}
