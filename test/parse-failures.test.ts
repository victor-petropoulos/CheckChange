import { describe, expect, test } from 'vitest';
import { sanitizeParseMessage, classifyParseError, languageForExtension } from '../src/parse-failures.js';

describe('parse-failures helpers', () => {
  test('sanitizeParseMessage replaces absolute cwd occurrences with <repo>', () => {
    const out = sanitizeParseMessage('Unexpected token at /Users/dev/proj/src/a.ts:1:1', '/Users/dev/proj');
    expect(out).toBe('Unexpected token at <repo>/src/a.ts:1:1');
    expect(out).not.toContain('/Users/dev/proj');
  });

  test('sanitizeParseMessage is a no-op when cwd absent from message', () => {
    expect(sanitizeParseMessage('boom', '/repo')).toBe('boom');
  });

  test('sanitizeParseMessage redacts remaining absolute paths (S2)', () => {
    const REDACTED = 'parse error message redacted (absolute path detected)';
    expect(sanitizeParseMessage('error in /usr/lib/python3.15/ast.py line 3', '/repo')).toBe(REDACTED);
    expect(sanitizeParseMessage('see C:\\Users\\dev\\x\\ast.py', '/repo')).toBe(REDACTED);
    expect(sanitizeParseMessage('ENOENT: /Users/victor petropoulos/Cursor Projects/x.ts', '/repo')).toBe(REDACTED);
    expect(sanitizeParseMessage('open \\\\server\\share\\dir\\x.ts failed', '/repo')).toBe(REDACTED);
    expect(sanitizeParseMessage('at C:/Users/victor/x.ts:3:1', '/repo')).toBe(REDACTED);
    // The <repo> prefix itself stays readable, plain messages unchanged.
    expect(sanitizeParseMessage('at /repo/src/a.ts:1:1', '/repo')).toBe('at <repo>/src/a.ts:1:1');
    expect(sanitizeParseMessage('Unexpected token (1:1)', '/repo')).toBe('Unexpected token (1:1)');
    // S2 residual: arrow/dash-prefixed foreign paths must NOT bypass redaction.
    expect(sanitizeParseMessage('foo->/Users/dev/other/x.ts', '/repo')).toBe(REDACTED);
    expect(sanitizeParseMessage('->/Users/dev/other/x.ts', '/repo')).toBe(REDACTED);
  });

  test('sanitizeParseMessage truncates to 2000 chars + ellipsis (S3)', () => {
    const out = sanitizeParseMessage('x'.repeat(3000), '/repo');
    expect(out).toHaveLength(2001);
    expect(out.endsWith('…')).toBe(true);
  });

  test('classifyParseError maps FS codes to unreadable, default syntax-error', () => {
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    expect(classifyParseError(enoent, '/repo')).toBe('unreadable');
    const eacc = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    expect(classifyParseError(eacc, '/repo')).toBe('unreadable');
    expect(classifyParseError(new Error('Unexpected token (1:1)'), '/repo')).toBe('syntax-error');
    expect(classifyParseError('plain string', '/repo')).toBe('syntax-error');
  });

  test('classifyParseError maps invalid-file-name guard throws to unreadable', () => {
    expect(classifyParseError(new Error('Invalid file name: /x/../y.cs'), '/x')).toBe('unreadable');
  });

  test('languageForExtension maps supported extensions', () => {
    expect(languageForExtension('src/a.ts')).toBe('typescript');
    expect(languageForExtension('src/a.tsx')).toBe('typescript');
    expect(languageForExtension('src/a.js')).toBe('javascript');
    expect(languageForExtension('src/a.mjs')).toBe('javascript');
    expect(languageForExtension('src/a.py')).toBe('python');
    expect(languageForExtension('src/a.cs')).toBe('csharp');
    expect(languageForExtension('src/a.unknown')).toBe('unknown');
  });
});
