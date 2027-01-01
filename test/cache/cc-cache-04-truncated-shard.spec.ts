/// <reference types="node" />

import { describe, test, expect } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';

// CC-CACHE-04 (corrected): run-shard digest must be the full 64-hex SHA-256.
// Task 6 (WP2.3): no truncation; full digest stored in shard filename and validated on read.
describe('CC-CACHE-04 run-shard digest uses full 64-hex (static)', () => {
  test('runShardKey returns full sha256 hex digest (no 12-char truncation)', async () => {
    const cacheSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/cache.ts'),
      'utf8',
    );

    const runShardBlock = cacheSrc.match(
      /export function runShardKey[\s\S]*?^}/m,
    );
    expect(runShardBlock).not.toBeNull();
    const block = runShardBlock![0];

    // Corrected behavior: full digest returned (no truncation).
    expect(block).toContain('return sha256Hex(canonical);');
    expect(block).not.toContain('.slice(0, 12)');
    // No truncated return remains.
    expect(block.match(/return\s+sha256Hex\(canonical\)\.slice\(0,\s*12\)\s*;/)).toBeNull();
  });
});
