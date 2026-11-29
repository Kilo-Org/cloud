import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { RECEIPT_PREFIX, runBuildExport } from './vercel-export-build.mjs';
import { EXPORT_NAMES_ENV, EXPORT_RUN_ENV, WRITER_TOKEN_ENV } from './vercel-production-export.mjs';
import { fakeInfisical } from './vercel-export-fakes.mjs';

const PROJECT = 'kilocode-app';
const TOKEN = 'fixture-writer-token';
const RUN = '1234567890';
const ENV = {
  DATABASE_URL: 'postgres://fixture-user:fixture-pass@fixture-host/fixture',
  STRIPE_SECRET_KEY: 'sk_fixture_value_stripe',
  UNLISTED_NAME: 'fixture-unlisted-value',
};
const HOOK = fileURLToPath(new URL('./vercel-export-build.mjs', import.meta.url));

const RECEIPT_LINE =
  /^\[vercel-export\] receipt \S{1,128} (created_equal|exists_equal|exists_differs|failed)( reason=[a-z_]+)?$/;
const SUMMARY_LINE =
  /^\[vercel-export\] summary complete=(true|false) counts=names:\d+ created_equal:\d+ exists_equal:\d+ exists_differs:\d+ failed:\d+$/;

function recorder() {
  const lines = [];
  return { lines, write: line => lines.push(line) };
}

function unreachable() {
  throw new Error('this build must not send a request');
}

test('a build without the run marker is a no-op that cannot fail', async () => {
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: { ...ENV, [WRITER_TOKEN_ENV]: TOKEN },
    fetchImpl: unreachable,
    write: rec.write,
  });

  assert.equal(code, 0);
  assert.deepEqual(rec.lines, [
    `${RECEIPT_PREFIX} noop ${PROJECT} no export run marker; nothing exported`,
  ]);
});

test('a marked build without the writer token makes no request and still fails', async () => {
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: { ...ENV, [EXPORT_RUN_ENV]: RUN },
    fetchImpl: unreachable,
    write: rec.write,
  });

  assert.equal(code, 1);
  assert.deepEqual(rec.lines, [`${RECEIPT_PREFIX} failed ${PROJECT} reason=not_armed`]);
});

test('an armed build copies exactly the listed names and always fails', async () => {
  const infisical = fakeInfisical();
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: {
      ...ENV,
      [WRITER_TOKEN_ENV]: TOKEN,
      [EXPORT_RUN_ENV]: RUN,
      [EXPORT_NAMES_ENV]: 'DATABASE_URL,STRIPE_SECRET_KEY',
    },
    fetchImpl: infisical.fetchImpl,
    write: rec.write,
  });

  // The failure exit is what ends the deployment in ERROR, so it may never be 0 here.
  assert.equal(code, 1);
  assert.deepEqual(rec.lines, [
    `${RECEIPT_PREFIX} receipt DATABASE_URL created_equal`,
    `${RECEIPT_PREFIX} receipt STRIPE_SECRET_KEY created_equal`,
    `${RECEIPT_PREFIX} summary complete=true counts=names:2 created_equal:2 exists_equal:0 exists_differs:0 failed:0`,
  ]);
  for (const line of rec.lines.slice(0, -1)) assert.match(line, RECEIPT_LINE);
  assert.match(rec.lines.at(-1), SUMMARY_LINE);
  assert.deepEqual(
    infisical.requests
      .filter(request => request.route === 'secret' && request.method === 'POST')
      .map(request => request.name)
      .sort(),
    ['DATABASE_URL', 'STRIPE_SECRET_KEY']
  );
});

test('a listed name the build lacks fails the run instead of shrinking the copy', async () => {
  const infisical = fakeInfisical();
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: {
      ...ENV,
      [WRITER_TOKEN_ENV]: TOKEN,
      [EXPORT_RUN_ENV]: RUN,
      [EXPORT_NAMES_ENV]: 'MISSING_ONE,DATABASE_URL',
    },
    fetchImpl: infisical.fetchImpl,
    write: rec.write,
  });

  assert.equal(code, 1);
  assert.ok(
    rec.lines.includes(`${RECEIPT_PREFIX} receipt MISSING_ONE failed reason=missing_source`)
  );
  assert.match(
    rec.lines.at(-1),
    /complete=false counts=names:2 created_equal:1 exists_equal:0 exists_differs:0 failed:1$/
  );
});

test('the deadline stops the run and still prints one summary', async () => {
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: {
      ...ENV,
      [WRITER_TOKEN_ENV]: TOKEN,
      [EXPORT_RUN_ENV]: RUN,
      [EXPORT_NAMES_ENV]: 'DATABASE_URL,STRIPE_SECRET_KEY',
    },
    // No time left at all: every name is failed without a request.
    deadlineMs: 0,
    fetchImpl: unreachable,
    write: rec.write,
  });

  assert.equal(code, 1);
  assert.deepEqual(rec.lines, [
    `${RECEIPT_PREFIX} receipt DATABASE_URL failed reason=deadline`,
    `${RECEIPT_PREFIX} receipt STRIPE_SECRET_KEY failed reason=deadline`,
    `${RECEIPT_PREFIX} summary complete=false counts=names:2 created_equal:0 exists_equal:0 exists_differs:0 failed:2`,
  ]);
});

test('an empty name list is an incomplete run, never a green build', async () => {
  const rec = recorder();
  const code = await runBuildExport({
    project: PROJECT,
    env: {
      ...ENV,
      [WRITER_TOKEN_ENV]: TOKEN,
      [EXPORT_RUN_ENV]: RUN,
      [EXPORT_NAMES_ENV]: '',
    },
    fetchImpl: unreachable,
    write: rec.write,
  });

  assert.equal(code, 1);
  assert.deepEqual(rec.lines, [
    `${RECEIPT_PREFIX} summary complete=false counts=names:0 created_equal:0 exists_equal:0 exists_differs:0 failed:0`,
  ]);
});

test('no line ever carries the token or a value', async () => {
  const infisical = fakeInfisical();
  const rec = recorder();
  await runBuildExport({
    project: PROJECT,
    env: {
      ...ENV,
      [WRITER_TOKEN_ENV]: TOKEN,
      [EXPORT_RUN_ENV]: RUN,
      [EXPORT_NAMES_ENV]: 'DATABASE_URL,STRIPE_SECRET_KEY,MISSING_ONE',
    },
    fetchImpl: infisical.fetchImpl,
    write: rec.write,
  });

  for (const line of rec.lines) {
    for (const forbidden of [TOKEN, 'sk_fixture_value_stripe', 'postgres://fixture-user']) {
      assert.doesNotMatch(line, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
  }
});

test('the CLI is inert for an ordinary build and refuses bad arguments', () => {
  const ordinary = spawnSync(process.execPath, [HOOK, PROJECT], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.equal(
    ordinary.stdout,
    `${RECEIPT_PREFIX} noop ${PROJECT} no export run marker; nothing exported\n`
  );

  for (const args of [[], [PROJECT, 'extra'], ['']]) {
    const refused = spawnSync(process.execPath, [HOOK, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    assert.equal(refused.status, 2, String(args));
    assert.match(refused.stderr, /Usage: vercel-export-build\.mjs <vercel-project>/);
  }
});
