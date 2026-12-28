import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest';
import { main } from '../src/cli.js';
import { formatVersion, HELP_REGISTRY } from '../src/help.js';

// Subcommand dispatcher tests (plan task 6). The check path itself is covered
// unchanged by cli.unit.spec.ts + cli.integration.spec.ts + cli.real-git.spec.ts;
// here we cover dispatch, doctor/explain/trace/delta sidecars, and the rule that
// sidecar commands never emit EvidenceOutput-shaped data.
vi.mock('../src/execute.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/execute.js')>();
  return { ...actual, execute: vi.fn() }; // real TraceRun; execute stubbed
});
vi.mock('../src/git.js', () => ({
  validateGitRepo: vi.fn(),
  resolveBaseRef: vi.fn(),
  getChangedIntervals: vi.fn(),
  detectDefaultBase: vi.fn(),
}));
vi.mock('../src/evidence.js', () => ({ buildEvidenceOutput: vi.fn(), initProviderConfig: vi.fn(() => ({ config: {}, registry: new Map() })) }));
vi.mock('../src/coverage.js', () => ({ readCoverage: vi.fn(), coverageArtifactExists: vi.fn(async () => true) }));
vi.mock('../src/delta.js', () => ({ compareFromFiles: vi.fn() }));
vi.mock('../src/auto-coverage.js', () => ({ autoCoverage: vi.fn() }));
// Caching is default-on (auto-cache 2026-12-21), so runCheck now calls
// registerCachedProviders on every check. Stub cache.js — the real one needs
// evidence.js provider-registry exports this file's evidence mock does not carry.
vi.mock('../src/cache.js', () => ({
  registerCachedProviders: vi.fn(),
  getCacheWarnings: vi.fn(() => []),
  clearCacheWarnings: vi.fn(),
}));

// Task 8 acceptance 4: the 6th probe (`csharpSdk`) reads the provider's memoised
// `probeDotnetSdk()`. `dotnet` is NEVER really spawned here — the stub answers the
// SDK probe so the probe list is deterministic on a machine with or without an SDK.
// Non-`dotnet` commands fall through to the real spawnSync.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn((cmd: string, args: readonly string[] = []) =>
      cmd === 'dotnet'
        ? { pid: 0, status: 0, output: [], signal: null, stdout: '9.0.121\n', stderr: '' }
        : (actual.spawnSync(cmd, args as string[]) as never)),
  };
});

import * as git from '../src/git.js';
import * as evidence from '../src/evidence.js';
import * as coverage from '../src/coverage.js';
import * as executeModule from '../src/execute.js';
import * as delta from '../src/delta.js';
import * as autoCoverageModule from '../src/auto-coverage.js';

const EVIDENCE_OUTPUT_FIELDS = ['analysis', 'analysisStatus', 'gate', 'completeness', 'coverageErrorReason'];

