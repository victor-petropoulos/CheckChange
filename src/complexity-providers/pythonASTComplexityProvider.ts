import { spawnSync } from 'node:child_process';
import { basename, relative } from 'node:path';
import type { ComplexityInfo, MeasurementProvenance } from '../complexity.ts';
import type { TraceRun } from '../execute.js';
import { readCoverage, type CoverageResult } from '../coverage.js';
import { sanitizeParseMessage, type ParseFailure } from '../parse-failures.js';

// ponytail: `as const` is deliberately NOT used — ComplexityInfo.provenance is a
// mutable optional field, and a readonly const would not assign cleanly.
const PYTHON_AST_PROVENANCE = {
  tool: 'python stdlib ast',
  version: 'unknown',
  mode: 'NATIVE',
} as const satisfies MeasurementProvenance;

export interface PythonASTComplexityProvider {
  extensions: string[];
  collectComplexity: (cwd: string, _trace?: TraceRun, changedFiles?: ReadonlySet<string>, parseFailures?: ParseFailure[]) => Promise<ComplexityInfo[]>;
  describe(): string;
  readCoverage: (cwd: string, file?: string) => Promise<CoverageResult>;
}

export const pythonASTComplexityProvider: PythonASTComplexityProvider = {
  extensions: ['.py'],
  collectComplexity: (cwd: string, _trace?: TraceRun, changedFiles?: ReadonlySet<string>, parseFailures?: ParseFailure[]): Promise<ComplexityInfo[]> => {
    return new Promise((resolve) => {
try {
         // Find all Python files in the cwd, pruning node_modules and .git directories
         const findResult = spawnSync('find', [cwd, '-path', `${cwd}/node_modules`, '-prune', '-o', '-path', `${cwd}/.git`, '-prune', '-o', '-name', '*.py', '-type', 'f', '-print'], { encoding: 'utf8' });

         if (findResult.status !== 0) {
           resolve([]);
           return;
         }

         const files = findResult.stdout
           .trim()
           .split('\n')
           .filter(f => f.trim().length > 0);

         if (files.length === 0) {
           resolve([]);
           return;
         }

         // Validate file names to avoid problematic characters
         const isValidFileName = (file: string) => {
           const baseName = basename(file);
           const regex = /^[a-zA-Z0-9._/-]+$/;
           return regex.test(baseName) && !baseName.includes('..') && !baseName.includes('\n') && !baseName.includes(';') && !baseName.includes('|');
         };

         const validFiles = files.filter(isValidFileName);

         if (validFiles.length === 0) {
           resolve([]);
           return;
         }

         // Validate file names to avoid problematic characters
         // const isValidFileName = (file: string) => {
         //   const regex = /^[a-zA-Z0-9._\/\-]+$/;
         //   return regex.test(file) && !file.includes('..') && !file.includes('\n') && !file.includes(';') && !file.includes('|');
         // };

         // const validFiles = files.filter(isValidFileName);

         // if (validFiles.length === 0) {
         //   resolve([]);
         //   return;
         // }

const complexityInfo: ComplexityInfo[] = [];

         for (const file of validFiles) {
          const rel = relative(cwd, file).replace(/\\/g, '/');
          if (changedFiles && !changedFiles.has(rel)) continue;
          // We'll create a Python script that uses ast to compute CC for each function in the file
          const pythonScript = `
import ast
import json
import sys

def compute_cc(node):
    """Compute cyclomatic complexity for a given AST node."""
    cc = 1  # Base complexity
    for child in ast.walk(node):
        if isinstance(child, (ast.If, ast.For, ast.While, ast.With, ast.IfExp)):
            cc += 1
        elif isinstance(child, ast.ExceptHandler):
            cc += 1
        elif isinstance(child, ast.Assert):
            cc += 1
        elif isinstance(child, ast.BoolOp):
            # Each And or Or inside a BoolOp adds one point per operator
            if isinstance(child.op, (ast.And, ast.Or)):
                cc += len(child.values) - 1
    return cc

def main():
    if len(sys.argv) < 2:
        print(json.dumps([]))
        return

    filename = sys.argv[1]
    try:
        with open(filename, 'r') as f:
            content = f.read()
    except Exception as e:
        print(json.dumps({'__parseError__': True, 'category': 'unreadable', 'message': str(e)}))
        return

    try:
        tree = ast.parse(content)
    except SyntaxError as e:
        print(json.dumps({'__parseError__': True, 'category': 'syntax-error', 'message': str(e)}))
        return

    results = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            # For lambdas, we don't have a name? We'll skip lambdas for now because they are anonymous.
            if isinstance(node, ast.Lambda):
                continue
            cc = compute_cc(node)
            # Get function name
            name = node.name if hasattr(node, 'name') else '<lambda>'
            # Get line numbers (1-indexed in AST)
            line_start = node.lineno
            line_end = getattr(node, 'end_lineno', line_start)
            results.append({
                'file': filename,
                'method': name,
                'lineStart': line_start,
                'lineEnd': line_end,
                'cc': cc
            })

    print(json.dumps(results))

if __name__ == '__main__':
    main()
`;
          // S3: bound stdout/stderr capture (parity with WP1.4 C# bounds); a
          // pathological file must not exhaust memory. maxBuffer exceeded sets
          // cmdResult.error (ENOBUFS), handled below as provider-crash.
          const cmdResult = spawnSync('python3', ['-c', pythonScript, file], { encoding: 'utf8', timeout: 30_000, maxBuffer: 10 * 1024 * 1024 });

          const pushFailure = (category: ParseFailure['category'], message: string) => {
            if (parseFailures) {
              parseFailures.push({
                file: rel,
                language: 'python',
                provider: 'python stdlib ast',
                category,
                message: sanitizeParseMessage(message, cwd),
              });
            }
          };

          if (cmdResult.error) {
            const code = (cmdResult.error as { code?: string }).code;
            // spawnSync sets both error (ETIMEDOUT) and status === null on timeout.
            const category = code === 'ETIMEDOUT' ? 'timeout' : code === 'ENOENT' ? 'missing-dependency' : 'provider-crash';
            pushFailure(category, cmdResult.error.message);
            continue;
          }
          if (cmdResult.status === null) {
            pushFailure('timeout', `python3 timed out or was killed (signal ${cmdResult.signal ?? 'unknown'})`);
            continue;
          }
          if (cmdResult.status !== 0) {
            pushFailure('provider-crash', `python3 exited ${cmdResult.status}: ${(cmdResult.stderr ?? '').trim().slice(0, 500)}`);
            continue;
          }

          let parsed: ComplexityInfo[] | { __parseError__: boolean; category: string; message: string };
          try {
            parsed = JSON.parse(cmdResult.stdout);
          } catch {
            pushFailure('provider-crash', `python3 stdout was not JSON: ${cmdResult.stdout.slice(0, 200)}`);
            continue;
          }
          if (!Array.isArray(parsed)) {
            // S4: validate the non-array envelope before trusting it — anything
            // else (missing fields, unknown category, null) is a provider crash.
            const allowedCategories: readonly ParseFailure['category'][] = [
              'syntax-error', 'provider-crash', 'timeout', 'missing-dependency', 'unreadable',
            ];
            const env = parsed as unknown;
            if (
              env !== null && typeof env === 'object' &&
              typeof (env as { message?: unknown }).message === 'string' &&
              allowedCategories.includes((env as { category?: unknown }).category as ParseFailure['category'])
            ) {
              const e = env as { category: ParseFailure['category']; message: string };
              pushFailure(e.category, e.message);
            } else {
              pushFailure('provider-crash', 'python3 returned an invalid parse-error envelope');
            }
            continue;
          }

          for (const info of parsed) {
            complexityInfo.push({
              file: rel,
              method: info.method,
              lineStart: info.lineStart,
              lineEnd: info.lineEnd,
              cc: info.cc,
              // GAP 8: these CC values come from the CPython `ast` module run in a
              // `python3 -c` subprocess (pythonDescriptorProvider.ts:118), NOT from
              // @barney-media/crap-typescript-core — which is what evidence reported
              // before, a false provenance claim on every .py function. `version` is
              // 'unknown' because the interpreter version is not probed: the script's
              // stdout contract carries descriptors only, and widening it to carry a
              // version is a bigger change than this. NATIVE, not FALLBACK — `ast` is
              // a real AST parser for Python, so diagnostics.quality stays NATIVE for
              // a .py run and the only delta is the honest tool name.
              provenance: PYTHON_AST_PROVENANCE
            });
          }
        }

        resolve(complexityInfo);
      } catch {
        resolve([]);
      }
    });
  },
  describe(): string {
    return 'Python AST-based complexity provider';
  },
  readCoverage: (cwd: string, file?: string) => readCoverage(cwd, file)
};