import { describe, it, expect } from 'vitest';
import { evaluateHighCrap } from './rules.js';
import type { ChangedFunction } from './evidence.js';

const mkFn = (overrides: Partial<ChangedFunction> = {}): ChangedFunction => ({
  file: 'src/dom/glue.ts',
  method: 'renderActive',
  lineStart: 1,
  lineEnd: 10,
  cc: 6,
  crap: 42,
  coverage: 0,
  coverageKind: 'statements',
  analyzerStatus: 'passed',
  source: { tool: 'test', version: '0.1' },
  ...overrides,
});

describe('evaluateHighCrap cov0-by-design', () => {
  it('marked cov0 cc6 crap42 → PASS, crap 42 shown, cov0ByDesign: true', () => {
    const fn = mkFn({ cov0ByDesign: true });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('PASS');
    expect(result.crap).toBe(42);
    expect(result.cov0ByDesign).toBe(true);
  });

  it('unmarked cov0 cc6 crap42 → WARN', () => {
    const fn = mkFn();
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
    expect(result.crap).toBe(42);
    expect(result.cov0ByDesign).toBeUndefined();
  });

  it('marked cov>0 crap>30 → WARN (normal rule applies)', () => {
    const fn = mkFn({ cov0ByDesign: true, coverage: 50, crap: 42 });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
  });

  it('marked cov<=threshold → PASS (normal rule)', () => {
    const fn = mkFn({ cov0ByDesign: true, coverage: 50, crap: 15, cc: 3 });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('PASS');
    expect(result.cov0ByDesign).toBeUndefined();
  });

  it('marked null coverage → NOT_EVALUATED', () => {
    const fn = mkFn({ cov0ByDesign: true, coverage: null, crap: null });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('NOT_EVALUATED');
    expect(result.cov0ByDesign).toBeUndefined();
  });
});
