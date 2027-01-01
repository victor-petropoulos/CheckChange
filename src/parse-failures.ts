/**
 * WP2.1 (CC-EVID-02): structured record for a changed supported-language file
 * whose analysis failed. Providers fill these into an optional out-array;
 * evidence.ts publishes them as `diagnostics.parseFailures` and flips a clean
 * PASS to WARN / COMPLETE to INCOMPLETE. Repo-relative paths only — absolute
 * paths are sanitized out of messages (evidence-contract.md:194, :485-487).
 */
export type ParseFailureCategory =
  | 'syntax-error'
  | 'provider-crash'
  | 'timeout'
  | 'missing-dependency'
  | 'unreadable';

export interface ParseFailure {
  /** Repo-relative path, forward slashes. Never absolute. */
  file: string;
  /** 'typescript' | 'javascript' | 'python' | 'csharp' | 'unknown' */
  language: string;
  /** Provider tool name (e.g. '@barney-media/crap-typescript-core'). */
  provider: string;
  category: ParseFailureCategory;
  /** Sanitized parser message — absolute cwd occurrences replaced with '<repo>'. */
  message: string;
}

export const REDACTED_PARSE_MESSAGE = 'parse error message redacted (absolute path detected)';
const MAX_PARSE_MESSAGE_CHARS = 2000;

/**
 * Replace the absolute cwd with '<repo>', then redact the ENTIRE message if
 * ANY absolute-path-like content remains (POSIX '/'-led token, Windows drive
 * `X:\`/`X:/`, UNC `\\`) — parser messages can carry interpreter-internal or
 * foreign absolute paths (e.g. /usr/lib/python3.15/ast.py, paths with spaces)
 * that token-collapse cannot safely strip (review findings F5, S2).
 *
 * Legitimate '<repo>/...' runs are blanked before the check so their internal
 * slashes are not mistaken for foreign paths; a lookbehind cannot do this
 * (the internal slash of `<repo>/src/a.ts` is not preceded by `<repo>`), and
 * the earlier `[\w.>-]` class leaked arrow-prefixed paths (`foo->/abs`).
 * Truncated to 2000 chars (S3) so oversized parser output cannot bloat
 * diagnostics.
 */
export function sanitizeParseMessage(message: string, cwd: string): string {
  const replaced = cwd ? message.split(cwd).join('<repo>') : message;
  // Blank legitimate <repo>/... (or <repo>\...) runs so their slashes are not
  // flagged; anything else absolute-looking triggers whole-message redaction.
  const masked = replaced.replace(/<repo>[\\/][^\s'"]*/g, '\u0000repo');
  const hasAbsPath =
    /\/[^\s/'"]/.test(masked) ||
    /(?<![A-Za-z])[A-Za-z]:[\\/]/.test(masked) ||
    masked.includes('\\\\');
  const out = hasAbsPath ? REDACTED_PARSE_MESSAGE : replaced;
  return out.length > MAX_PARSE_MESSAGE_CHARS ? out.slice(0, MAX_PARSE_MESSAGE_CHARS) + '…' : out;
}

/**
 * Best-effort category from a thrown value. FS codes and the filename-guard
 * throw mean the file was never readable/parsable; anything else from a parser
 * call site is a syntax error by default. Providers with richer failure shapes
 * (python envelope, spawn ENOENT/timeout) classify at their own call site.
 */
export function classifyParseError(error: unknown, cwd: string): ParseFailureCategory {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EISDIR') return 'unreadable';
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (/invalid file name/i.test(msg)) return 'unreadable';
  void cwd;
  return 'syntax-error';
}

export function languageForExtension(rel: string): string {
  if (/\.(ts|tsx|mts|cts)$/.test(rel)) return 'typescript';
  if (/\.(js|jsx|mjs|cjs)$/.test(rel)) return 'javascript';
  if (rel.endsWith('.py')) return 'python';
  if (rel.endsWith('.cs')) return 'csharp';
  return 'unknown';
}
