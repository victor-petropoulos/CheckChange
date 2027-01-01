#!/usr/bin/env node
import { validateGitRepo, resolveBaseRef, getChangedIntervals, detectDefaultBase } from './git.js';
import { buildEvidenceOutput, initProviderConfig } from './evidence.js';
import { readCoverage, coverageArtifactExists } from './coverage.js';
import { autoCoverage } from './auto-coverage.js';
import { registerCachedProviders, getCacheWarnings, clearCacheWarnings } from './cache.js';
import { execute, TraceRun } from './execute.js';
import { FORMATS, format, type EvidenceOutputShape as FormatterOutputShape, type FormatType } from './formatters/index.js';
import { compareFromFiles } from './delta.js';
import { resolveRunner, detectStack, createInstallPlan, promptApproval, executeInstallPlan, flushConfigUpdates, verifyInstall, type PrepareOptions, type DetectedStack, type InstallPlan, type PromptApprovalResult, type ExecuteResult, type InstallActionResult, type VerifyReport, type VerifyAnalyzer } from './providers/index.js';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatHelpText, formatHelpJson, formatVersion } from './help.js';
import { probeDotnetSdk } from './complexity-providers/csharpDescriptorProvider.js';
import { writeRunLog } from './runlog.js';

// Subcommand dispatcher (check|doctor|explain|trace|delta). Legacy check path
// output is byte-identical to the pre-dispatcher CLI; doctor/explain/trace/delta
// emit sidecar diagnostics only — never EvidenceOutput-shaped data.
const SUBCOMMANDS = ['check', 'doctor', 'explain', 'trace', 'delta', 'prepare-repo'] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

// File extensions that map to a registered provider (evidence.ts registerProvider).
// Replaced by config-derived set after initProviderConfig() in runDoctor/runCheck.
let SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.cs']);

export interface CheckArgs {
  base: string | null;
  json: boolean;
  /** @deprecated --cache is a no-op; caching is enabled by default. */
  cache?: boolean;
  noCache?: boolean;
  autoCoverage?: boolean;
  noAutoCoverage?: boolean;
  crapThreshold: number;
  coverageFile: string | undefined;
  format?: FormatType;
  verbose: boolean;
  providerConfig?: string;
  allowExternalConfig: boolean;
  /** --no-log: suppress the .checkchange/ run log (default: logging on). */
  noLog?: boolean;
  /** --log-max <bytes>: cap one run log; oversized reports write a stub. */
  logMax?: number;
  /** --log-retention <N>: keep at most N run logs, pruning the oldest. */
  logRetention?: number;
}

/**
 * Parses command line arguments for the `check` subcommand.
 * Returns parsed args or prints error and exits.
 */
/** Require value from next argv slot (space form only). Exits on missing. */
function nextValue(argv: string[], i: number, name: string): [string, number] {
  if (i + 1 >= argv.length) {
    console.error(`Error: ${name} requires a value`);
    process.exit(1);
  }
  return [argv[i + 1]!, i + 1];
}

/** Require value from `--flag=value` or next argv slot. Exits on missing/empty-ish. */
function splitValue(argv: string[], i: number, name: string): [string, number] {
  const parts = argv[i]!.split('=');
  if (parts.length > 1) return [parts[1]!, i];
  return nextValue(argv, i, name);
}

// A1: main() needs to know whether --version was passed as a flag. A plain
// `args.includes('--version')` is positionally blind, so a value-taking flag's
// value slot is mistaken for the flag (`check --base --version` printed the
// version instead of resolving `--version` as the base ref). Skip value slots.
// Mirrors how each subcommand consumes them: --base is exact-match next-slot in
// parseCliArgs (check); --baseline/--current are exact-match next-slot in
// runDelta; doctor/explain/trace take --provider-config/--crap-threshold/
// --coverage-file/--format and explain/trace also --base as inline-or-next.
const VALUE_FLAGS_NEXT_SLOT_ONLY: ReadonlySet<string> = new Set([
  '--base',
  '--baseline',
  '--current',
]);
const VALUE_FLAGS_INLINE_OR_NEXT: readonly string[] = [
  '--provider-config',
  '--crap-threshold',
  '--coverage-file',
  '--format',
];
// Allowed value flags for the two commands that share a flag set (explain/trace).
const EXPLAIN_TRACE_VALUE_FLAGS: readonly string[] = ['--base', '--crap-threshold', '--coverage-file'];

interface ArgvShape {
  hasVersion: boolean;
  hasPositional: boolean;
}

// One pass, two questions: the duplication was the loop, not the data.
// A1 asks "was --version passed as a flag?"; A2 asks "is there a positional
// argument at all?" — the dispatcher resolves any argv whose first token is
// not a subcommand to `check` (see main()), so `--base HEAD bogus --help` (a
// stray positional) must print CHECK help, while `--base HEAD --help` (no
// positional) has no subcommand and keeps the overview. Neither question
// short-circuits the walk: A1 must keep going past a bare token, since
// `check bogus --version` puts the flag after one.
function scanArgv(args: string[]): ArgvShape {
  let hasVersion = false;
  let hasPositional = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (VALUE_FLAGS_NEXT_SLOT_ONLY.has(arg)) {
      i += 1; // --version here is the base ref, not the flag
    } else if (VALUE_FLAGS_INLINE_OR_NEXT.some((flag) => arg.startsWith(flag))) {
      if (!arg.includes('=')) i += 1;
    } else if (arg === '--version') {
      hasVersion = true;
    } else if (!arg.startsWith('-')) {
      hasPositional = true;
    }
  }
  return { hasVersion, hasPositional };
}

