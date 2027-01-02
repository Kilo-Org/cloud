import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { identityRolePasswords, localAuthDir } from './paths.js';

const defaultAuthDir = fileURLToPath(new URL('../../../.wrangler/dev-auth/', import.meta.url));

void test('localAuthDir resolves absolute and relative KILO_DEV_AUTH_DIR overrides', () => {
  assert.equal(
    localAuthDir({ KILO_DEV_AUTH_DIR: '/tmp/kilo-auth/./nested/../dev-auth' }),
    resolve('/tmp/kilo-auth/dev-auth')
  );
  assert.equal(
    localAuthDir({ KILO_DEV_AUTH_DIR: 'relative/./nested/../dev-auth' }),
    resolve('relative/dev-auth')
  );
  assert.equal(localAuthDir({ KILO_DEV_AUTH_DIR: '.' }), process.cwd());
});

void test('localAuthDir falls back to the repository dev-auth directory when unset or empty', () => {
  for (const env of [
    {},
    { KILO_DEV_AUTH_DIR: undefined },
    { KILO_DEV_AUTH_DIR: '' },
  ] satisfies Record<string, string | undefined>[]) {
    const resolved = localAuthDir(env);
    assert.equal(resolved, defaultAuthDir);
    assert.ok(resolved.endsWith(`${sep}.wrangler${sep}dev-auth${sep}`));
    assert.notEqual(resolved, process.cwd());
  }
});

void test('localAuthDir does not leak process.env.KILO_DEV_AUTH_DIR for explicit env objects', () => {
  const previous = process.env.KILO_DEV_AUTH_DIR;
  process.env.KILO_DEV_AUTH_DIR = '/tmp/leaked-from-process-env';
  try {
    assert.equal(localAuthDir({}), defaultAuthDir);
    assert.equal(localAuthDir({ KILO_DEV_AUTH_DIR: '' }), defaultAuthDir);
    assert.equal(
      localAuthDir({ KILO_DEV_AUTH_DIR: '/tmp/explicit-dev-auth' }),
      resolve('/tmp/explicit-dev-auth')
    );
  } finally {
    if (previous === undefined) {
      delete process.env.KILO_DEV_AUTH_DIR;
    } else {
      process.env.KILO_DEV_AUTH_DIR = previous;
    }
  }
});

void test('module-level authDir honors KILO_DEV_AUTH_DIR in a fresh process', () => {
  const override = resolve('/tmp/kilo-dev-auth-fresh-process');
  const moduleUrl = pathToFileURL(fileURLToPath(new URL('./paths.ts', import.meta.url))).href;
  const script = [
    `import { authDir } from ${JSON.stringify(moduleUrl)};`,
    'process.stdout.write(authDir);',
  ].join('\n');
  const result = spawnSync(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script],
    {
      cwd: process.cwd(),
      env: { ...process.env, KILO_DEV_AUTH_DIR: override },
      encoding: 'utf8',
    }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, override);
});

void test('identityRolePasswords falls back to defaults when env vars are omitted', () => {
  assert.deepEqual(identityRolePasswords({}), {
    app: 'uts-local-app',
    pat: 'uts-local-pat',
    reader: 'uts-local-reader',
    import: 'uts-local-import',
  });
});

void test('identityRolePasswords falls back to defaults for empty-string env vars', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: '',
      UTS_PG_PAT_A_PASSWORD: '',
      UTS_PG_READER_A_PASSWORD: '',
      UTS_PG_IMPORT_PASSWORD: '',
    }),
    {
      app: 'uts-local-app',
      pat: 'uts-local-pat',
      reader: 'uts-local-reader',
      import: 'uts-local-import',
    }
  );
});

void test('identityRolePasswords handles a mix of empty and non-empty env vars', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: '',
      UTS_PG_PAT_A_PASSWORD: 'custom-pat',
      UTS_PG_READER_A_PASSWORD: '',
      UTS_PG_IMPORT_PASSWORD: 'custom-import',
    }),
    {
      app: 'uts-local-app',
      pat: 'custom-pat',
      reader: 'uts-local-reader',
      import: 'custom-import',
    }
  );
});

void test('identityRolePasswords preserves non-empty env values verbatim', () => {
  assert.deepEqual(
    identityRolePasswords({
      UTS_PG_APP_A_PASSWORD: 'custom-app',
      UTS_PG_PAT_A_PASSWORD: 'custom-pat',
      UTS_PG_READER_A_PASSWORD: 'custom-reader',
      UTS_PG_IMPORT_PASSWORD: 'custom-import',
    }),
    {
      app: 'custom-app',
      pat: 'custom-pat',
      reader: 'custom-reader',
      import: 'custom-import',
    }
  );
});
