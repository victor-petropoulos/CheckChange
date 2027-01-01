/// <reference types="node" />

import { describe, test, expect, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { rmSync } from 'fs';
import { isGenerated } from '../../src/generated-filter.js';

// CC-GEN-01: generated-filter only inspects JS/TS extensions (.ts,.tsx,.js,.jsx,.mjs,.cjs).
// Source: src/generated-filter.ts:36 CODE_EXTENSIONS excludes .py/.cs;
// classify() returns null for non-code-extension files at :109-110, so a .py/.cs file
// carrying a generated header marker is NOT classified as generated, while a .ts file
// with the same marker IS classified. Defect manifests (test PASSES on current src).

describe('CC-GEN-01: generated marker detection ignores .py/.cs (defect manifest)', () => {
  let tempDir: string | undefined;

  afterEach(() => {
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  test('.py and .cs with generated header markers are NOT classified as generated, .ts is', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-gen-01-'));
    const marker = '# @generated\n# This file was generated\n# Do not edit\n';

    const pyFile = path.join(tempDir, 'auto_gen.py');
    const csFile = path.join(tempDir, 'AutoGen.cs');
    const tsFile = path.join(tempDir, 'auto_gen.ts');

    await fs.writeFile(pyFile, marker + 'def f():\n    return 1\n');
    await fs.writeFile(csFile, marker + 'public class AutoGen { public int F() => 1; }\n');
    await fs.writeFile(tsFile, marker + 'export function f(): number { return 1; }\n');

    // Defect manifests: .py and .cs with an explicit generated marker return false
    // (not classified as generated) because CODE_EXTENSIONS does not include them.
    expect(isGenerated(pyFile)).toBe(false);
    expect(isGenerated(csFile)).toBe(false);

    // Control: same marker in a .ts file IS classified as generated.
    expect(isGenerated(tsFile)).toBe(true);
  });
});