// A3: doctor/explain/trace used to accept any stray flag silently (argv.includes
// never rejected), so `doctor --format sarif` ran as if --format were
// absent. delta/prepare-repo already reject; this makes the other three agree.
// Value slots are skipped by the loop below (same convention as scanArgv); a
// bare value flag like `--base --json` is not "Unknown option" here — the
// value parser (flagValueInlineOrNext) reports `requires a value` instead.
function assertKnownFlags(
  argv: string[],
  allowedValueFlags: readonly string[],
  allowedBooleans: readonly string[],
): void {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('-')) continue; // value slot or ruleId positional
    const inline = arg.includes('=');
    const name = inline ? arg.slice(0, arg.indexOf('=')) : arg;
    if (allowedValueFlags.includes(name)) {
      if (!inline) i += 1;
    } else if (!allowedBooleans.includes(arg)) {
      throw new Error(`Unknown option ${arg}`);
    }
  }
}

function parseCrapThreshold(value: string): number {
  const parsed = parseFloat(value);
  if (!isFinite(parsed) || parsed < 0) {
    console.error('Error: --crap-threshold must be a finite non-negative number');
    process.exit(1);
  }
  return parsed;
}

/** --log-max / --log-retention values: positive integers, else usage error (CheckTest parsePositiveInt idiom). */
function parsePositiveIntFlag(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    console.error(`Error: ${name} must be a positive integer`);
    process.exit(1);
  }
  return parsed;
}

function parseCoverageFile(value: string): string {
  if (value === '') {
    console.error('Error: --coverage-file requires a value');
    process.exit(1);
  }
  return value;
}

function parseFormat(value: string): FormatType {
  if (value === '') {
    console.error('Error: --format requires a value');
    process.exit(1);
  }
  if (!(FORMATS as readonly string[]).includes(value)) {
    console.error(`Error: Unknown --format value: ${value}`);
    process.exit(1);
  }
  return value as FormatType;
}

export function parseCliArgs(argv: string[] = process.argv.slice(2)): CheckArgs {
  let base: string | null = null;
  let json = false;
  let cache = false; // legacy --cache: parsed for backward compat, no-op (cache is default-on)
  let noCache = false;
  let autoCoverage = false;
  let noAutoCoverage = false;
  let help = false;
  let verbose = false;
  let crapThreshold = 30; // default
  let coverageFile: string | undefined; // optional --coverage-file <path>
  let format: FormatType | undefined; // optional --format github|junit|sarif
  let providerConfigPath: string | undefined; // optional --provider-config <path>
  let allowExternalConfig = false;
  let noLog = false; // --no-log: suppress the run log (default: logging on)
  let logMax: number | undefined; // --log-max <bytes>
  let logRetention: number | undefined; // --log-retention <N>
  const positionals: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === '--no-cache') {
      noCache = true;
    }
    else if (arg === '--cache') {
      cache = true; // deprecated no-op: still parses, cache is enabled by default
    }
    else if (arg === '--auto-coverage') {
      autoCoverage = true;
    }
    else if (arg === '--no-auto-coverage') {
      noAutoCoverage = true;
    }
    else if (arg === '--base') {
      [base, i] = nextValue(argv, i, '--base');
    }
    else if (arg === '--json') {
      json = true;
    }
    else if (arg === '--help') {
      help = true;
    }
    else if (arg === '--verbose' || arg === '--debug') {
      verbose = true;
    }
    else if (arg === '--allow-external-config') {
      allowExternalConfig = true;
    }
    else if (arg.startsWith('--provider-config')) {
      const [v, next] = splitValue(argv, i, '--provider-config');
      providerConfigPath = v;
      i = next;
    }
    else if (arg.startsWith('--crap-threshold')) {
      const [v, next] = splitValue(argv, i, '--crap-threshold');
      crapThreshold = parseCrapThreshold(v);
      i = next;
    }
    else if (arg.startsWith('--coverage-file')) {
      const [v, next] = splitValue(argv, i, '--coverage-file');
      coverageFile = parseCoverageFile(v);
      i = next;
    }
    else if (arg.startsWith('--format')) {
      const [v, next] = splitValue(argv, i, '--format');
      format = parseFormat(v);
      i = next;
    }
    else if (arg === '--no-log') {
      noLog = true;
    }
    else if (arg.startsWith('--log-max')) {
      const [v, next] = splitValue(argv, i, '--log-max');
      logMax = parsePositiveIntFlag(v, '--log-max');
      i = next;
    }
    else if (arg.startsWith('--log-retention')) {
      const [v, next] = splitValue(argv, i, '--log-retention');
      logRetention = parsePositiveIntFlag(v, '--log-retention');
      i = next;
    }
    else if (arg.startsWith('-')) {
      console.error(`Error: Unknown option ${arg}`);
      process.exit(1);
    }
    else {
      positionals.push(arg);
    }
    i++;
  }
  if (help) {
    console.log(renderHelp('check', argv));
    process.exit(0);
  }

  // Validate positional command must be exactly "check"
  if (positionals.length !== 1 || positionals[0] !== 'check') {
    console.error('Error: Command must be "check"');
    process.exit(1);
  }
  return { base, json, crapThreshold, coverageFile, verbose, allowExternalConfig, ...(cache ? { cache: true } : {}), ...(noCache ? { noCache: true } : {}), ...(autoCoverage ? { autoCoverage: true } : {}), ...(noAutoCoverage ? { noAutoCoverage: true } : {}), ...(format === undefined ? {} : { format }), ...(providerConfigPath === undefined ? {} : { providerConfig: providerConfigPath }), ...(noLog ? { noLog: true } : {}), ...(logMax !== undefined ? { logMax } : {}), ...(logRetention !== undefined ? { logRetention } : {}) };
}

// Shape of buildEvidenceOutput as consumed by the CLI. EvidenceOutput has no
// single exported type, and nocheck inference yields a per-path union; the CLI
// reads a stable subset only (no schema fields invented).
interface EvidenceOutputShape {
  analysisStatus: string;
  gate: 'PASS' | 'WARN' | 'NOT_EVALUATED' | 'FAILED';
  completeness: string;
  changedFunctions: Array<Record<string, unknown>>;
  ruleResults: Array<{ ruleId: string; result: string }>;
  capabilities: Record<string, string>;
  coverageErrorReason?: string;
  // `lineage` is the ONLY place a provider degradation code (e.g.
  // `csharp-analysis-failed`) reaches the CLI — it rides in the complexity stage's
  // `inputs.degradationCodes` (src/evidence.ts), never on the per-function `source`.
  // The CLI reads that existing key; it does not invent a new output field.
  diagnostics?: {
    quality?: { complexity?: string; coverage?: string };
    lineage?: { stage: string; inputs: Record<string, unknown> }[];
    parseFailures?: { file: string; category: string; message: string }[];
  };
}

