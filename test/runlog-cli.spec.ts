// Task A2 (plan 2026-12-25-quality-dashboard): CLI-level wiring of the A1
// run-log module into `checkchange check`. Mocks everything below the CLI
// boundary so the assertions cover flag parsing + runCheck wiring only.
import { describe, expect, test, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('../src/execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/execute.js')>();
  return { ...actual, execute: vi.fn() };
});
vi.mock('../src/git.js', () => ({
  validateGitRepo: vi.fn().mockResolvedValue(undefined),
  resolveBaseRef: vi.fn().mockResolvedValue('main'),
  getChangedIntervals: vi.fn().mockResolvedValue({ intervals: new Map() }),
  detectDefaultBase: vi.fn().mockResolvedValue('main'),
}));
vi.mock('../src/evidence.js', () => ({
  buildEvidenceOutput: vi.fn().mockResolvedValue({
    schemaVersion: '0.5', analysis: { base: 'main', target: 'current' },
    capabilities: { git: 'available', complexity: 'unavailable', coverageArtifact: 'unavailable' },
    changedFunctions: [], ruleResults: [], policy: { crapThreshold: 30 },
    analysisStatus: 'UNSUPPORTED', gate: 'NOT_EVALUATED', completeness: 'INCOMPLETE',
    gateReason: 'no-changed-lines',
  }),
  initProviderConfig: vi.fn(() => ({ config: {}, registry: new Map() })),
}));
vi.mock('../src/coverage.js', () => ({ readCoverage: vi.fn(), coverageArtifactExists: vi.fn(async () => true) }));
vi.mock('../src/delta.js', () => ({ compareFromFiles: vi.fn() }));
vi.mock('../src/auto-coverage.js', () => ({ autoCoverage: vi.fn() }));
vi.mock('../src/cache.js', () => ({
  registerCachedProviders: vi.fn(),
  getCacheWarnings: vi.fn(() => []),
  clearCacheWarnings: vi.fn(),
}));
vi.mock('../src/providers/index.js', () => ({
  resolveRunner: vi.fn(() => ({ has: () => false, entries: [] })),
  detectStack: vi.fn(),
  createInstallPlan: vi.fn(),
  promptApproval: vi.fn(),
  executeInstallPlan: vi.fn(),
  flushConfigUpdates: vi.fn(),
  verifyInstall: vi.fn(),
}));

const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
const errSpy = vi.spyOn(console, 'error');
const logSpy = vi.spyOn(console, 'log');
const cwdSpy = vi.spyOn(process, 'cwd');

import { parseCliArgs, main } from '../src/cli.js';
import { buildEvidenceOutput } from '../src/evidence.js';

describe('check run-log CLI wiring', () => {
  let repoDir: string;
  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'cc-cli-'));
    cwdSpy.mockReturnValue(repoDir);
    vi.clearAllMocks();
    rmSync(join(repoDir, '.checkchange'), { recursive: true, force: true });
  });
  afterAll(() => { rmSync(repoDir, { recursive: true, force: true }); });

  test('default check writes exactly one index line with all 11 fields', async () => {
    process.argv = ['node', 'checkchange', 'check'];
    await main();
    const idx = readFileSync(join(repoDir, '.checkchange', 'index.jsonl'), 'utf8').trim().split('\n');
    expect(idx).toHaveLength(1);
    const line = JSON.parse(idx[0]!);
    expect(Object.keys(line)).toEqual(
      expect.arrayContaining(['ts','repo','base','gate','completeness','evaluatedCount','notEvaluatedCount','crapThreshold','correlationId','analysisStatus','reportPath','logSchemaVersion']),
    );
    expect(line.correlationId).toMatch(/^[0-9a-f-]{36}$/i); // UUID from TraceRun
  });

  test('--no-log writes nothing under .checkchange/', async () => {
    process.argv = ['node', 'checkchange', 'check', '--no-log'];
    await main();
    expect(existsSync(join(repoDir, '.checkchange'))).toBe(false);
  });

  test('--log-max 64 stubs an oversized report', async () => {
    process.argv = ['node', 'checkchange', 'check', '--log-max', '64'];
    await main();
    const runs = readdirSync(join(repoDir, '.checkchange', 'runs'));
    const stub = JSON.parse(readFileSync(join(repoDir, '.checkchange', 'runs', runs[0]!), 'utf8'));
    expect(stub.logTruncated).toBe(true);
  });

  test('--log-retention <N> parses into args', () => {
    // Self-gate (task A3): covers the --log-retention branch of parseCliArgs
    // (src/cli.ts:257-260) — the only uncovered statements in the function.
    const args = parseCliArgs(['check', '--log-retention', '5']);
    expect(args.logRetention).toBe(5);
  });
});
