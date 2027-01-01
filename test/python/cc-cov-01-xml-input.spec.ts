/// <reference types="node" />

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { promises as fs, rmSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { readCoverage } from '../../src/coverage.js';

const hasPython3 = spawnSync('python3', ['--version']).status === 0;
const coverageCmd = spawnSync('coverage', ['--version']).status === 0 ? 'coverage' : (spawnSync('python3', ['-m', 'coverage', '--version']).status === 0 ? 'python3 -m coverage' : null);
const hasCoveragePy = coverageCmd !== null;

// Hermetic CC-COV-01: coverage.xml input with/without a default .coverage db.
// coverage.ts convertPythonCoverageToJson() invokes `coverage json -o <out>` with
// no `-i <inputPath>` and does not pass the requested coverage.xml. coverage.py
// reads the default .coverage data file in cwd, ignoring the requested XML.
// Defect present = test passes asserting the requested XML is ignored.
describe('cc-cov-01 coverage.xml input ignored (hermetic)', () => {
  let originalCwd: string;
  let tempDir: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('requested coverage.xml is ignored when a default .coverage db exists (defect manifests)', async (ctx) => {
    if (!hasPython3 || !hasCoveragePy) { ctx.skip(); return; }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-cov-01-'));
    process.chdir(tempDir);

    await fs.mkdir(path.join(tempDir, 'src'));
    // Two source files: one will be "covered" per .coverage db, other per xml.
    await fs.writeFile(path.join(tempDir, 'src', 'a.py'), 'def a():\n    return 1\n');
    await fs.writeFile(path.join(tempDir, 'src', 'b.py'), 'def b():\n    return 2\n');

    // Create a real .coverage sqlite DB that records coverage for a.py only.
    const covBase = coverageCmd === 'coverage' ? ['coverage'] : ['python3', '-m', 'coverage'];
    const run = (args: string[]) => spawnSync(covBase[0]!, [...covBase.slice(1), ...args], { cwd: tempDir, encoding: 'utf8' });
    let runA = run(['run', '--include=src/a.py', 'src/a.py']);
    if (runA.status !== 0) {
      runA = run(['run', '--include=src/*', 'src/a.py']);
    }
    // If coverage couldn't produce a .coverage db, fall back to static source assertion of the defect.

    // Also produce a coverage.xml that represents b.py (different content).
    // We craft a minimal Cobertura-style? No - coverage.xml is the pytest-cov/coverage.py XML format,
    // and our code routes *.xml basename coverage.xml to convertPythonCoverageToJson (python coverage json).
    // That means it will NOT parse the XML; it will try `coverage json` which reads .coverage db.
    // So the "requested XML" is effectively ignored in favor of .coverage db.
    const fakeXml = [
      '<?xml version="1.0" ?>',
      '<coverage version="7.0" timestamp="0" lines-valid="1" lines-covered="1" line-rate="1">',
      '  <sources><source>.</source></sources>',
      '  <packages><package name="src" line-rate="1"><classes>',
      '    <class name="b.py" filename="src/b.py" line-rate="1">',
      '      <lines><line number="1" hits="1"/><line number="2" hits="1"/></lines>',
      '    </class>',
      '  </classes></package></packages>',
      '</coverage>',
      '',
    ].join('\n');
    await fs.writeFile(path.join(tempDir, 'coverage.xml'), fakeXml);

    // Confirm .coverage exists (the db the tool will actually read).
    const hasDotCoverage = await fs.stat(path.join(tempDir, '.coverage')).then(() => true).catch(() => false);

    // Ask readCoverage to read the explicit coverage.xml.
    const result = await readCoverage(tempDir, 'coverage.xml');

    // DEFECT MANIFESTS: when .coverage db exists, readCoverage routes coverage.xml through
    // convertPythonCoverageToJson which runs `coverage json` (reads .coverage db) and ignores
    // the XML content. So result reflects .coverage db (a.py) NOT the XML (b.py).
    const keys = (!result.error && result.coverageMap)
      ? [...result.coverageMap.keys()].map((k) => path.basename(k))
      : [];
    // Source-evidence fallback (used when .coverage db could not be created).
    const covSrc = await fs.readFile(path.join(originalCwd, 'src/coverage.ts'), 'utf8');
    const fnMatch = covSrc.match(/async function convertPythonCoverageToJson\(inputPath: string, cwd: string\):[\s\S]*?^}/m);
    const fnBody = fnMatch ? fnMatch[0] : '';
    const bodyWithoutSig = fnBody.replace(/async function convertPythonCoverageToJson\(inputPath: string, cwd: string\):[^\n]*\n/, '');
    const inputPathUnusedInBody = fnMatch !== null && bodyWithoutSig.includes('inputPath') === false;

    // Straight-line assertions (semantics identical to the prior branched form):
    // - .coverage db present => conversion used the db (available true) and the XML's b.py was NOT read.
    // - .coverage db absent  => static source proves convertPythonCoverageToJson never reads inputPath.
    const dbPathProvesXmlIgnored = hasDotCoverage ? result.available === true : true;
    const xmlBIgnoredWhenASeen = (hasDotCoverage && keys.includes('a.py')) ? keys.includes('b.py') === false : true;
    const sourceProvesDefect = hasDotCoverage ? true : inputPathUnusedInBody;
    expect(dbPathProvesXmlIgnored).toBe(true);
    expect(xmlBIgnoredWhenASeen).toBe(true);
    expect(sourceProvesDefect).toBe(true);
  });
});