/**
 * H2: the degradation codes behind the complexity stage's fallback, in
 * first-seen order. Empty for a native TypeScript run (the key is spread in only
 * when non-empty), so the text path below stays byte-identical there.
 */
function degradationCodes(output: EvidenceOutputShape): string[] {
  const entry = output.diagnostics?.lineage?.find((l) => l.stage === 'complexity');
  const codes = entry?.inputs.degradationCodes;
  return Array.isArray(codes) ? (codes as string[]) : [];
}

/**
 * Auto-detect base reference. If base is non-null returns it directly,
 * otherwise tries detectDefaultBase. Exits on failure.
 */
export async function detectBase(base: string | null, verbose: boolean): Promise<string> {
  if (base === null) {
    const detectedBase = await detectDefaultBase(verbose);
    if (detectedBase === null) {
      console.error('Error: Cannot auto-detect base branch (tried origin/master, origin/main, master, main). Provide --base <ref> explicitly.');
      process.exit(1);
    }
    base = detectedBase;
  }
  return base;
}

/**
 * P7: additive text-path summary counts. Empty ruleResults emit no 0/0.
 */
function summaryCounts(output: EvidenceOutputShape): string {
  const ruleResults = output.ruleResults ?? [];
  let suffix = `, Completeness: ${output.completeness}`;
  if (ruleResults.length > 0) {
    const evaluated = ruleResults.filter((r) => r.result === 'PASS' || r.result === 'WARN').length;
    suffix += `, Evaluated: ${evaluated}/${ruleResults.length}`;
  }
  return suffix;
}

/**
 * Emit check output: verbose diagnostics, formatter, JSON/summary, and
 * FAILED status handling + exit code. Preserves byte-identical output
 * from pre-dispatcher CLI.
 */
export function formatOutput(
  output: EvidenceOutputShape,
  opts: CheckArgs,
  resolvedBase: string,
  cacheEnabled: boolean
): void {
  if (opts.verbose) {
    console.error(`[verbose] analysisStatus=${output.analysisStatus} gate=${output.gate} completeness=${output.completeness} changedFunctions=${output.changedFunctions.length}`);
    // Cache-provider warnings (parse/conversion skips) buffer in cache.ts; the
    // CLI owns routing — emit under the existing --verbose path only.
    if (cacheEnabled) {
      for (const warning of getCacheWarnings()) {
        console.error(`[verbose] ${warning}`);
      }
      clearCacheWarnings();
    }
  }
  // Formatter sidecar: emitted as a separate console.log when --format present.
  // Cast: cli's EvidenceOutputShape (this file), a stable subset, is structurally
  // assignable to the formatter's clone modulo narrower field types — aliased
  // above to keep the runtime shape unchanged (no field invented).
  if (opts.format) {
    console.log(format(output as unknown as FormatterOutputShape, opts.format, { cwd: process.cwd() }));
  }
  // Output JSON if --json flag is set
  if (opts.json) {
    console.log(JSON.stringify(output, null, 2));
  }
  else {
    // For WP1, we primarily want JSON, but let's output a simple summary if not JSON
    console.log(`Analysis complete. Base: ${resolvedBase}, Changed functions: ${output.changedFunctions.length}, Gate: ${output.gate}${summaryCounts(output)}`);
    // H2: a FALLBACK complexity stage is otherwise invisible in the text path —
    // the run reports PASS/NOT_EVALUATED over approximate measurements. Warn on
    // stderr (stdout stays the machine-readable summary); nothing is printed when
    // no degradation code exists, so a native TypeScript run is unchanged.
    for (const code of degradationCodes(output)) {
      console.error(`Warning: complexity measurement degraded (${code}) — results are approximate`);
    }
    const parseFailures = output.diagnostics?.parseFailures ?? [];
    if (parseFailures.length > 0) {
      console.error(`Warning: ${parseFailures.length} changed file(s) failed to parse — analysis is incomplete`);
      if (opts.verbose) {
        for (const pf of parseFailures) {
          console.error(`[verbose] parse failure (${pf.category}) ${pf.file}: ${pf.message}`);
        }
      }
    }
  }
  if (output.analysisStatus === 'FAILED') {
    if (output.coverageErrorReason === 'missing') {
      console.error('Error: coverage artifact missing');
    } else if (output.coverageErrorReason === 'malformed') {
      console.error('Error: coverage artifact malformed');
    } else {
      console.error('Error: coverage artifact malformed');
    }
    process.exit(1);
    return;
  }
  let exitCode = 0;
  if (output.analysisStatus === 'SUCCESS' && output.gate !== 'PASS' && output.gate !== 'NOT_EVALUATED') {
    exitCode = 1;
  }
  else if (output.analysisStatus === 'UNSUPPORTED') {
    // NOT_EVALUATED / PASS → exit 0; WARN → exit 1. (gate is never null post-0.5.0)
    if (output.gate === 'WARN') {
      exitCode = 1;
    }
  }
  process.exit(exitCode);
}

/**
 * Cache gate (auto-cache 2026-12-21): default-on; opt out with --no-cache or
 * CHECKCHANGE_CACHE=0. Legacy --cache and CHECKCHANGE_CACHE=1 remain accepted
 * no-ops (cache is already on). CHECKCHANGE_CACHE_DIR is orthogonal (cache.ts).
 */
export function resolveCacheEnabled(
  opts: Pick<CheckArgs, 'noCache'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (opts.noCache === true) return false;
  return env.CHECKCHANGE_CACHE !== '0';
}

