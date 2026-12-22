import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, posix, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The declaration build reads only what the router types import. A custom
// include that adds packages/db brings its tests, migrations and snapshots into
// the tRPC program and slows every declaration build.
test('the tRPC declaration build excludes database tests and migrations', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const trpc = join(root, 'packages/trpc');
  const result = spawnSync(
    join(root, 'node_modules/.bin/tsgo'),
    ['-p', 'tsconfig.build.json', '--listFilesOnly'],
    { cwd: trpc, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const files = result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(file => posix.relative(root, resolve(trpc, file)));
  assert.ok(
    files.includes('packages/db/src/schema.ts'),
    'router-imported database sources stay in the declaration program'
  );
  assert.deepEqual(
    files.filter(file => file.startsWith('packages/db/src/migrations/')),
    [],
    'migration files and snapshots stay out of the declaration build'
  );
  assert.deepEqual(
    files.filter(file => /^packages\/db\/src\/.*\.test\.[^/]+$/.test(file)),
    [],
    'database test files stay out of the declaration build'
  );
  assert.equal(
    files.includes('packages/db/src/test-globals.d.ts'),
    false,
    'database test globals stay out of the declaration build'
  );
});
