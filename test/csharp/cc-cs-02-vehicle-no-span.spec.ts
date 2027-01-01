/// <reference types="node" />

import { describe, test, expect } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';

// CC-CS-02: VehicleMethod carries no span fields; HYBRID JOIN takes spans from fallback parser.
// Source: src/complexity-providers/csharpDescriptorProvider.ts:108-116 defines VehicleMethod
// with {methodName,className,fullName,filePath,lineNumber,complexity} and a comment states
// "note NO span fields, which is why spans come from the fallback parser (C-6)".
// The HYBRID JOIN (around :386-447) builds a span map from parseCsharpFileMethods (fallback)
// and matches on functionName+lineNumber, dropping unmatched methods rather than inventing spans.
// Static source-reading assertion (no dotnet needed).

const ROOT = path.resolve(__dirname, '../..');
const TARGET = path.join(ROOT, 'src', 'complexity-providers', 'csharpDescriptorProvider.ts');

describe('CC-CS-02: VehicleMethod has no span fields; HYBRID JOIN uses fallback spans (defect manifest)', () => {
  test('VehicleMethod interface lacks startLine/endLine/bodySpan and comment documents it', async () => {
    const source = await fs.readFile(TARGET, 'utf8');

    // Locate the VehicleMethod interface block.
    const ifaceStart = source.indexOf('interface VehicleMethod');
    expect(ifaceStart).toBeGreaterThan(-1);
    // Grab a window that covers the interface (next closing brace).
    const ifaceWindow = source.slice(ifaceStart, ifaceStart + 400);

    // Interface contains the known fields.
    expect(ifaceWindow).toContain('methodName: string');
    expect(ifaceWindow).toContain('className: string');
    expect(ifaceWindow).toContain('fullName: string');
    expect(ifaceWindow).toContain('filePath: string');
    expect(ifaceWindow).toContain('lineNumber: number');
    expect(ifaceWindow).toContain('complexity: number');

    // Defect/contract manifests: NO span fields on VehicleMethod.
    expect(ifaceWindow).not.toContain('startLine');
    expect(ifaceWindow).not.toContain('endLine');
    expect(ifaceWindow).not.toContain('bodySpan');

    // The source documents why: spans come from fallback parser.
    expect(source).toContain('note NO span fields');
    expect(source).toContain('spans come from the fallback parser');
  });

  test('HYBRID JOIN builds spans from fallback parser and drops unmatched (no invented spans)', async () => {
    const source = await fs.readFile(TARGET, 'utf8');

    // HYBRID JOIN is documented and present.
    expect(source).toContain('HYBRID JOIN');
    // Spans are sourced from the fallback parser (parseCsharpFileMethods).
    expect(source).toContain('parseCsharpFileMethods(filePath)');
    // Join is keyed on functionName + lineNumber.
    expect(source).toContain('`${d.functionName}:${d.startLine}`');
    expect(source).toContain('`${m.methodName}:${m.lineNumber}`');

    // A method with no join partner is DROPPED, never given invented spans.
    expect(source).toContain('unmatched++');
    expect(source).toContain('continue;');
    expect(source).toContain('no descriptor was invented from `lineNumber` alone');

    // The joined descriptor takes span from fallback and complexity from vehicle.
    expect(source).toContain('...span,');
    expect(source).toContain('complexity: m.complexity');
  });
});