/**
 * The `check` subcommand. Body (messages, exit codes, output) preserved
 * byte-identical from the pre-dispatcher CLI.
 */
async function runCheck(args: string[]): Promise<void> {
  const opts = parseCliArgs(args);
  // Init provider config (--provider-config flag > repo root > builtin)
  const { registry } = initProviderConfig(opts.providerConfig, opts.allowExternalConfig);
  SUPPORTED_EXTENSIONS = new Set(registry.keys());
  // Auto-detect base if not provided
  const base = await detectBase(opts.base, opts.verbose);
  // Validate git repo
  await validateGitRepo();
  // Resolve base ref
  const resolvedBase = await resolveBaseRef(base);
  // Get changed intervals
  const { intervals } = await getChangedIntervals(resolvedBase);
  // Incremental caching default-on (auto-cache 2026-12-21): opt out with
  // --no-cache or CHECKCHANGE_CACHE=0. Legacy --cache / CHECKCHANGE_CACHE=1
  // parse as no-ops. CHECKCHANGE_CACHE_DIR stays orthogonal (src/cache.ts).
  const cacheEnabled = resolveCacheEnabled(opts);
  if (cacheEnabled) {
    registerCachedProviders();
  }
  // Auto-coverage: implicit default when no coverage artifact exists; --auto-coverage is a
  // redundant alias, --no-auto-coverage disables both. Explicit --coverage-file always wins
  // (skip auto). On fail: fall back to absent path (never forced FAILED).
  let coverageFile = opts.coverageFile;
  let autoGenerated = false; // ponytail: generation-truth, not flag-truth (fixes C1 regression)
  if (!coverageFile && opts.noAutoCoverage !== true && !(await coverageArtifactExists(process.cwd()))) {
    const cwd = process.cwd();
    const { generatedPaths, hint, commands } = autoCoverage(cwd);
    for (const command of commands) {
      console.error(`[auto-coverage] Running ${command} (pass --no-auto-coverage to disable automatic coverage generation)`);
    }
    if (generatedPaths.length > 0) {
      // Leave coverageFile undefined so readCoverage auto-detect merges all per-language artifacts.
      autoGenerated = true;
    }
    if (hint) {
      console.error(`[auto-coverage] ${hint}`);
    }
  }
  // Build evidence output using composed providers
  const trace = new TraceRun();
  const output = await buildEvidenceOutput(resolvedBase, intervals, process.cwd(), opts.crapThreshold, coverageFile, trace, autoGenerated);
  // Run log (default on; --no-log suppresses). Never throws: a failure prints
  // a stderr warning and leaves stdout/exit-code behavior untouched.
  if (opts.noLog !== true) {
    const ruleResults = output.ruleResults ?? [];
    const evaluatedCount = ruleResults.filter((r) => r.result === 'PASS' || r.result === 'WARN').length;
    const warning = writeRunLog(
      process.cwd(),
      JSON.stringify(output),
      {
        // Q-A2: repo label = cwd basename, overridable via CHECKCHANGE_REPO_LABEL.
        repo: process.env.CHECKCHANGE_REPO_LABEL ?? path.basename(path.resolve(process.cwd())),
        base: resolvedBase,
        gate: output.gate,
        completeness: output.completeness,
        evaluatedCount,
        notEvaluatedCount: ruleResults.length - evaluatedCount,
        crapThreshold: opts.crapThreshold,
        correlationId: trace.correlationId,
        analysisStatus: output.analysisStatus,
      },
      {
        ...(opts.logMax !== undefined ? { maxBytes: opts.logMax } : {}),
        ...(opts.logRetention !== undefined ? { retention: opts.logRetention } : {}),
      },
    );
    if (warning !== undefined) {
      console.error(warning);
    }
  }
  formatOutput(output as unknown as EvidenceOutputShape, opts, resolvedBase, cacheEnabled);
}

interface DoctorProbe {
  name: string;
  status: string;
  detail?: string;
  remediation?: string;
}

