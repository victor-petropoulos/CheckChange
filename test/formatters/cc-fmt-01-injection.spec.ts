/// <reference types="node" />

import { describe, test, expect } from 'vitest';
import { formatGitHub } from '../../src/formatters/github.js';
import type { EvidenceOutputShape } from '../../src/formatters/index.js';

// CC-FMT-01: GitHub workflow command annotation injection via unescaped metacharacters.
// Source: src/formatters/github.ts:29-30 interpolates raw ${r.file}, ${r.method}, ${r.crap},
// ${r.threshold}, ${r.cc}, ${r.coverage} into ::warning command strings with no escaping.
// GitHub workflow commands treat "::", "=", ",", and newlines as control syntax.
// Defect manifests: output contains the raw metacharacters (no sanitization). This test
// PASSES against current src to document the defect; a fix that escapes/sanitizes would
// require updating this assertion.

function makeOut(overrides: Partial<EvidenceOutputShape> = {}): EvidenceOutputShape {
  return {
    analysisStatus: 'WARN',
    gate: 'WARN',
    completeness: 'COMPLETE',
    schemaVersion: '1',
    changedFunctions: [
      {
        file: 'src/evil.ts',
        method: 'ok',
        lineStart: 1,
        lineEnd: 2,
        cc: 10,
        crap: 50,
        coverage: 0,
      },
    ],
    ruleResults: [
      {
        ruleId: 'HIGH_CRAP',
        result: 'WARN',
        file: 'src/evil.ts',
        method: 'ok',
        crap: 50,
        threshold: 30,
        cc: 10,
        coverage: 0,
      },
    ],
    ...overrides,
  };
}

describe('CC-FMT-01: github formatter annotation injection (defect manifest)', () => {
  test('file name metacharacters (::, =, comma, newline) are emitted unescaped', () => {
    const out = makeOut({
      changedFunctions: [
        {
          file: 'src/evil,name=bad::pwn.ts',
          method: 'ok',
          lineStart: 7,
          lineEnd: 9,
          cc: 10,
          crap: 50,
          coverage: 0,
        },
      ],
      ruleResults: [
        {
          ruleId: 'HIGH_CRAP',
          result: 'WARN',
          file: 'src/evil,name=bad::pwn.ts',
          method: 'ok',
          crap: 50,
          threshold: 30,
          cc: 10,
          coverage: 0,
        },
      ],
    });

    const rendered = formatGitHub(out, { cwd: '/repo' });

    // Defect manifests: raw control chars are present in the annotation command.
    expect(rendered).toContain('file=src/evil,name=bad::pwn.ts');
    expect(rendered).toContain(',name=bad');
    expect(rendered).toContain('::pwn.ts');
    // The annotation is emitted as a workflow command (starts with ::warning).
    expect(rendered).toContain('::warning file=');
  });

  test('method name with newline/metacharacters is emitted unescaped', () => {
    const out = makeOut({
      changedFunctions: [
        {
          file: 'src/a.ts',
          method: 'do\n::error file=x::injected',
          lineStart: 1,
          lineEnd: 1,
          cc: 10,
          crap: 50,
          coverage: 0,
        },
      ],
      ruleResults: [
        {
          ruleId: 'HIGH_CRAP',
          result: 'WARN',
          file: 'src/a.ts',
          method: 'do\n::error file=x::injected',
          crap: 50,
          threshold: 30,
          cc: 10,
          coverage: 0,
        },
      ],
    });

    const rendered = formatGitHub(out, { cwd: '/repo' });

    // Defect manifests: newline and injected workflow command survive verbatim.
    expect(rendered).toContain('do\n::error file=x::injected');
    expect(rendered).toContain('::error file=x::injected');
  });
});
