import type { EvidenceOutputShape } from './index.js';

/** Escape XML entities in attribute/text content; XML-invalid control chars → U+FFFD. */
function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '\uFFFD')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** JUnit XML: one <testcase> per changed function; failures == WARN count. */
export function formatJUnit(out: EvidenceOutputShape, opts: { cwd: string }): string {
  void opts;
  const warnCount = out.ruleResults.filter((r) => r.result === 'WARN').length;
  const notEvaluatedCount = out.ruleResults.filter((r) => r.result === 'NOT_EVALUATED').length;
  const cases = out.ruleResults
    .map((r, i) => {
      const fn = out.changedFunctions[i]!;
      const attrs = `classname="${escapeXml(fn.file)}" name="${escapeXml(r.method)}" file="${escapeXml(r.file)}" line="${fn.lineStart}"`;
      if (r.result === 'WARN') {
        const message = `CRAP ${r.crap} > ${r.threshold}`;
        return `  <testcase ${attrs}>\n    <failure message="${escapeXml(message)}">${escapeXml(r.method)} ${escapeXml(message)}</failure>\n  </testcase>`;
      }
      if (r.result === 'NOT_EVALUATED') {
        return `  <testcase ${attrs}>\n    <skipped message="${escapeXml(`CRAP not evaluated (coverage unavailable, cc ${r.cc})`)}"/>\n  </testcase>`;
      }
      return `  <testcase ${attrs}/>`;
    })
    .join('\n');
  const parseCases = (out.diagnostics?.parseFailures ?? [])
    .map((pf) =>
      `  <testcase classname="parse-failures" name="${escapeXml(`parse failure: ${pf.file}`)}">\n` +
      `    <error message="${escapeXml(`parse failed (${pf.category})`)}">${escapeXml(`${pf.file} failed to parse (${pf.category}): ${pf.message}`)}</error>\n` +
      `  </testcase>`
    )
    .join('\n');
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<testsuite name="checkchange" tests="${out.changedFunctions.length + (out.diagnostics?.parseFailures?.length ?? 0)}" failures="${warnCount + (out.diagnostics?.parseFailures?.length ?? 0)}" skipped="${notEvaluatedCount}">\n` +
    `${cases}${parseCases ? '\n' + parseCases : ''}\n` +
    `</testsuite>\n`
  );
}