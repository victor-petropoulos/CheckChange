/// <reference types="node" />

import { describe, test, expect } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';

// CC-CS-01: csharpComplexityProvider.findCsharpFiles prunes only node_modules and .git.
// Source: src/complexity-providers/csharpComplexityProvider.ts:61-72 builds a `find` argv
// with `-prune` for `${cwd}/node_modules` and `${cwd}/.git` only — no `bin` / `obj` prune.
// Defect manifests: bin/ and obj/ (C# build output dirs) are NOT pruned, so generated/build
// .cs files under them would be discovered. Static source-reading assertion (no dotnet needed).

const ROOT = path.resolve(__dirname, '../..');
const TARGET = path.join(ROOT, 'src', 'complexity-providers', 'csharpComplexityProvider.ts');

describe('CC-CS-01: csharpComplexityProvider does not prune bin/obj (defect manifest)', () => {
  test('find argv prunes node_modules and .git but not bin or obj', async () => {
    const source = await fs.readFile(TARGET, 'utf8');

    // Confirm we are looking at the findCsharpFiles argv construction.
    expect(source).toContain('function findCsharpFiles');
    expect(source).toContain("'-name'");
    expect(source).toContain("'*.cs'");

    // Prunes node_modules and .git (present today).
    expect(source).toContain("'-path'");
    expect(source).toContain("`${cwd}/node_modules`");
    expect(source).toContain("`${cwd}/.git`");
    expect(source).toContain("'-prune'");

    // Defect manifests: no prune for bin/ or obj/ directories.
    // Assert the specific path-prune patterns are absent.
    expect(source).not.toContain("`${cwd}/bin`");
    expect(source).not.toContain("`${cwd}/obj`");
    expect(source).not.toContain("'/bin'");
    expect(source).not.toContain("'/obj'");
    // Also guard against a generic bin/obj name-prune form.
    expect(source.match(/-name\s*['"]bin['"]\s*-prune/)).toBeNull();
    expect(source.match(/-name\s*['"]obj['"]\s*-prune/)).toBeNull();
  });
});