describe('subcommand dispatcher (plan task 6)', () => {
  let savedArgv: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    savedArgv = process.argv;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.argv = savedArgv;
    vi.restoreAllMocks();
  });

  function setArgv(args: string[]) {
    process.argv = ['node', 'cli.js', ...args];
  }

  // Default "healthy" mocks: git + provider ok, no coverage artifact.
  function mockHealthyEnv() {
    (executeModule.execute as ReturnType<typeof vi.fn>).mockResolvedValue({
      command: 'git', args: ['--version'], cwd: undefined, exitCode: 0, stdout: 'git version 2.39.0', stderr: '', durationMs: 1, timedOut: false, errorCode: undefined,
    });
    (git.validateGitRepo as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (git.detectDefaultBase as ReturnType<typeof vi.fn>).mockResolvedValue('origin/main');
    (git.resolveBaseRef as ReturnType<typeof vi.fn>).mockResolvedValue('abc123');
    (git.getChangedIntervals as ReturnType<typeof vi.fn>).mockResolvedValue({
      intervals: new Map([['src/a.ts', [{ start: 1, end: 5 }]]]),
      rawDiff: '',
    });
    (coverage.readCoverage as ReturnType<typeof vi.fn>).mockResolvedValue({
      available: false, coverageMap: null, error: false,
    });
  }

  test('check via explicit subcommand runs the check path (flag-first equivalence)', async () => {
    mockHealthyEnv();
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [], coverageErrorReason: undefined,
    });
    setArgv(['check', '--base', 'main', '--json']);
    await main();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(git.validateGitRepo).toHaveBeenCalled();
    expect(evidence.buildEvidenceOutput).toHaveBeenCalled();
  });

  test('doctor --json emits probes only (no EvidenceOutput fields)', async () => {
    mockHealthyEnv();
    setArgv(['doctor', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const call = (logSpy.mock.calls as unknown[][]).find((c) => typeof c[0] === 'string' && (c[0] as string).includes('"command": "doctor"')) ?? (logSpy.mock.calls as unknown[][])[0] ?? ['{}'];
    const out = JSON.parse(call[0] as string);
    expect(out.command).toBe('doctor');
    const names = out.probes.map((p: { name: string }) => p.name);
    expect(names).toEqual(['gitExecutable', 'gitRepo', 'defaultBase', 'providerAvailability', 'coverageArtifact', 'csharpSdk', 'agentSkill']);
    for (const field of EVIDENCE_OUTPUT_FIELDS) {
      expect(out).not.toHaveProperty(field);
    }
  });

  test('doctor text mode prints probe lines', async () => {
    mockHealthyEnv();
    setArgv(['doctor']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith('gitExecutable: ok');
    expect(logSpy).toHaveBeenCalledWith('gitRepo: ok');
    expect(logSpy).toHaveBeenCalledWith('defaultBase: ok (origin/main)');
    expect(logSpy).toHaveBeenCalledWith('coverageArtifact: missing');
    expect(logSpy).toHaveBeenCalledWith('csharpSdk: ok (9.0.121)');
  });

  // Acceptance 8: a help row that disagrees with the code's actual probe names is
  // a FAILURE. Both directions are asserted from ONE real run: every probe the CLI
  // emits is documented in `doctor --help`, and every name the help lists is a probe
  // the CLI actually emits. Reading HELP_REGISTRY rather than a copy of the string
  // means editing help.ts can no longer silently drift from cli.ts.
  test('doctor --help probe rows and the emitted probe array agree', async () => {
    mockHealthyEnv();
    setArgv(['doctor', '--json']);
    await main();
    const out = JSON.parse(
      ((logSpy.mock.calls as unknown[][]).find((c) => typeof c[0] === 'string' && (c[0] as string).includes('"command": "doctor"')) ?? ['{}'])[0] as string,
    );
    const emitted: string[] = out.probes.map((p: { name: string }) => p.name);

    const head = HELP_REGISTRY.doctor.head;
    const documented = head
      .split('\n')
      .map((line) => /^ {2}([A-Za-z]+)\s{2,}\S/.exec(line)?.[1])
      .filter((n): n is string => n !== undefined);

    expect(documented).toEqual(emitted);
    expect(logSpy).toHaveBeenCalled();
  });

  test('doctor reports coverage artifact present when readCoverage finds one', async () => {
    mockHealthyEnv();
    (coverage.readCoverage as ReturnType<typeof vi.fn>).mockResolvedValue({
      available: true, coverageMap: new Map(), error: false,
    });
    setArgv(['doctor', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.probes.find((p: { name: string }) => p.name === 'coverageArtifact').status).toBe('present');
  });

  test('explain --json prints derivation from a real run (reuses engine)', async () => {
    mockHealthyEnv();
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [{ file: 'src/a.ts' }],
      capabilities: { complexity: 'available', coverageArtifact: 'available' },
      diagnostics: { quality: { complexity: 'NATIVE', coverage: 'DIRECT' } },
      ruleResults: [{ ruleId: 'changed-function-high-crap', result: 'PASS' }],
    });
    setArgv(['explain', 'changed-function-high-crap', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.command).toBe('explain');
    expect(out.ruleId).toBe('changed-function-high-crap');
    expect(out.threshold).toBe(30);
    expect(out.provider).toEqual({ complexity: 'NATIVE', coverage: 'DIRECT' });
    expect(out.input.changedFunctionCount).toBe(1);
    expect(out.ruleResults).toEqual([{ ruleId: 'changed-function-high-crap', result: 'PASS' }]);
  });

  test('explain without ruleId returns all rule results', async () => {
    mockHealthyEnv();
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [],
      capabilities: { complexity: 'failed', coverageArtifact: 'absent' },
      ruleResults: [{ ruleId: 'changed-function-high-crap', result: 'WARN' }],
    });
    setArgv(['explain', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.ruleId).toBe('changed-function-high-crap');
    expect(out.provider.complexity).toBe('UNAVAILABLE');
    expect(out.ruleResults).toHaveLength(1);
  });

  test('trace --json runs the real pipeline and emits correlationId + git span (sidecar only)', async () => {
    mockHealthyEnv();
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [], coverageErrorReason: undefined,
    });
    setArgv(['trace', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.command).toBe('trace');
    expect(out.correlationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(Array.isArray(out.spans)).toBe(true);
    const gitSpan = out.spans.find((s: { stage: string }) => s.stage === 'git');
    expect(gitSpan).toBeDefined();
    expect(gitSpan.status).toBe('ok');
    expect(gitSpan.durationMs).toBeGreaterThanOrEqual(0);
    expect(gitSpan.correlationId).toBe(out.correlationId);
    // one correlation ID propagated into the engine call (6th arg = TraceRun)
    const call = (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect((call[5] as { correlationId: string }).correlationId).toBe(out.correlationId);
    // sidecar only — never EvidenceOutput-shaped data
    for (const field of EVIDENCE_OUTPUT_FIELDS) {
      expect(out).not.toHaveProperty(field);
    }
  });

  test('delta --json emits DeltaOutput shape (not EvidenceOutput)', async () => {
    const mockDelta = {
      command: 'delta',
      schemaVersion: '0.5',
      inputs: {
        baseline: { base: 'HEAD~1', analysisStatus: 'complete', gate: 'WARN', changedFunctions: 6 },
        current: { base: 'HEAD', analysisStatus: 'complete', gate: 'PASS', changedFunctions: 6 },
        thresholds: { baseline: 30, current: 40, equal: false },
      },
      summary: { added: 1, removed: 0, changed: 2, unchanged: 3, gateTransition: 'WARN->PASS', completenessTransition: null },
      functions: {
        added: [{ key: 'src/new.ts:webhook:300', current: { file: 'src/new.ts', method: 'webhook', lineStart: 300 } }],
        removed: [],
        changed: [{ key: 'src/app.ts:handleRefund:120', baseline: {}, current: {}, fingerprintChanged: true, deltas: { cc: 0, crap: 5, coverage: -0.5 }, ruleTransition: 'WARN->PASS' }],
        unchanged: ['src/app.ts:handleOrder:85'],
      },
    };
    (delta.compareFromFiles as ReturnType<typeof vi.fn>).mockResolvedValue(mockDelta);
    setArgv(['delta', '--baseline', 'test/fixtures/delta-baseline-a.json', '--current', 'test/fixtures/delta-current-b.json', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.command).toBe('delta');
    expect(out.schemaVersion).toBe('0.5');
    expect(out.summary).toEqual({ added: 1, removed: 0, changed: 2, unchanged: 3, gateTransition: 'WARN->PASS', completenessTransition: null });
    expect(out.functions.added).toHaveLength(1);
    expect(out.functions.changed).toHaveLength(1);
    // no EvidenceOutput top-level fields
    for (const field of EVIDENCE_OUTPUT_FIELDS) {
      expect(out).not.toHaveProperty(field);
    }
    expect(out).not.toHaveProperty('capabilities');
  });

  test('delta --json contract: no EvidenceOutput fields at top level (inputs.*.gate allowed)', async () => {
    (delta.compareFromFiles as ReturnType<typeof vi.fn>).mockResolvedValue({
      command: 'delta',
      schemaVersion: '0.5',
      inputs: {
        baseline: { base: 'a', analysisStatus: 'complete', gate: 'PASS', changedFunctions: 0 },
        current: { base: 'b', analysisStatus: 'complete', gate: 'WARN', changedFunctions: 0 },
        thresholds: { baseline: 30, current: 30, equal: true },
      },
      summary: { added: 0, removed: 0, changed: 0, unchanged: 0, gateTransition: 'PASS->WARN', completenessTransition: null },
      functions: { added: [], removed: [], changed: [], unchanged: [] },
    });
    setArgv(['delta', '--baseline', 'a.json', '--current', 'b.json', '--json']);
    await main();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    // allowed top-level keys: command, schemaVersion, inputs, summary, functions, provenance
    const allowedTop = new Set(['command', 'schemaVersion', 'inputs', 'summary', 'functions', 'provenance']);
    for (const key of Object.keys(out)) {
      expect(allowedTop.has(key)).toBe(true);
    }
    // forbidden EvidenceOutput fields at top level
    for (const field of EVIDENCE_OUTPUT_FIELDS) {
      expect(out).not.toHaveProperty(field);
    }
    // nested inputs.*.gate is allowed (per plan:77-78)
    expect(out.inputs.baseline.gate).toBe('PASS');
    expect(out.inputs.current.gate).toBe('WARN');
  });

  test('unknown first positional is rejected (legacy single-command gate)', async () => {
    setArgv(['bogus']);
    await main();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith('Error: Command must be "check"');
  });

  test('doctor reports failure probes without crashing', async () => {
    mockHealthyEnv();
    // git executable missing, repo undetectable, no base, no coverage artifact
    (executeModule.execute as ReturnType<typeof vi.fn>).mockResolvedValue({
      command: 'git', args: ['--version'], cwd: undefined, exitCode: 1, stdout: '', stderr: '', durationMs: 1, timedOut: false, errorCode: undefined,
    });
    (git.validateGitRepo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Not a git repository'));
    (git.detectDefaultBase as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (coverage.readCoverage as ReturnType<typeof vi.fn>).mockResolvedValue({
      available: false, coverageMap: null, error: true, reason: 'malformed',
    });
    setArgv(['doctor', '--json']);
    await main();
    expect(errorSpy).not.toHaveBeenCalled();
    const out = JSON.parse((logSpy.mock.calls[0] ?? ['{}'])[0] as string);
    expect(out.probes.find((p: { name: string }) => p.name === 'gitExecutable').status).toBe('missing');
    expect(out.probes.find((p: { name: string }) => p.name === 'gitRepo').status).toBe('error');
    expect(out.probes.find((p: { name: string }) => p.name === 'gitRepo').detail).toContain('Not a git repository');
    expect(out.probes.find((p: { name: string }) => p.name === 'defaultBase').status).toBe('missing');
    expect(out.probes.find((p: { name: string }) => p.name === 'providerAvailability').status).toBe('skipped');
    expect(out.probes.find((p: { name: string }) => p.name === 'coverageArtifact').status).toBe('malformed');
  });

  test('explain base detection failure reports error and exits 1', async () => {
    mockHealthyEnv();
    (git.detectDefaultBase as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    setArgv(['explain', '--json']);
    await main();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith('Error: Cannot auto-detect base branch. Provide --base <ref> explicitly.');
  });

  test('trace base detection failure reports error and exits 1', async () => {
    mockHealthyEnv();
    (git.detectDefaultBase as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    setArgv(['trace', '--json']);
    await main();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith('Error: Cannot auto-detect base branch. Provide --base <ref> explicitly.');
  });

  test('trace git failure propagates error and exits 1 (git span recorded, sidecar never emitted)', async () => {
    mockHealthyEnv();
    (git.validateGitRepo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Not a git repository'));
    setArgv(['trace', '--json']);
    await main();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errorSpy).toHaveBeenCalledWith('Error: Not a git repository');
    // pipeline halted before engine; no fabricated stage spans, no partial sidecar
    expect(evidence.buildEvidenceOutput).not.toHaveBeenCalled();
  });

  test('doctor sidecar never invokes the evidence engine', async () => {
    mockHealthyEnv();
    setArgv(['doctor', '--json']);
    await main();
    expect(evidence.buildEvidenceOutput).not.toHaveBeenCalled();
  });

  test('delta sidecar invokes compareFromFiles (not buildEvidenceOutput)', async () => {
    (delta.compareFromFiles as ReturnType<typeof vi.fn>).mockResolvedValue({
      command: 'delta',
      schemaVersion: '0.5',
      inputs: { baseline: { base: 'a', analysisStatus: 'complete', gate: 'NOT_EVALUATED', changedFunctions: 0 }, current: { base: 'b', analysisStatus: 'complete', gate: 'NOT_EVALUATED', changedFunctions: 0 }, thresholds: { baseline: 30, current: 30, equal: true } },
      summary: { added: 0, removed: 0, changed: 0, unchanged: 0, gateTransition: null, completenessTransition: null },
      functions: { added: [], removed: [], changed: [], unchanged: [] },
    });
    setArgv(['delta', '--baseline', 'a.json', '--current', 'b.json', '--json']);
    await main();
    expect(delta.compareFromFiles).toHaveBeenCalled();
    expect(evidence.buildEvidenceOutput).not.toHaveBeenCalled();
  });

  test('check --auto-coverage passes autoGenerated=true to engine when autoCoverage succeeds', async () => {
    mockHealthyEnv();
    (coverage.coverageArtifactExists as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    (autoCoverageModule.autoCoverage as ReturnType<typeof vi.fn>).mockReturnValue({
      generatedPaths: ['/proj/coverage/coverage-final.json'],
      hint: null,
      commands: ['npx vitest run --coverage'],
    });
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [], coverageErrorReason: undefined,
    });
    setArgv(['check', '--base', 'main', '--auto-coverage', '--json']);
    await main();
    expect(autoCoverageModule.autoCoverage).toHaveBeenCalled();
    // 7th arg of buildEvidenceOutput is autoGenerated (generation-truth)
    const call = (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(call[6]).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('check --auto-coverage passes autoGenerated=false when autoCoverage fails', async () => {
    mockHealthyEnv();
    (coverage.coverageArtifactExists as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    (autoCoverageModule.autoCoverage as ReturnType<typeof vi.fn>).mockReturnValue({
      generatedPaths: [],
      hint: 'No test runner detected',
      commands: [],
    });
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'FAILED', gate: 'FAILED', completeness: 'NOT_APPLICABLE',
      changedFunctions: [], coverageErrorReason: 'missing',
    });
    setArgv(['check', '--base', 'main', '--auto-coverage', '--json']);
    await main();
    expect(autoCoverageModule.autoCoverage).toHaveBeenCalled();
    const call = (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(call[6]).toBe(false);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test('check --auto-coverage skipped when --coverage-file provided (explicit wins)', async () => {
    mockHealthyEnv();
    (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mockResolvedValue({
      analysisStatus: 'SUCCESS', gate: 'PASS', completeness: 'COMPLETE',
      changedFunctions: [], coverageErrorReason: undefined,
    });
    setArgv(['check', '--base', 'main', '--auto-coverage', '--coverage-file', 'custom.json', '--json']);
    await main();
    expect(autoCoverageModule.autoCoverage).not.toHaveBeenCalled();
    const call = (evidence.buildEvidenceOutput as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(call[4]).toBe('custom.json'); // coverageFile arg
    expect(call[6]).toBe(false); // autoGenerated false — explicit wins
  });

  // ── in-process argv-scan + main help/version characterization (plan task 1a) ──
  // The spawn spec test/cli-help.spec.ts pins the SAME behaviors at the binary
  // boundary, but child-process runs are excluded from coverage (vitest.config
  // excludes dist/**), so they cannot move the CRAP numbers. These rows drive
  // main() in-process — the only path that reaches hasVersionFlag/hasPositionalArg
  // and the main help/version block. Every expectation below was observed FIRST
  // from a real `node dist/cli.js <argv>` spawn (see /tmp/warn-t1-caps.*); here
  // we assert on the FIRST console.log / FIRST process.exit call, which is the
  // exact in-process analog of that spawn output. process.exit is mocked to return
  // (per the existing harness at :32-45), so later calls are harness artifacts
  // and intentionally not asserted.
  describe('in-process argv scan + main help/version interception (plan task 1a)', () => {
    const firstLog = (): string => (logSpy.mock.calls[0]?.[0] as string | undefined) ?? '';
    const firstErr = (): string => (errorSpy.mock.calls[0]?.[0] as string | undefined) ?? '';
    const firstExit = (): number[] => exitSpy.mock.calls[0] as unknown[] as number[];
    const banner = formatVersion();

    test('--version prints the version banner and exits 0', async () => {
      setArgv(['--version']);
      await main();
      expect(firstLog()).toBe(banner);
      expect(firstExit()).toEqual([0]);
    });

    test('--version takes precedence over --help (version branch runs before help)', async () => {
      setArgv(['--help', '--version']);
      await main();
      expect(firstLog()).toBe(banner);
    });

    test('inline --flag=value must NOT consume a following --version slot', async () => {
      setArgv(['--format=json', '--version']);
      await main();
      expect(firstLog()).toBe(banner);
    });

    test.each(['--base', '--baseline', '--current'] as const)(
      'next-slot-only flag %s hides a flag-shaped --version value (no banner; overview help)',
      async (flag) => {
        setArgv([flag, '--version', '--help']);
        await main();
        expect(firstLog()).toMatch(/^Usage: checkchange <command>/);
        expect(logSpy).not.toHaveBeenCalledWith(banner);
        expect(firstExit()).toEqual([0]);
      },
    );

    test.each(['--provider-config', '--crap-threshold', '--coverage-file', '--format'] as const)(
      'inline-or-next flag %s hides a flag-shaped --version value (no banner; overview help)',
      async (flag) => {
        setArgv([flag, '--version', '--help']);
        await main();
        expect(firstLog()).toMatch(/^Usage: checkchange <command>/);
        expect(logSpy).not.toHaveBeenCalledWith(banner);
        expect(firstExit()).toEqual([0]);
      },
    );

    test('a value slot may itself look like a flag (--base --help → overview)', async () => {
      setArgv(['--base', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange <command>/);
      expect(firstExit()).toEqual([0]);
    });

    test('check --help falls through to parseCliArgs (check help, exit 0)', async () => {
      setArgv(['check', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange check/);
      expect(firstExit()).toEqual([0]);
    });

    test('check --base --version --help: --version hidden in value slot, check help falls through', async () => {
      setArgv(['check', '--base', '--version', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange check/);
      expect(logSpy).not.toHaveBeenCalledWith(banner);
      expect(firstExit()).toEqual([0]);
    });

    test('doctor --help prints command help (exit 0)', async () => {
      setArgv(['doctor', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange doctor/);
      expect(firstExit()).toEqual([0]);
    });

    test('bogus --help reports Unknown command (exit 1)', async () => {
      setArgv(['bogus', '--help']);
      await main();
      expect(firstErr()).toBe('Error: Unknown command');
      expect(firstExit()).toEqual([1]);
    });

    test('flag-first --help with only value-slot args prints overview', async () => {
      setArgv(['--base', 'HEAD', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange <command>/);
      expect(firstExit()).toEqual([0]);
    });

    test('flag-first --help with a stray positional prints check help', async () => {
      setArgv(['--base', 'HEAD', 'bogus', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange check/);
      expect(firstExit()).toEqual([0]);
    });

    test('inline flag without = consumes the next slot (bogus hidden → overview)', async () => {
      setArgv(['--coverage-file', 'bogus', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange <command>/);
      expect(firstExit()).toEqual([0]);
    });

    test('inline flag with = must NOT consume the next token (bogus is positional → check help)', async () => {
      setArgv(['--coverage-file=x.json', 'bogus', '--help']);
      await main();
      expect(firstLog()).toMatch(/^Usage: checkchange check/);
      expect(firstExit()).toEqual([0]);
    });
  });
});