function probe(name: string, status: string, detail?: string, remediation?: string): DoctorProbe {
  return {
    name,
    status,
    ...(detail === undefined ? {} : { detail }),
    ...(remediation === undefined ? {} : { remediation }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Announce-only: the packaged skill is reported, never copied or installed.
// moduleDir is src/ (repo dev) or dist/ (published package); both parents are
// the package root. Same idiom as src/evidence.ts:78 and src/help.ts:314.
export function agentSkillCandidate(moduleDir: string): string {
  return path.resolve(moduleDir, '..', '.agents', 'skills', 'using-checkchange', 'SKILL.md');
}

export function agentSkillProbe(moduleDir: string): DoctorProbe {
  const candidate = agentSkillCandidate(moduleDir);
  return fs.existsSync(candidate)
    ? probe('agentSkill', 'present', candidate)
    : probe(
        'agentSkill',
        'absent',
        'skill not found next to the installed CLI',
        'reinstall checkchange; the npm package bundles .agents/skills/using-checkchange/SKILL.md',
      );
}

// GAP 5: the .NET/Coverlet half of the coverageArtifact remediation. The command
// is the builtin DOTNET_RUNNER command (src/providers/config.ts:94) and the
// artifact note is honest about the GUID directory readCoverage actually scans
// (src/coverage.ts:491) — no literal path can name it.
const DOTNET_COVERAGE_HINT =
  ' or `dotnet test --collect:"XPlat Code Coverage"` (C#/Coverlet — scanned at TestResults/<guid>/coverage.cobertura.xml)';

/**
 * `doctor` subcommand: environment probes. Reuses existing validate/detect
 * helpers and covered read paths (readCoverage applies MAX_SIZE + path guards);
 * no analysis engine duplication.
 */
async function runDoctor(argv: string[]): Promise<void> {
  assertKnownFlags(argv, ['--provider-config'], ['--json', '--allow-external-config']);
  const json = argv.includes('--json');
  // --provider-config is inline-or-next; a bare flag now errors instead of
  // silently treating the following token (e.g. --json) as a path.
  const providerConfigPath = flagValueInlineOrNext(argv, '--provider-config');
  const allowExternalConfig = argv.includes('--allow-external-config');
  const { registry, source: providerSource } = initProviderConfig(providerConfigPath, allowExternalConfig);
  SUPPORTED_EXTENSIONS = new Set(registry.keys());
  const cwd = process.cwd();
  const probes: DoctorProbe[] = [];

  // 1. git executable availability
  const gitVersion = await execute('git', ['--version'], { cwd });
  const gitAvailable = gitVersion.exitCode === 0;
  probes.push(
    gitAvailable
      ? probe('gitExecutable', 'ok')
      : probe('gitExecutable', 'missing', undefined, 'git executable not found — install git and ensure it is on your PATH.'),
  );

  // 2. repository detection (reuse validateGitRepo)
  try {
    await validateGitRepo(cwd);
    probes.push(probe('gitRepo', 'ok'));
  } catch (error) {
    probes.push(probe('gitRepo', 'error', errorMessage(error), 'not a git repository (or git unavailable) — run from a repo root, or initialize one with `git init`.'));
  }

  // 3. default base detection (reuse detectDefaultBase)
  const base = await detectDefaultBase(false, cwd);
  probes.push(
    base === null
      ? probe('defaultBase', 'missing', undefined, 'no base ref could be auto-detected — pass `--base <ref>` (e.g. `--base main`).')
      : probe('defaultBase', 'ok', base)
  );

  // 4. provider availability: changed-file extensions map to a registered provider
  if (base !== null) {
    try {
      const { intervals } = await getChangedIntervals(base, cwd);
      const exts = [...intervals.keys()].map((f) => path.extname(f));
      const unsupported = exts.filter((e) => !SUPPORTED_EXTENSIONS.has(e));
        if (exts.length === 0) {
          probes.push(probe('providerAvailability', 'no-changed-files', undefined, 'no changed files detected against the base — stage a change and re-run (`git status` / `git diff --stat`). An empty diff is a valid stop: there is nothing to assess.'));
        } else if (unsupported.length === 0) {
          // Show per-language source attribution
          const extSet = [...new Set(exts)];
          const langAttributions = extSet.map((e) => {
            const r = registry.get(e);
            return r ? `${r.language} (${r.source})` : e;
          });
          probes.push(probe('providerAvailability', 'ok', langAttributions.join(', ')));
        } else {
          probes.push(probe('providerAvailability', 'partial', `unsupported: ${[...new Set(unsupported)].join(',')}, source: ${providerSource ?? 'unknown'}`, 'some changed extensions have no registered provider — add a provider config (`--provider-config`) or restrict changes to supported file types.'));
        }
    } catch (error) {
      probes.push(probe('providerAvailability', 'error', errorMessage(error), 'failed to compute changed files — verify the base ref and that your git state is healthy.'));
    }
  } else {
    probes.push(probe('providerAvailability', 'skipped', 'no base resolved', 'no base ref was resolved — pass `--base <ref>` so changed files can be detected.'));
  }

  // 5. coverage artifact presence (reuse readCoverage — LCOV guards inside)
  const coverage = await readCoverage(cwd);
  let note: string;
  // GAP 5: the Coverlet command is only meaningful when a C# runner is in scope,
  // so the remediation stays byte-identical to the pre-C# text for a JS/TS-only
  // repo. `rr` is resolved once and reused by BOTH the note and this condition.
  let csharpInScope = false;
  try {
    const rr = resolveRunner(cwd, registry);
    csharpInScope = rr.has('csharp');
    note = rr.size > 0
      ? ' Detected runners: ' + [...rr.entries()].map(([l, r]) => l + '->' + r.command.join(' ')).join('; ')
      : ' No test runner detected for this repo layout.';
  } catch (error) {
    note = ' Runner detection failed (' + errorMessage(error) + ').';
  }
  probes.push(
    coverage.error
      ? probe('coverageArtifact', 'malformed', coverage.reason ?? '', 'coverage artifact present but could not be parsed — inspect it and regenerate a valid coverage JSON (e.g. `npx vitest run --coverage`).')
      : coverage.available
        ? probe('coverageArtifact', 'present')
        : probe('coverageArtifact', 'missing', undefined, 'coverage artifact not found — generate one: `npx vitest run --coverage` (JS/TS) or `coverage run -m pytest && coverage json` (Python)' + (csharpInScope ? DOTNET_COVERAGE_HINT : '') + ', then pass `--coverage-file <path>.`' + note),
  );

  // 6. .NET SDK usability for C# (GAP 4). The CSharpDiagnostic computed by the
  // provider has NO consumer in src/ — `describe()` was its only sink — so the
  // fix proposal never reached the user. Reuse the provider's memoised
  // `probeDotnetSdk()`; cli.ts spawns nothing itself (no second `dotnet
  // --version`, which the memo at csharpDescriptorProvider.ts:132 exists to
  // prevent). Status and fix are passed through verbatim, never re-invented.
  const sdk = probeDotnetSdk();
  probes.push(
    sdk.available
      ? probe('csharpSdk', 'ok', sdk.version ?? undefined)
      : probe('csharpSdk', 'unfixable', sdk.diagnostic?.detail, sdk.diagnostic?.fix),
  );

  // 7. packaged agent skill (informational: no install, no exit-code impact)
  probes.push(agentSkillProbe(path.dirname(fileURLToPath(import.meta.url))));

  if (json) {
    console.log(JSON.stringify({ command: 'doctor', probes }, null, 2));
  } else {
    for (const p of probes) {
      console.log(`${p.name}: ${p.status}${p.detail !== undefined ? ` (${p.detail})` : ''}`);
      if (p.remediation !== undefined) {
        console.log(`  ↳ ${p.remediation}`);
      }
    }
  }
}

/**
 * Reads a value-taking flag in either `--flag=value` or `--flag value` form.
 * Absent flag → undefined. Present without a value (missing next slot, or the
 * next slot is another flag) → throws; main maps it to `Error: ...` + exit 1.
 */
function flagValueInlineOrNext(argv: string[], name: string): string | undefined {
  const inlinePrefix = `${name}=`;
  const index = argv.findIndex((arg) => arg === name || arg.startsWith(inlinePrefix));
  if (index === -1) return undefined;
  const arg = argv[index]!;
  if (arg.startsWith(inlinePrefix)) {
    // `--base=` is an empty value, same as a bare flag: reject rather than
    // silently default (parseCliArgs rejects empty --coverage-file the same way).
    const value = arg.slice(inlinePrefix.length);
    if (value === '') {
      throw new Error(`${name} requires a value`);
    }
    return value;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

/** The output fields the provider-source derivations read (narrow, so any evidence shape fits). */
type ProviderSource = Pick<EvidenceOutputShape, 'diagnostics' | 'capabilities'>;

/**
 * Provider source for the complexity measurement: the engine-reported quality
 * wins; otherwise infer it from the complexity stage capability.
 */
function deriveComplexity(output: ProviderSource): string {
  return (
    output.diagnostics?.quality?.complexity ??
    (output.capabilities?.complexity === 'failed' ? 'UNAVAILABLE' : 'NATIVE')
  );
}

/**
 * Coverage quality: the engine-reported value wins; otherwise DIRECT only when
 * the coverage artifact was actually available.
 */
function deriveCoverageQuality(output: ProviderSource): string {
  return (
    output.diagnostics?.quality?.coverage ??
    (output.capabilities?.coverageArtifact === 'available' ? 'DIRECT' : 'UNAVAILABLE')
  );
}

/** Reason the score fell back to null, from the run's status and coverage quality. */
function deriveFallback(analysisStatus: string, coverageQuality: string): string {
  if (analysisStatus === 'UNSUPPORTED') return 'analysis skipped — unsupported source';
  if (coverageQuality === 'DIRECT') return 'none — coverage direct evidence used';
  return 'coverage direct evidence absent — score null (INV-01: null, not 0%)';
}

/**
 * `explain` subcommand: prints provider/input/threshold/fallback derivation for
 * a real run. Reuses the analysis engine (buildEvidenceOutput) — no duplicated
 * derivation logic. Optional ruleId positional filters rule results.
 */
async function runExplain(argv: string[]): Promise<void> {
  assertKnownFlags(argv, EXPLAIN_TRACE_VALUE_FLAGS, ['--json']);
  const json = argv.includes('--json');
  const ruleId = argv.find((a) => !a.startsWith('-'));
  const rawThreshold = flagValueInlineOrNext(argv, '--crap-threshold');
  const threshold = rawThreshold === undefined ? 30 : parseCrapThreshold(rawThreshold);
  const baseArg = flagValueInlineOrNext(argv, '--base');
  const coverageFile = flagValueInlineOrNext(argv, '--coverage-file');

  const base = baseArg ?? (await detectDefaultBase(false));
  if (base === null) {
    throw new Error('Cannot auto-detect base branch. Provide --base <ref> explicitly.');
  }
  await validateGitRepo();
  const resolvedBase = await resolveBaseRef(base);
  const { intervals } = await getChangedIntervals(resolvedBase);
  const output = await buildEvidenceOutput(resolvedBase, intervals, process.cwd(), threshold, coverageFile);

  const complexity = deriveComplexity(output);
  const coverageQuality = deriveCoverageQuality(output);
  const fallback = deriveFallback(output.analysisStatus, coverageQuality);

  const ruleResults =
    ruleId === undefined
      ? output.ruleResults
      : output.ruleResults.filter((r: { ruleId: string }) => r.ruleId === ruleId);

  const derivation = {
    command: 'explain',
    ruleId: ruleId ?? 'changed-function-high-crap',
    threshold,
    input: {
      base: resolvedBase,
      changedFiles: intervals.size,
      changedFunctionCount: output.changedFunctions.length,
      coverageFile: coverageFile ?? null,
    },
    provider: { complexity, coverage: coverageQuality },
    fallback,
    ruleResults,
  };

  if (json) {
    console.log(JSON.stringify(derivation, null, 2));
  } else {
    console.log(`explain ${derivation.ruleId}`);
    console.log(`  threshold: ${threshold}`);
    console.log(`  base: ${base} (resolved ${resolvedBase})`);
    console.log(`  input: ${derivation.input.changedFiles} changed file(s), ${derivation.input.changedFunctionCount} changed function(s)`);
    console.log(`  providers: complexity=${complexity} coverage=${coverageQuality}`);
    console.log(`  fallback: ${fallback}`);
    console.log(`  rule results: ${ruleResults.length}`);
  }
}

/**
 * `trace` subcommand: runs the real pipeline end-to-end under an in-memory
 * TraceRun and emits a span sidecar (stage/durationMs/status + correlation ID).
 * Timing lives only here — the deterministic EvidenceOutput
 * (evidence-contract.md:341) carries no timing, so `check --json` is unchanged.
 */
async function runTrace(argv: string[]): Promise<void> {
  assertKnownFlags(argv, EXPLAIN_TRACE_VALUE_FLAGS, ['--json']);
  const json = argv.includes('--json');
  const rawThreshold = flagValueInlineOrNext(argv, '--crap-threshold');
  const threshold = rawThreshold === undefined ? 30 : parseCrapThreshold(rawThreshold);
  const baseArg = flagValueInlineOrNext(argv, '--base');
  const coverageFile = flagValueInlineOrNext(argv, '--coverage-file');

  const base = baseArg ?? (await detectDefaultBase(false));
  if (base === null) {
    throw new Error('Cannot auto-detect base branch. Provide --base <ref> explicitly.');
  }

  const trace = new TraceRun();
  const { resolvedBase, intervals } = await traceGitStage(base, trace);
  await buildEvidenceOutput(resolvedBase, intervals, process.cwd(), threshold, coverageFile, trace);

  const status = { command: 'trace', correlationId: trace.correlationId, spans: trace.spans, warnings: trace.warnings };
  if (json) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(`trace: ${trace.correlationId} — ${trace.spans.length} span(s)`);
    for (const warning of trace.warnings) {
      console.log(`warning: [${warning.source}] ${warning.message}`);
    }
  }
}

/**
 * Times the git pipeline stage (validate → resolve base → changed intervals)
 * into the trace run. Same call sequence as runCheck: no duplicated logic.
 */
async function traceGitStage(
  base: string,
  trace: TraceRun
): Promise<{ resolvedBase: string; intervals: Map<string, Array<{ start: number; end: number }>> }> {
  const gitStart = Date.now();
  try {
    await validateGitRepo();
    const resolvedBase = await resolveBaseRef(base, undefined, trace);
    const { intervals } = await getChangedIntervals(resolvedBase, undefined, trace);
    trace.recordStage('git', Date.now() - gitStart, 'ok');
    return { resolvedBase, intervals };
  } catch (error) {
    trace.recordStage('git', Date.now() - gitStart, 'error');
    throw error;
  }
}

/**
 * `delta` subcommand: compares two EvidenceOutput runs (file-pair mode) via
 * compareFromFiles. Emits the DeltaOutput sidecar only — never
 * EvidenceOutput-shaped data; gate semantics frozen (Q6, mem:44649).
 */
async function runDelta(argv: string[]): Promise<void> {
  let json = false;
  let baseline: string | undefined;
  let current: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
    }
    else if (arg === '--baseline' || arg === '--current') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        throw new Error(`${arg} requires a value`);
      }
      i++;
      if (arg === '--baseline') baseline = value;
      else current = value;
    }
    else {
      throw new Error(`Unknown option ${arg}`);
    }
  }
  if (baseline === undefined) {
    throw new Error('--baseline <path> is required');
  }
  if (current === undefined) {
    throw new Error('--current <path> is required');
  }
  const delta = await compareFromFiles(baseline, current);
  if (json) {
    console.log(JSON.stringify(delta, null, 2));
  }
  else {
    const s = delta.summary;
    console.log(`delta: added ${s.added}, removed ${s.removed}, changed ${s.changed}, unchanged ${s.unchanged}`);
    console.log(`gate: ${s.gateTransition ?? 'unchanged'}`);
  }
}

