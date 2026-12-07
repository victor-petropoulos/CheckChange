import { describe, it, expect } from 'vitest';
import { evaluateHighCrap } from './rules.js';
import { markCov0ByDesign } from './evidence.js';
import { loadProviderConfig } from './providers/config.js';
import type { ChangedFunction } from './evidence.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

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

describe('cov0-by-design integration (acceptance #1-7)', () => {
  // Acceptance #1: marked cov0 cc6 crap42 → PASS, crap 42 shown, marker visible
  it('T1: marked cov0 cc6 → PASS with crap 42 shown and cov0ByDesign: true', () => {
    const fn = mkFn({ cov0ByDesign: true });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('PASS');
    expect(result.crap).toBe(42);
    expect(result.cov0ByDesign).toBe(true);
  });

  // Acceptance #2: unmarked cov0 cc6 crap42 → WARN
  it('T2: unmarked cov0 cc6 → WARN (real gating unweakened)', () => {
    const fn = mkFn();
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
    expect(result.crap).toBe(42);
  });

  // Acceptance #3: marked cov>0 crap>30 → WARN
  it('T3: marked cov>0 crap>30 → WARN (normal rule applies)', () => {
    const fn = mkFn({ cov0ByDesign: true, coverage: 50, crap: 42 });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
  });

  // Acceptance #4: marked null coverage → NOT_EVALUATED
  it('T4: marked null coverage → NOT_EVALUATED', () => {
    const fn = mkFn({ cov0ByDesign: true, coverage: null, crap: null });
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('NOT_EVALUATED');
  });

  // Acceptance #5: empty/whitespace pattern and pattern without #method → config load rejected
  it('T5: config rejects empty pattern and missing #method', () => {
    const tmpDir = '/tmp/cov0-exemption-test-' + Date.now();
    // Use loadProviderConfig with a temp dir containing a bad config
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      fs.writeFileSync(path.join(tmpDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        providers: [{ language: 'go', extensions: ['.go'] }],
        cov0ByDesign: [''],
      }));
      expect(() => loadProviderConfig(tmpDir)).toThrow('config: cov0ByDesign patterns must not be empty or whitespace-only');

      fs.writeFileSync(path.join(tmpDir, 'checkchange.providers.json'), JSON.stringify({
        version: 1,
        providers: [{ language: 'go', extensions: ['.go'] }],
        cov0ByDesign: ['src/dom/glue.ts'],
      }));
      expect(() => loadProviderConfig(tmpDir)).toThrow("missing #method");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Acceptance #6: method substring render vs renderActive → no match, WARN (exercises marking path)
  it('T6: method substring render vs renderActive → no match, WARN', () => {
    // Pattern method "render" should NOT match actual method "renderActive" after marking
    const fn = mkFn({ method: 'renderActive' }); // no preset flag
    markCov0ByDesign([fn], ['src/dom/glue.ts#render']);
    expect(fn.cov0ByDesign).toBeFalsy();
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
    expect(result.crap).toBe(42);
  });

  // Acceptance #7: stale entry matches nothing → no error, normal gate result
  it('T7: stale entry matches nothing → normal gate result', () => {
    // Stale config entry matches no changed function → WARN for unmarked cov0 cc6
    const fn = mkFn(); // no cov0ByDesign flag (stale entry doesn't match anything)
    markCov0ByDesign([fn], ['src/nonexistent.ts#doesNotExist']);
    expect(fn.cov0ByDesign).toBeFalsy();
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('WARN');
    expect(result.crap).toBe(42);
  });

  // Acceptance #1 + marking path: unmarked cf → markCov0ByDesign sets flag → evaluateHighCrap → PASS
  it('T8: markCov0ByDesign sets flag then evaluateHighCrap → PASS with crap 42 shown', () => {
    const fn = mkFn(); // cc6, coverage 0, crap 42, no preset flag
    markCov0ByDesign([fn], ['src/dom/glue.ts#renderActive']);
    expect(fn.cov0ByDesign).toBe(true);
    const result = evaluateHighCrap([fn], 30)[0]!;
    expect(result.result).toBe('PASS');
    expect(result.crap).toBe(42);
    expect(result.cov0ByDesign).toBe(true);
  });

  // Fixture: marked vs unmarked side-by-side
  it('fixture: marked glue passes, unmarked glue WARNs', () => {
    const marked = mkFn({ cov0ByDesign: true });
    const unmarked = mkFn();
    const results = evaluateHighCrap([marked, unmarked], 30);
    expect(results[0]!.result).toBe('PASS');
    expect(results[0]!.crap).toBe(42);
    expect(results[0]!.cov0ByDesign).toBe(true);
    expect(results[1]!.result).toBe('WARN');
    expect(results[1]!.crap).toBe(42);
  });
});
