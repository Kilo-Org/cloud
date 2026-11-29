import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { admitVercelBuild } from './vercel-export-admission.mjs';
import { RECEIPT_PREFIX, runBuildExport } from './vercel-export-build.mjs';
import { WRITER_TOKEN_ENV } from './vercel-production-export.mjs';
import { fakeInfisical } from './vercel-export-fakes.mjs';

const TOKEN = 'fixture-writer-token';
const PRODUCTION = { VERCEL_ENV: 'production', STRIPE_SECRET_KEY: 'sk_fixture_value_stripe' };

function recorder() {
  const lines = [];
  return { lines, write: line => lines.push(line) };
}

function unreachable() {
  throw new Error('the build step must not send a request');
}

test('admission requires a covered project and a production-target build', () => {
  assert.deepEqual(admitVercelBuild({ project: 'kilocode-app', buildMetadata: PRODUCTION }), {
    outcome: 'admitted',
    project: 'kilocode-app',
    environment: 'production',
  });
  for (const project of ['kilocode-global-app', '', undefined, 'KILOCODE-APP']) {
    assert.deepEqual(admitVercelBuild({ project, buildMetadata: PRODUCTION }), {
      outcome: 'unreviewed_project',
    });
  }
  for (const [name, metadata] of [
    ['preview', { VERCEL_ENV: 'preview' }],
    ['development', { VERCEL_ENV: 'development' }],
    ['unset', {}],
    ['hosted staging', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
    ['custom environment', { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' }],
  ]) {
    assert.deepEqual(
      admitVercelBuild({ project: 'kilocode-app', buildMetadata: metadata }),
      {
        outcome: 'not_production',
      },
      name
    );
  }
  assert.deepEqual(admitVercelBuild({ project: 'kilocode-app', buildMetadata: null }), {
    outcome: 'invalid_input',
  });
});

test('an ordinary build without the writer token is a no-op that cannot fail', async () => {
  for (const env of [{}, { ...PRODUCTION, [WRITER_TOKEN_ENV]: '' }, { PATH: '/usr/bin' }]) {
    const { lines, write } = recorder();
    assert.equal(
      await runBuildExport({ project: 'kilocode-app', env, fetchImpl: unreachable, write }),
      0
    );
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^noop\tkilocode-app\tno STEP1_WRITER_TOKEN .*nothing exported$/);
  }
});

test('a token on a build that is not a production target refuses without a request', async () => {
  const { lines, write } = recorder();
  const exit = await runBuildExport({
    project: 'kilocode-app',
    env: { VERCEL_ENV: 'preview', [WRITER_TOKEN_ENV]: TOKEN, STRIPE_SECRET_KEY: 'x' },
    fetchImpl: unreachable,
    write,
  });
  assert.equal(exit, 0);
  assert.deepEqual(lines, [`refused\tkilocode-app\tnot_production\tnothing exported`]);
});

test('an armed production build exports and reports names-only receipts', async () => {
  const infisical = fakeInfisical();
  const { lines, write } = recorder();
  const exit = await runBuildExport({
    project: 'kilocode-app',
    env: { ...PRODUCTION, [WRITER_TOKEN_ENV]: TOKEN },
    fetchImpl: infisical.fetchImpl,
    write,
  });
  assert.equal(exit, 0);
  assert.deepEqual(lines, [
    'folders\tvercel/kilocode-app/production\tcreated',
    'receipt\tvercel\tvercel/kilocode-app/production\tSTRIPE_SECRET_KEY\tcreated_equal',
    'excluded\tvercel/kilocode-app/production\tSTEP1_WRITER_TOKEN\twriter_token',
    'excluded\tvercel/kilocode-app/production\tVERCEL_ENV\tplatform_variable',
    [
      'summary',
      'vercel/kilocode-app/production',
      'names=1',
      'created_equal=1',
      'exists_equal=0',
      'exists_differs=0',
      'failed=0',
      'excluded=2',
    ].join('\t'),
  ]);
  assert.equal(lines.join('\n').includes(TOKEN), false);
  assert.equal(lines.join('\n').includes(PRODUCTION.STRIPE_SECRET_KEY), false);
});

test('a failed row or an uncreatable folder fails the export build, and only that build', async () => {
  for (const infisical of [
    fakeInfisical({ getStatus: () => 500 }),
    fakeInfisical({ folderStatus: () => 403 }),
  ]) {
    const { lines, write } = recorder();
    const exit = await runBuildExport({
      project: 'kilocode-app',
      env: { ...PRODUCTION, [WRITER_TOKEN_ENV]: TOKEN },
      fetchImpl: infisical.fetchImpl,
      write,
    });
    assert.equal(exit, 1);
    assert.ok(
      lines.some(
        line =>
          line === 'receipt\tvercel\tvercel/kilocode-app/production\tSTRIPE_SECRET_KEY\tfailed'
      )
    );
  }
});

test('the CLI prints one line and exits 0 for a build with no token', () => {
  const stdout = execFileSync(
    process.execPath,
    ['scripts/secrets-migration/batch-copy/vercel-export-build.mjs', 'kilocode-app'],
    {
      cwd: new URL('../../..', import.meta.url),
      env: { PATH: process.env.PATH, VERCEL_ENV: 'production' },
      encoding: 'utf8',
    }
  );
  assert.equal(
    stdout.trim(),
    `${RECEIPT_PREFIX} noop\tkilocode-app\tno STEP1_WRITER_TOKEN in this build; nothing exported`
  );
});

test('the CLI never prints the token, even when it refuses the build', () => {
  const stdout = execFileSync(
    process.execPath,
    ['scripts/secrets-migration/batch-copy/vercel-export-build.mjs', 'kilocode-app'],
    {
      cwd: new URL('../../..', import.meta.url),
      env: { PATH: process.env.PATH, VERCEL_ENV: 'preview', [WRITER_TOKEN_ENV]: TOKEN },
      encoding: 'utf8',
    }
  );
  assert.equal(
    stdout.trim(),
    `${RECEIPT_PREFIX} refused\tkilocode-app\tnot_production\tnothing exported`
  );
  assert.equal(stdout.includes(TOKEN), false);
});

test('the CLI refuses a missing or extra project argument', () => {
  for (const args of [[], ['kilocode-app', 'extra']]) {
    assert.throws(
      () => {
        execFileSync(
          process.execPath,
          ['scripts/secrets-migration/batch-copy/vercel-export-build.mjs', ...args],
          {
            cwd: new URL('../../..', import.meta.url),
            env: { PATH: process.env.PATH },
            encoding: 'utf8',
          }
        );
      },
      error => error.status === 2
    );
  }
});