/**
 * `prepare-repo` subcommand (Task 8): detect → plan → approve → install → verify.
 * CLI wiring only — all phases reuse prepare.ts exports (no analysis logic here).
 *
 * Split into parse → phases → report so each function stays under the CRAP
 * threshold (cc ≤ 5, coverage-independent). Dispatch + exit codes are identical
 * to the pre-split implementation.
 *
 * Exit codes: 0 = dry-run plan printed or full success; 1 = partial/unfixable
 * install or verify, approval denied, or no-TTY refusal.
 */

/** Result handed from `runPreparePhases` to `printPrepareReport`/exit wiring. */
interface PrepareResult {
  phase: 'plan' | 'refused' | 'declined' | 'done';
  stack: DetectedStack;
  plan: InstallPlan[];
  approval: PromptApprovalResult;
  install?: ExecuteResult;
  verify?: VerifyReport;
  ok?: boolean;
  configWritten?: string[];
}

// ponytail: const tag/status maps replace per-branch ternaries so reporting
// functions stay cc ≤ 5 without coverage. Exhaustive over the union statuses.
const INSTALL_TAG: Record<InstallActionResult['status'], string> = {
  installed: '✓',
  skipped: '⊘',
  failed: '✗',
};
const ANALYZE_TAG: Record<VerifyAnalyzer['status'], string> = {
  ok: '✓',
  unfixable: '✗',
};
const DONE_STATUS: Record<string, string> = { true: 'success', false: 'failure' };
const DONE_EXIT: Record<string, number> = { true: 0, false: 1 };

