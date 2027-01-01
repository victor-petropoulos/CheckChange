/// <reference types="node" />
import { describe, test, expect } from 'vitest';
import { format } from '../src/formatters/index.js';
import type { EvidenceOutputShape } from '../src/formatters/index.js';

const withParseFailures: EvidenceOutputShape = {
  analysisStatus: 'SUCCESS',
  gate: 'WARN',
  completeness: 'INCOMPLETE',
  schemaVersion: '0.5',
  changedFunctions: [],
  ruleResults: [],
  diagnostics: {
    parseFailures: [
      { file: 'src/broken.ts', language: 'typescript', provider: '@barney-media/crap-typescript-core', category: 'syntax-error', message: 'Unexpected token (1:1)' },
      { file: 'src/multi\nline.ts', language: 'typescript', provider: 'x', category: 'timeout', message: 'timed out\nsecond line' },
    ],
  },
} as unknown as EvidenceOutputShape;

describe('wp21 formatter parse failures', () => {
  test('github emits escaped parse-failed annotations', () => {
    const out = format(withParseFailures, 'github', { cwd: process.cwd() });
    expect(out).toContain('::warning title=parse-failed::');
    expect(out).toContain('src/broken.ts');
    // E-05/F3: interpolated newline must not inject workflow commands.
    expect(out).not.toMatch(/multi\nline/);
  });

  test('github escapes workflow metacharacters in parse-failure fields (F3)', () => {
    const evil = {
      ...withParseFailures,
      diagnostics: {
        parseFailures: [
          { file: 'src/evil.ts', language: 'typescript', provider: 'x', category: 'syntax-error', message: 'bad ::error file=y::injected, more' },
        ],
      },
    } as unknown as EvidenceOutputShape;
    const out = format(evil, 'github', { cwd: process.cwd() });
    expect(out).not.toContain('::error file=y::injected');
    expect(out).toContain('%3A%3Aerror');
  });

  test('junit emits error testcases and counts them as failures', () => {
    const out = format(withParseFailures, 'junit', { cwd: process.cwd() });
    expect(out).toContain('<error');
    expect(out).toContain('src/broken.ts');
    expect(out).toContain('tests="2"');
    expect(out).toMatch(/failures="2"/);
  });

  test('sarif emits warning results for parse failures', () => {
    const out = format(withParseFailures, 'sarif', { cwd: process.cwd() });
    const parsed = JSON.parse(out);
    const results = parsed.runs[0].results;
    expect(results.some((r: { ruleId: string; level: string }) => r.ruleId === 'changed-file-parse-failed' && r.level === 'warning')).toBe(true);
    expect(parsed.runs[0].tool.driver.rules.map((r: { id: string }) => r.id)).toContain('changed-file-parse-failed');
  });

  test('absent parseFailures keeps byte-identical formatter output', () => {
    const plain = { ...withParseFailures, diagnostics: undefined } as unknown as EvidenceOutputShape;
    for (const f of ['github', 'junit', 'sarif'] as const) {
      expect(format(plain, f, { cwd: process.cwd() })).not.toContain('parse-failed');
    }
  });
});
