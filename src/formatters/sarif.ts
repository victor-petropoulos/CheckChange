import type { EvidenceOutputShape } from './index.js';

/** SARIF 2.1.0: one result per WARN with verbatim relative uri + line region. */
export function formatSARIF(out: EvidenceOutputShape, opts: { cwd: string }): string {
  void opts;
  const warnResults = out.ruleResults
    .map((r, i) => ({ r, fn: out.changedFunctions[i]! }))
    .filter(({ r }) => r.result === 'WARN')
    .map(({ r, fn }) => ({
      ruleId: 'changed-function-high-crap',
      level: 'warning',
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: r.file },
            region: { startLine: fn.lineStart, endLine: fn.lineEnd },
          },
        },
      ],
      message: { text: `${r.method} CRAP ${r.crap} > ${r.threshold} (cc ${r.cc}, cov ${r.coverage})` },
    }));
  const notEvaluatedResults = out.ruleResults
    .map((r, i) => ({ r, fn: out.changedFunctions[i]! }))
    .filter(({ r }) => r.result === 'NOT_EVALUATED')
    .map(({ r, fn }) => ({
      ruleId: 'changed-function-high-crap',
      level: 'note',
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: r.file },
            region: { startLine: fn.lineStart, endLine: fn.lineEnd },
          },
        },
      ],
      message: { text: `${r.method} CRAP not evaluated (coverage unavailable, cc ${r.cc})` },
    }));
  // FN/FNDA: informational note results when diagnostics carry function coverage.
  const coverageEntries = out.diagnostics?.functionCoverage ?? [];
  const parseFailureResults = (out.diagnostics?.parseFailures ?? []).map((pf) => ({
    ruleId: 'changed-file-parse-failed',
    level: 'warning',
    locations: [{ physicalLocation: { artifactLocation: { uri: pf.file } } }],
    message: { text: `${pf.file} failed to parse (${pf.category}): ${pf.message.replace(/[\r\n]+/g, ' ')}` },
  }));
  const results = [
    ...warnResults,
    ...notEvaluatedResults,
    ...coverageEntries.map((entry) => ({
      ruleId: 'function-hit-coverage',
      level: 'note',
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: entry.file },
            region: { startLine: entry.line, endLine: entry.line },
          },
        },
      ],
      message: { text: `${entry.method} FN hits ${entry.hits}` },
    })),
    ...parseFailureResults,
  ];
  const rules = [
    { id: 'changed-function-high-crap' },
    ...(coverageEntries.length > 0 ? [{ id: 'function-hit-coverage' }] : []),
    ...(parseFailureResults.length > 0 ? [{ id: 'changed-file-parse-failed' }] : []),
  ];
  return JSON.stringify(
    {
      // SARIF 2.1.0 top-level schema key is `$schema`; the schemastore schema
      // has additionalProperties:false, so `schema` would make the doc invalid.
      $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'checkchange',
              version: out.schemaVersion,
              rules,
            },
          },
          results,
        },
      ],
    },
    null,
    2
  );
}