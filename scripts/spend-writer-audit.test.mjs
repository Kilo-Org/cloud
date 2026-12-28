import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CLASSIFIED_INCREMENT_WRITERS, detectIncrementWriters } from './spend-writer-audit.mjs';

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('every direct microdollars_used increment has an explicit classification', () => {
  assert.deepEqual(
    detectIncrementWriters(REPOSITORY_ROOT),
    Object.keys(CLASSIFIED_INCREMENT_WRITERS).sort()
  );
});

test('a raw or Drizzle microdollars_used increment in apps/mobile is detected', t => {
  const root = mkdtempSync(join(tmpdir(), 'spend-writer-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['dev', 'packages', 'services', 'apps/mobile/src/lib']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  writeFileSync(
    join(root, 'apps/mobile/src/lib/raw-spend.ts'),
    'export const sql = `UPDATE users SET microdollars_used = microdollars_used + 1`;\n'
  );
  writeFileSync(
    join(root, 'apps/mobile/src/lib/drizzle-spend.ts'),
    'export const patch = { microdollars_used: sql`microdollars_used + ${amount}` };\n'
  );

  assert.deepEqual(detectIncrementWriters(root), [
    'apps/mobile/src/lib/drizzle-spend.ts',
    'apps/mobile/src/lib/raw-spend.ts',
  ]);
});
