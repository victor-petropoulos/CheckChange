import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadProviderConfig, deriveRegistry, resolveRunner, resolveRunnerFromPackageDeps, builtinConfig, languagesWithSourceFiles } from './providers/index.js';
import type { ResolvedProvider } from './providers/index.js';

const COV_TIMEOUT = 120_000;
const BARE_PYTEST_COMMAND = ['pytest', '--cov', '--cov-report=xml'];

/**
 * Hint for a coverage-less run. Runner names come from the provider registry's
 * `testRunners` for languages with source files in the repo; no tool/language
 * literal is duplicated here. ponytail: one registry, used by detection + hint.
 */
export function noRunnerHint(cwd: string, registry: Map<string, ResolvedProvider>): string {
  const languages = languagesWithSourceFiles(cwd, registry);
  const names = [...new Set([...registry.values()]
    .filter((provider) => languages.includes(provider.language))
    .flatMap((provider) => provider.testRunners?.map((runner) => runner.name) ?? []))];
  // Existing hint shape (src/auto-coverage.ts:75): "No test runner detected. … to use --auto-coverage."
  return names.length > 0
    ? `No test runner detected. Install ${names.join(', ')} to use --auto-coverage.`
    : 'No test runner detected. Run tests with coverage, or re-run with --auto-coverage.';
}

/**
 * Runner-aware remedy for coverage-absent runs: names the detected runner and its
 * exact coverage command, plus the --no-auto-coverage escape hatch. Null when no
 * runner resolves (caller falls back to noRunnerHint).
 */
export function resolvedRunnerHint(cwd: string, registry: Map<string, ResolvedProvider>): string | null {
  let resolved = resolveRunner(cwd, registry);
  if (resolved.size === 0) resolved = resolveRunnerFromPackageDeps(cwd, registry);
  if (resolved.size === 0) return null;
  const languages = [...new Set([...languagesWithSourceFiles(cwd, registry), ...resolved.keys()])];
  const segments = languages.map((language) => {
    const label = languageLabel(language);
    const runner = resolved.get(language);
    if (!runner) return `${label}: ${noRunnerHint(cwd, registry)}`;
    const name = [...registry.values()]
      .find((p) => p.language === language)?.testRunners
      ?.find((t) => t.command.join(' ') === runner.command.join(' '))?.name ?? runner.command[0]!;
    const command = runner.command.join(' ');
    const remedy = command.includes('pytest') ? ' Install pytest-cov: pip install pytest-cov.' : '';
    return `${label}: Coverage source: ${name} (command: ${command}). Run: ${command} && checkchange check.${remedy}`;
  });
  if (segments.length === 0) return null;
  return `${segments.join('\n')}\nPass --no-auto-coverage to skip automatic coverage generation.`;
}

function languageLabel(language: string): string {
  if (language === 'typescript') return 'TypeScript';
  if (language === 'javascript') return 'JavaScript';
  return language.charAt(0).toUpperCase() + language.slice(1);
}

/**
 * Detect runners per language, spawn each coverage run sequentially (120s timeout each),
 * and return all generated artifact paths plus any per-language failure hints.
 * `commands` lists the commands actually spawned so the CLI can announce each one.
 * On failure: that language contributes no generatedPath (caller falls back — never forced FAILED).
 */
export function autoCoverage(cwd: string): { generatedPaths: string[]; hint: string | null; commands: string[] } {
  const cfg = loadProviderConfig(cwd, undefined);
  const registry = deriveRegistry(cfg.config, cfg.source);
  let resolved = resolveRunner(cwd, registry);
  if (resolved.size === 0) resolved = resolveRunnerFromPackageDeps(cwd, registry);
  if (resolved.size === 0) {
    return { generatedPaths: [], hint: noRunnerHint(cwd, registry), commands: [] };
  }
  const builtinCommands = new Set([
    ...builtinConfig().providers.flatMap(({ testRunners }) =>
      (testRunners ?? []).map(({ command }) => command.join(' '))
    ),
    BARE_PYTEST_COMMAND.join(' '),
  ]);
  const generatedPaths: string[] = [];
  const commands: string[] = [];
  const hints: string[] = [];
  const seenArtifacts = new Set<string>();

  for (const [language, runner] of resolved) {
    // Shared artifact paths (e.g. JS+TS both emit coverage/coverage-final.json) are
    // deduped before spawning so a second run cannot overwrite the first artifact.
    if (seenArtifacts.has(runner.artifact)) continue;
    seenArtifacts.add(runner.artifact);

    const probes = runner.provenance.split(' + ');
    const effectiveCommand = probes.includes('pytest --version') && !probes.includes('.venv/bin/pytest')
      ? BARE_PYTEST_COMMAND
      : runner.command;
    const label = languageLabel(language);
    const command = effectiveCommand.join(' ');
    if (!builtinCommands.has(command)) {
      hints.push(`${label}: Coverage runner rejected: ${command} is not a built-in runner.`);
      continue;
    }

    const dotCoverage = path.join(cwd, '.coverage');
    const hadDotCoverage = runner.artifact !== 'coverage.xml' || fs.existsSync(dotCoverage);
    const [cmd, ...args] = effectiveCommand;
    commands.push(command);
    const result = spawnSync(cmd!, args, { cwd, encoding: 'utf8', timeout: COV_TIMEOUT });
    const remedy = command.includes('pytest') ? ' Install pytest-cov: pip install pytest-cov.' : '';

    if (result.status !== 0) {
      // A failed bare pytest (e.g. no tests collected) can leave an unreadable .coverage behind.
      if (!hadDotCoverage && fs.existsSync(dotCoverage)) fs.rmSync(dotCoverage, { force: true });
      const exitDesc = (result.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' ? 'timed out after 120s' : `exited ${result.status}`;
      hints.push(`${label}: Coverage generation failed (${command} ${exitDesc}). Run manually: ${command}.${remedy}`);
      continue;
    }

    // Verify artifact was created
    const artifactPath = path.join(cwd, runner.artifact);
    if (!fs.existsSync(artifactPath)) {
      if (!hadDotCoverage && fs.existsSync(dotCoverage)) fs.rmSync(dotCoverage, { force: true });
      hints.push(`${label}: Coverage command succeeded but artifact not found at ${artifactPath}. Run manually: ${command}.${remedy}`);
      continue;
    }
    generatedPaths.push(artifactPath);
  }

  return { generatedPaths, hint: hints.length > 0 ? hints.join('\n') : null, commands };
}
