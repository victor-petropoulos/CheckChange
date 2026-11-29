import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadProviderConfig, deriveRegistry, resolveRunner, resolveRunnerFromPackageDeps, builtinConfig, languagesWithSourceFiles } from './providers/index.js';
import type { ResolvedProvider } from './providers/index.js';

const COV_TIMEOUT = 120_000;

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
 * Detect runner, spawn ONE coverage run (120s timeout), return expected artifact path or null.
 * On timeout/failure: returns null (caller falls back to absent path — never forced FAILED).
 */
export function autoCoverage(cwd: string): { generatedPath: string | null; hint: string | null } {
  const cfg = loadProviderConfig(cwd, undefined);
  const registry = deriveRegistry(cfg.config, cfg.source);
  let resolved = resolveRunner(cwd, registry);
  if (resolved.size === 0) resolved = resolveRunnerFromPackageDeps(cwd, registry);
  if (resolved.size === 0) {
    return { generatedPath: null, hint: noRunnerHint(cwd, registry) };
  }
  const first = resolved.values().next().value!;
  const [cmd, ...args] = first.command;
  const runner = { command: cmd!, args, artifact: path.join(cwd, first.artifact) };

  const fullCommand = [runner.command, ...runner.args];
  const isBuiltinRunner = builtinConfig().providers.some(({ testRunners }) =>
    testRunners?.some(({ command }) =>
      command.length === fullCommand.length && command.every((arg, index) => arg === fullCommand[index])
    )
  );
  if (!isBuiltinRunner) {
    return { generatedPath: null, hint: `Coverage runner rejected: ${fullCommand.join(' ')} is not a built-in runner.` };
  }

  const result = spawnSync(runner.command, runner.args, {
    cwd,
    encoding: 'utf8',
    timeout: COV_TIMEOUT,
  });

  if (result.status !== 0) {
    const exitDesc = (result.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' ? 'timed out after 120s' : `exited ${result.status}`;
    return { generatedPath: null, hint: `Coverage generation failed (${runner.command} ${exitDesc}). Run manually: ${runner.command} ${runner.args.join(' ')}` };
  }

  // Verify artifact was created
  if (!fs.existsSync(runner.artifact)) {
    return { generatedPath: null, hint: `Coverage command succeeded but artifact not found at ${runner.artifact}. Run manually: ${runner.command} ${runner.args.join(' ')}` };
  }

  return { generatedPath: runner.artifact, hint: null };
}