// ponytail: extracted from runPrepareRepo to reduce cyclomatic complexity; pure parse.
function parsePrepareFlags(argv: string[]): PrepareOptions {
  let dryRun = false;
  let json = false;
  let yes = false;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--json') json = true;
    else if (arg === '--yes') yes = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  return { cwd: process.cwd(), dryRun, json, yes };
}

// ponytail: extracted from runPrepareRepo to reduce cyclomatic complexity; returns
// a phase result instead of calling process.exit so reporting/exit stay separate.
async function runPreparePhases(opts: PrepareOptions): Promise<PrepareResult> {
  const { config, registry } = initProviderConfig();
  const stack = detectStack(opts.cwd, registry);
  const plan = createInstallPlan(stack, registry, config, opts.cwd);
  const approval = await promptApproval(plan, opts);
  if (opts.dryRun) return { phase: 'plan', stack, plan, approval };
  if (approval.refused) return { phase: 'refused', stack, plan, approval };
  if (!approval.approved) return { phase: 'declined', stack, plan, approval };
  const install = await executeInstallPlan(plan, opts);
  // Config flush only on full install success (spec:3 / design gate #2).
  const configWritten = install.ok ? flushConfigUpdates(plan, opts.cwd) : [];
  const verify = await verifyInstall(stack, opts);
  return { phase: 'done', stack, plan, approval, install, verify, ok: install.ok && verify.ok, configWritten };
}

// ponytail: extracted from runPrepareRepo to reduce cyclomatic complexity; prints
// the phase result only (no exit). Tag lookups use const maps (no per-call branches).
function printPrepareReport(result: PrepareResult, json: boolean): void {
  if (result.phase === 'plan') { printPlanReport(result, json); return; }
  if (result.phase === 'refused') { printRefusedReport(result, json); return; }
  if (result.phase === 'declined') { printDeclinedReport(result, json); return; }
  printDoneReport(result, json);
}

function printPlanReport(result: PrepareResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({
      status: 'plan',
      languages: result.stack.languages,
      plan: result.plan.map((p) => ({
        language: p.language,
        actions: p.actions.map((a) => ({ kind: a.kind, description: a.description, command: a.command, packages: a.packages })),
        configUpdates: p.configUpdates,
      })),
    }, null, 2));
    return;
  }
  console.log(result.approval.preamble);
}

