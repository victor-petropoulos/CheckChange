/**
 * Run-log dir owner: .checkchange/runs/ + .checkchange/index.jsonl.
 * Mirrors CheckTest src/runlog.ts mechanics (Q6, spec §5): naming scheme,
 * index-line shape, retention pruning, log-max stub, never-throws contract.
 * Failure semantics: writeRunLog catches every I/O error and returns an
 * optional `checkchange: warning: ...` string the CLI prints on stderr;
 * the run's exit code, verdict, and stdout are untouched.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** Log root: CHECKCHANGE_LOG_DIR (absolute) when set, else <cwd>/.checkchange. */
export function resolveLogRoot(cwd: string): string {
  const override = process.env.CHECKCHANGE_LOG_DIR;
  return override !== undefined && override !== '' ? join(override, '.checkchange') : join(cwd, '.checkchange');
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
  const dir = resolveLogRoot(root);
  try {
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
