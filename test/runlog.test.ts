import { describe, expect, test, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  buildIndexLine,
  buildRunFileName,
  writeRunLog,
  type RunLogIndexFields,
} from '../src/runlog.js';

const NAME_RE = /^\d{8}T\d{9}Z-\d+-[0-9a-f]{6}\.json$/;

const fields: RunLogIndexFields = {
  repo: 'acme/app',
  base: 'main',
  gate: 'PASS',
  completeness: 'COMPLETE',
  evaluatedCount: 3,
  notEvaluatedCount: 0,
  crapThreshold: 30,
  correlationId: '11111111-2222-3333-4444-555555555555',
  analysisStatus: 'SUCCESS',
};

describe('buildRunFileName', () => {
  test('matches <UTCcompact>-<pid>-<rand6>.json', () => {
    expect(buildRunFileName()).toMatch(NAME_RE);
  });
  test('500 same-ms + fixed rand calls are distinct', () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    const names = new Set<string>();
    for (let i = 0; i < 500; i++) names.add(buildRunFileName(now, `${i.toString(16).padStart(6, '0')}`));
    expect(names.size).toBe(500);
  });
});

describe('buildIndexLine', () => {
  test('carries all 11 spec fields + ts + reportPath, single line', () => {
    const line = JSON.parse(
      buildIndexLine({ ...fields, ts: '2026-12-25T10:00:00.000Z', reportPath: '.checkchange/runs/x.json' }),
    );
    expect(Object.keys(line).sort()).toEqual(
      ['analysisStatus','base','completeness','crapThreshold','correlationId','evaluatedCount','gate','logSchemaVersion','notEvaluatedCount','repo','reportPath','ts'].sort(),
    );
    expect(line.logSchemaVersion).toBe(1);
    expect(buildIndexLine({ ...fields, ts: '', reportPath: '' }).split('\n')).toHaveLength(1);
  });
});

describe('writeRunLog', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cc-runlog-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('writes the report byte-identical + appends exactly one index line', () => {
    const report = JSON.stringify({ schemaVersion: '0.5', gate: 'PASS' });
    const warning = writeRunLog(root, report, fields);
    expect(warning).toBeUndefined();
    const runs = readdirSync(join(root, '.checkchange', 'runs'));
    expect(runs).toHaveLength(1);
    expect(readFileSync(join(root, '.checkchange', 'runs', runs[0]!), 'utf8')).toBe(report);
    const index = readFileSync(join(root, '.checkchange', 'index.jsonl'), 'utf8').trim().split('\n');
    expect(index).toHaveLength(1);
    expect(JSON.parse(index[0]!).correlationId).toBe(fields.correlationId);
  });

  test('never throws: unwritable root returns a warning string', () => {
    const locked = mkdtempSync(join(tmpdir(), 'cc-locked-'));
    chmodSync(locked, 0o500);
    try {
      const w = writeRunLog(locked, '{}', fields);
      expect(w).toMatch(/^checkchange: warning:/);
    } finally {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  test('--log-retention=2 prunes the oldest run file + index line', () => {
    for (let i = 0; i < 3; i++) writeRunLog(root, `{"i":${i}}`, fields, { retention: 2 });
    const lines = readFileSync(join(root, '.checkchange', 'index.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const runs = readdirSync(join(root, '.checkchange', 'runs'));
    expect(runs).toHaveLength(2);
  });

  test('--log-max caps oversized reports as a parseable stub', () => {
    writeRunLog(root, 'x'.repeat(10_000), fields, { maxBytes: 100 });
    const [name] = readdirSync(join(root, '.checkchange', 'runs'));
    const stub = JSON.parse(readFileSync(join(root, '.checkchange', 'runs', name!), 'utf8'));
    expect(stub.logTruncated).toBe(true);
    expect(stub.maxBytes).toBe(100);
  });
});
