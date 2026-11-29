import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import { formatOutput, type CheckArgs } from '../src/cli.js';

const ARGS: CheckArgs = {
  base: 'abc123',
  json: false,
  crapThreshold: 30,
  coverageFile: undefined,
  verbose: false,
  allowExternalConfig: false,
};

type Output = Parameters<typeof formatOutput>[0];

function rule(result: string): { ruleId: string; result: string } {
  return { ruleId: 'changed-function-high-crap', result };
}

function output(overrides: Partial<Output> = {}): Output {
  return {
    analysisStatus: 'SUCCESS',
    gate: 'PASS',
    completeness: 'INCOMPLETE',
    changedFunctions: [],
    ruleResults: [],
    capabilities: {},
    ...overrides,
  };
}

describe('P7: summary line carries completeness and evaluated counts', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function summaryLine(): string {
    return String(logSpy.mock.calls[0]?.[0] ?? '');
  }

  test('PASS + INCOMPLETE gap shows Evaluated: 1/2', () => {
    formatOutput(output({
      gate: 'PASS',
      completeness: 'INCOMPLETE',
      changedFunctions: [{ file: 'src/a.ts' }],
      ruleResults: [rule('PASS'), rule('NOT_EVALUATED')],
    }), ARGS, 'abc123', false);
    expect(summaryLine()).toBe('Analysis complete. Base: abc123, Changed functions: 1, Gate: PASS, Completeness: INCOMPLETE, Evaluated: 1/2');
  });

  test('PASS + COMPLETE shows Evaluated: 3/3', () => {
    formatOutput(output({
      gate: 'PASS',
      completeness: 'COMPLETE',
      changedFunctions: [{}, {}, {}],
      ruleResults: [rule('PASS'), rule('PASS'), rule('PASS')],
    }), ARGS, 'abc123', false);
    expect(summaryLine()).toBe('Analysis complete. Base: abc123, Changed functions: 3, Gate: PASS, Completeness: COMPLETE, Evaluated: 3/3');
  });

  test('NOT_EVALUATED gate shows Evaluated: 0/1 and still exits 0', () => {
    formatOutput(output({
      gate: 'NOT_EVALUATED',
      completeness: 'INCOMPLETE',
      ruleResults: [rule('NOT_EVALUATED')],
    }), ARGS, 'abc123', false);
    expect(summaryLine()).toBe('Analysis complete. Base: abc123, Changed functions: 0, Gate: NOT_EVALUATED, Completeness: INCOMPLETE, Evaluated: 0/1');
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('empty ruleResults omits Evaluated entirely (no 0/0)', () => {
    formatOutput(output({
      gate: 'PASS',
      completeness: 'COMPLETE',
      ruleResults: [],
    }), ARGS, 'abc123', false);
    expect(summaryLine()).toBe('Analysis complete. Base: abc123, Changed functions: 0, Gate: PASS, Completeness: COMPLETE');
    expect(summaryLine()).not.toContain('Evaluated:');
    expect(summaryLine()).not.toContain('0/0');
  });
});