function printRefusedReport(result: PrepareResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({
      status: 'refused',
      reason: 'no TTY without --dry-run/--yes; re-run `checkchange prepare-repo --dry-run --json` to preview, or `--yes` to execute',
    }, null, 2));
    return;
  }
  console.log(result.approval.preamble);
  console.error('Refused: re-run `checkchange prepare-repo --dry-run --json` to preview, or `checkchange prepare-repo --yes` to execute.');
}

function printDeclinedReport(result: PrepareResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ status: 'declined' }, null, 2));
    return;
  }
  console.error('Declined — no changes made.');
}

function printDoneReport(result: PrepareResult, json: boolean): void {
  const { install, verify } = result;
  if (json) {
    console.log(JSON.stringify({
      status: DONE_STATUS[String(result.ok!)],
      languages: result.stack.languages,
      install: { ok: install!.ok, actions: install!.actions },
      verify: { ok: verify!.ok, languages: verify!.reDetected.languages, analyzers: verify!.analyzers },
      configWritten: result.configWritten ?? [],
      exitHint: 'checkchange doctor',
      resumeHint: 'checkchange prepare-repo (idempotent)',
    }, null, 2));
    return;
  }
  for (const r of install!.actions) {
    console.log(`${INSTALL_TAG[r.status]} ${r.kind}: ${r.detail}`);
  }
  for (const a of verify!.analyzers) {
    console.log(`${ANALYZE_TAG[a.status]} ${a.name}: ${a.detail}`);
  }
  console.log('→ Run `checkchange doctor` to verify');
  console.log('→ Re-run `checkchange prepare-repo` anytime (idempotent)');
}

async function runPrepareRepo(argv: string[]): Promise<void> {
  const opts = parsePrepareFlags(argv);
  const result = await runPreparePhases(opts);
  printPrepareReport(result, opts.json);
  if (result.phase === 'plan') { process.exit(0); return; }
  if (result.phase === 'refused' || result.phase === 'declined') { process.exit(1); return; }
  process.exit(DONE_EXIT[String(result.ok!)]);
}

/**
 * Render one help body: JSON when `--json` is present, text otherwise.
 * `command` undefined = the top-level overview (`checkchange --help`).
 * Shared by the `check` path in parseCliArgs and the dispatcher below so both
 * pick the same format for the same flags.
 */
function renderHelp(command: Subcommand | undefined, args: string[]): string {
  return args.includes('--json')
    ? JSON.stringify(formatHelpJson(command), null, 2)
    : formatHelpText(command);
}

// ponytail: extracted from main to reduce cyclomatic complexity; the fall-through
// on the exit paths below is load-bearing, so deliberately no early return.
// Uniform --help/--version interception, lifted out of main so the dispatcher
// stays readable. --version is tested first so it ignores every other flag
// (spec §G). `check --help` deliberately falls through to parseCliArgs — it is
// the one command whose help stays on the pre-existing code path, and there the
// text is already registry-rendered. Note there is no early return on the exit
// paths on purpose: the suite mocks process.exit, so control falls through each
// of them, and that fall-through is the behavior.
function handleHelpAndVersion(args: string[], shape: ArgvShape): void {
  if (shape.hasVersion) {
    console.log(formatVersion());
    process.exit(0);
  }
  if (args.includes('--help')) {
    const first = args[0];
    if (first !== undefined && (SUBCOMMANDS as readonly string[]).includes(first)) {
      if (first !== 'check') {
        console.log(renderHelp(first as Subcommand, args));
        process.exit(0);
      }
      // 'check': fall through — parseCliArgs prints it (byte-identical Options block).
    } else if (first === undefined || first.startsWith('-')) {
      // A2: flag-first `--help`. A stray positional means the run below
      // resolves to the `check` fallback, so print check help rather than the
      // overview — one resolved command, one help body, whatever the arg order.
      console.log(renderHelp(shape.hasPositional ? 'check' : undefined, args));
      process.exit(0);
    } else {
      console.error('Error: Unknown command');
      process.exit(1);
    }
  }
}

// ponytail: extracted from main to reduce cyclomatic complexity.
// The argv contract is per-command and deliberately not unified: `check`
// receives the full args, every other command receives args.slice(1).
async function runSubcommand(subcommand: Subcommand, args: string[]): Promise<void> {
  switch (subcommand) {
    case 'check': await runCheck(args); break;
    case 'doctor': await runDoctor(args.slice(1)); break;
    case 'explain': await runExplain(args.slice(1)); break;
    case 'trace': await runTrace(args.slice(1)); break;
    case 'delta': await runDelta(args.slice(1)); break;
    case 'prepare-repo': await runPrepareRepo(args.slice(1)); break;
    // ponytail: exhaustiveness guard — adding a Subcommand without a case above
    // becomes a compile error here instead of a silent no-op. Must live in
    // `default`: tsc does not narrow past an exhaustive switch, so a guard placed
    // after the closing brace fails to compile today (TS2322). `satisfies` rather
    // than `const x: never = s` to keep the binding out of the lint's way.
    default: {
      subcommand satisfies never;
    }
  }
}

/**
 * Main CLI function: subcommand dispatcher. First argument selects the
 * subcommand; a non-subcommand first argument (e.g. legacy `--base HEAD check`)
 * defaults to `check`, preserving pre-dispatcher behavior.
 */
export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const shape = scanArgv(args);
  handleHelpAndVersion(args, shape);
  const first = args[0];
  const subcommand: Subcommand =
    first !== undefined && (SUBCOMMANDS as readonly string[]).includes(first)
      ? (first as Subcommand)
      : 'check';
  try {
    await runSubcommand(subcommand, args);
  } catch (error) {
    // Handle command errors (invalid base, not a repo, etc.)
    console.error(`Error: ${errorMessage(error)}`);
    process.exit(1);
  }
}
if (process.argv[1] && !process.argv[1].includes('vitest')) {
  main();
}