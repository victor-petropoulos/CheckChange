import { describe, expect, test, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import * as cli from '../src/cli.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const cliPath = path.join(repoRoot, 'dist', 'cli.js');
const skillRel = path.join('.agents', 'skills', 'using-checkchange', 'SKILL.md');
const expectedSkillPath = path.join(repoRoot, skillRel);

type CandidateFn = (moduleDir: string) => string;
type ProbeFn = (moduleDir: string) => { name: string; status: string; detail?: string; remediation?: string };
type CliWithSkill = typeof cli & {
  agentSkillCandidate?: CandidateFn;
  agentSkillProbe?: ProbeFn;
};
const helpers = cli as CliWithSkill;

function runDoctor(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [cliPath, 'doctor', ...args], {
    encoding: 'utf8',
    cwd: repoRoot,
    timeout: 120_000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'checkchange-agent-skill-'));
mkdirSync(path.join(fixtureRoot, 'src'), { recursive: true });
mkdirSync(path.join(fixtureRoot, 'dist'), { recursive: true });
afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

describe('doctor agentSkill probe', () => {
  test('text output reports the bundled skill path and exits 0', () => {
    const { status, stdout } = runDoctor([]);
    expect(status).toBe(0);
    expect(stdout).toContain(`agentSkill: present (${expectedSkillPath})`);
  });

  test('JSON output carries agentSkill while keeping existing probe names', () => {
    const { status, stdout } = runDoctor(['--json']);
    expect(status).toBe(0);
    const out = JSON.parse(stdout) as {
      command: string;
      probes: Array<{ name: string; status: string; detail?: string; remediation?: string }>;
    };
    expect(out.command).toBe('doctor');
    const names = out.probes.map((p) => p.name);
    expect(names).toContain('gitExecutable');
    expect(names).toContain('gitRepo');
    const skill = out.probes.find((p) => p.name === 'agentSkill');
    expect(skill).toBeDefined();
    expect(skill!.status).toBe('present');
    expect(skill!.detail?.endsWith(skillRel)).toBe(true);
  });

  test('absent case reports a remediation hint on a stripped install', () => {
    expect(helpers.agentSkillCandidate).toBeTypeOf('function');
    expect(helpers.agentSkillProbe).toBeTypeOf('function');
    const moduleDir = path.join(fixtureRoot, 'dist');
    const candidate = helpers.agentSkillCandidate!(moduleDir);
    expect(existsSync(candidate)).toBe(false);
    expect(helpers.agentSkillProbe!(moduleDir)).toEqual({
      name: 'agentSkill',
      status: 'absent',
      detail: 'skill not found next to the installed CLI',
      remediation: 'reinstall checkchange; the npm package bundles .agents/skills/using-checkchange/SKILL.md',
    });
  });

  test('candidate path derives from module dir parent for src and dist runs', () => {
    expect(helpers.agentSkillCandidate).toBeTypeOf('function');
    const candidate = helpers.agentSkillCandidate!;
    for (const moduleDir of [
      path.join(fixtureRoot, 'src'),
      path.join(fixtureRoot, 'dist'),
    ]) {
      const actual = candidate(moduleDir);
      expect(path.isAbsolute(actual)).toBe(true);
      expect(actual).toBe(path.join(fixtureRoot, skillRel));
    }
    expect(candidate(path.join(repoRoot, 'src'))).toBe(expectedSkillPath);
    expect(candidate(path.join(repoRoot, 'dist'))).toBe(expectedSkillPath);
  });
});
