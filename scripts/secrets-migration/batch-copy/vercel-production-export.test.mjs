import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INFISICAL_ENVIRONMENT,
  OUTCOMES,
  WRITER_TOKEN_ENV,
  destinationFor,
  enumerateExportNames,
  exclusionReason,
  receiptLines,
  runVercelProductionExport,
  secretFolder,
} from './vercel-production-export.mjs';
import { fakeInfisical } from './vercel-export-fakes.mjs';

const PROJECT = 'kilocode-app';
const FOLDER = secretFolder(PROJECT);
const TOKEN = 'fixture-writer-token';

// A build environment as Vercel's builder presents it: platform variables plus the project's own.
const BUILD_ENV = {
  VERCEL_ENV: 'production',
  VERCEL_URL: 'fixture.vercel.app',
  VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40),
  CI: '1',
  NX_DAEMON: 'false',
  TURBO_TELEMETRY_DISABLED: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  NPM_CONFIG_LOGLEVEL: 'warn',
  npm_config_user_agent: 'pnpm/11.1.2 npm/? node/v24',
  pnpm_config_store_dir: '/fixture/store',
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/root',
  PWD: '/vercel/path0/apps/web',
  SHLVL: '3',
  _: '/usr/bin/env',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  TZ: 'UTC',
  GITHUB_TOKEN: 'platform-injected',
  HOSTNAME: 'builder',
  [WRITER_TOKEN_ENV]: TOKEN,
  NEXT_PUBLIC_APP_URL: 'https://fixture.example',
  STRIPE_SECRET_KEY: 'sk_fixture_value_stripe',
  EMAIL_FROM: 'noreply@fixture.example',
};

function secretRequests(infisical) {
  return infisical.requests.filter(request => request.route === 'secret');
}

function outcomes(result) {
  return result.receipts.map(receipt => [receipt.name, receipt.outcome]);
}

test('the production slug is the project environment every destination and request names', () => {
  assert.equal(INFISICAL_ENVIRONMENT, 'production');
  assert.equal(destinationFor(PROJECT, 'STRIPE_SECRET_KEY'), `${FOLDER}/STRIPE_SECRET_KEY`);
  assert.equal(FOLDER, '/migration-temp/vercel/kilocode-app/production');
});

test('enumeration keeps every user-defined name and excludes platform names by class', () => {
  const { names, excluded } = enumerateExportNames(BUILD_ENV);
  assert.deepEqual(names, ['EMAIL_FROM', 'NEXT_PUBLIC_APP_URL', 'STRIPE_SECRET_KEY']);

  const reasons = new Map(excluded.map(({ name, reason }) => [name, reason]));
  assert.equal(reasons.get(WRITER_TOKEN_ENV), 'writer_token');
  for (const platform of [
    'VERCEL_ENV',
    'VERCEL_URL',
    'CI',
    'NX_DAEMON',
    'TURBO_TELEMETRY_DISABLED',
    'NEXT_TELEMETRY_DISABLED',
    'NPM_CONFIG_LOGLEVEL',
    'npm_config_user_agent',
    'pnpm_config_store_dir',
    'PATH',
    'HOME',
    'PWD',
    'SHLVL',
    '_',
    'LANG',
    'LC_ALL',
    'TZ',
    'GITHUB_TOKEN',
    'HOSTNAME',
  ]) {
    assert.equal(reasons.get(platform), 'platform_variable', platform);
  }
  // Nothing user-defined is dropped: the counts account for every name in the environment.
  assert.equal(names.length + excluded.length, Object.keys(BUILD_ENV).length);
});

test('a name outside the destination key format is listed, never transformed', () => {
  const { names, excluded } = enumerateExportNames({ stripe_secret: 'x', 'Mixed-Case': 'y' });
  assert.deepEqual(names, []);
  assert.deepEqual(excluded, [
    { name: 'Mixed-Case', reason: 'unsupported_name' },
    { name: 'stripe_secret', reason: 'unsupported_name' },
  ]);
  assert.equal(exclusionReason('STRIPE_SECRET_KEY'), undefined);
});

test('every STS/UTS name and customer secret is an exclusion, never a copied source', () => {
  for (const [name, reason] of [
    ['UTS_KILO_WEB_CLIENT_KEY', 'token_service_prefix'],
    ['UTS_TOKEN', 'token_service_prefix'],
    ['STS_TOKEN', 'token_service_prefix'],
    ['STS_SIGNING_PRIVATE_KEY', 'token_service_prefix'],
    ['STS_ISSUERS', 'token_service_prefix'],
    ['STS_SECURE_PROXY_FORWARD', 'token_service_prefix'],
    ['CUSTOMER_API_KEY', 'customer_secret'],
    ['BYOK_ENCRYPTION_KEY', undefined],
    ['AES_KEY', undefined],
  ]) {
    assert.equal(exclusionReason(name), reason, name);
  }

  const { names, excluded } = enumerateExportNames({
    STS_SIGNING_KEY: 'a',
    UTS_ANYTHING: 'b',
    CUSTOMER_API_KEY: 'c',
    BYOK_ENCRYPTION_KEY: 'd',
  });
  assert.deepEqual(names, ['BYOK_ENCRYPTION_KEY']);
  assert.deepEqual(excluded, [
    { name: 'CUSTOMER_API_KEY', reason: 'customer_secret' },
    { name: 'STS_SIGNING_KEY', reason: 'token_service_prefix' },
    { name: 'UTS_ANYTHING', reason: 'token_service_prefix' },
  ]);
});

test('a run creates the project folder, then copies every name into it', async () => {
  const infisical = fakeInfisical();
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: BUILD_ENV,
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });

  assert.equal(result.outcome, 'complete');
  assert.equal(result.folders, 'created');
  assert.deepEqual(
    infisical.requests
      .filter(request => request.route === 'folder')
      .map(request => [request.path, request.name]),
    [
      ['/migration-temp', 'vercel'],
      ['/migration-temp/vercel', 'kilocode-app'],
      ['/migration-temp/vercel/kilocode-app', 'production'],
    ]
  );
  assert.deepEqual(outcomes(result), [
    ['EMAIL_FROM', 'created_equal'],
    ['NEXT_PUBLIC_APP_URL', 'created_equal'],
    ['STRIPE_SECRET_KEY', 'created_equal'],
  ]);
  for (const name of ['EMAIL_FROM', 'NEXT_PUBLIC_APP_URL', 'STRIPE_SECRET_KEY']) {
    assert.equal(infisical.store.get(`${FOLDER}/${name}`), BUILD_ENV[name]);
  }
  for (const request of secretRequests(infisical)) {
    assert.equal(request.secretPath, FOLDER, 'every request names the project folder');
  }
});

test('a second run reports the folder and targets that already exist', async () => {
  const infisical = fakeInfisical();
  const env = { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY };
  await runVercelProductionExport({
    project: PROJECT,
    env,
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  const again = await runVercelProductionExport({
    project: PROJECT,
    env,
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.equal(again.folders, 'exists');
  assert.deepEqual(outcomes(again), [['STRIPE_SECRET_KEY', 'exists_equal']]);
});

test('an existing equal target is reported and never overwritten', async () => {
  const infisical = fakeInfisical({
    initial: { [`${FOLDER}/STRIPE_SECRET_KEY`]: BUILD_ENV.STRIPE_SECRET_KEY },
  });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.deepEqual(outcomes(result), [['STRIPE_SECRET_KEY', 'exists_equal']]);
  assert.equal(infisical.store.get(`${FOLDER}/STRIPE_SECRET_KEY`), BUILD_ENV.STRIPE_SECRET_KEY);
});

test('an existing different target is reported and left untouched', async () => {
  const infisical = fakeInfisical({
    initial: { [`${FOLDER}/STRIPE_SECRET_KEY`]: 'value-from-an-earlier-run' },
  });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.deepEqual(outcomes(result), [['STRIPE_SECRET_KEY', 'exists_differs']]);
  assert.equal(infisical.store.get(`${FOLDER}/STRIPE_SECRET_KEY`), 'value-from-an-earlier-run');
});

test('a refused read or write is a failure for that row alone', async () => {
  const refusedRead = fakeInfisical({ getStatus: name => (name === 'EMAIL_FROM' ? 500 : 200) });
  const read = await runVercelProductionExport({
    project: PROJECT,
    env: { EMAIL_FROM: BUILD_ENV.EMAIL_FROM, STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: refusedRead.fetchImpl,
  });
  assert.deepEqual(outcomes(read), [
    ['EMAIL_FROM', 'failed'],
    ['STRIPE_SECRET_KEY', 'created_equal'],
  ]);

  const refusedWrite = fakeInfisical({ postStatus: name => (name === 'EMAIL_FROM' ? 422 : 200) });
  const write = await runVercelProductionExport({
    project: PROJECT,
    env: { EMAIL_FROM: BUILD_ENV.EMAIL_FROM },
    accessToken: TOKEN,
    fetchImpl: refusedWrite.fetchImpl,
  });
  assert.deepEqual(outcomes(write), [['EMAIL_FROM', 'failed']]);
  assert.equal(refusedWrite.store.size, 0);
});

test('a read-back the server altered is a failure, never an accepted approximation', async () => {
  const tampered = fakeInfisical({ tamper: (_name, value) => `${value}\n` });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: tampered.fetchImpl,
  });
  assert.deepEqual(outcomes(result), [['STRIPE_SECRET_KEY', 'failed']]);
});

test('values Infisical would normalize or expand are refused before any request', async () => {
  const infisical = fakeInfisical();
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: {
      TRAILING_SPACE: 'value  ',
      BLANK_LINES: 'line\n\n',
      REFERENCE: 'prefix-${OTHER_SECRET}',
      EMPTY: '',
      ORDINARY: 'value',
    },
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.deepEqual(outcomes(result), [
    ['BLANK_LINES', 'failed'],
    ['EMPTY', 'failed'],
    ['ORDINARY', 'created_equal'],
    ['REFERENCE', 'failed'],
    ['TRAILING_SPACE', 'failed'],
  ]);
  assert.deepEqual(
    secretRequests(infisical).map(request => request.name),
    ['ORDINARY', 'ORDINARY']
  );
});

test('a folder that cannot be created fails every row without writing a secret', async () => {
  const infisical = fakeInfisical({ folderStatus: () => 403 });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.equal(result.folders, 'failed');
  assert.deepEqual(outcomes(result), [['STRIPE_SECRET_KEY', 'failed']]);
  assert.deepEqual(secretRequests(infisical), []);
  assert.equal(infisical.store.size, 0);
});

test('receipts carry names and outcomes only, never a value', async () => {
  const infisical = fakeInfisical({
    initial: { [`${FOLDER}/EMAIL_FROM`]: 'an-existing-different-value' },
  });
  const env = { ...BUILD_ENV, MULTILINE: `line one\nline two\n` };
  const result = await runVercelProductionExport({
    project: PROJECT,
    env,
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  const lines = receiptLines(PROJECT, result);
  const text = lines.join('\n');
  for (const value of [
    BUILD_ENV.STRIPE_SECRET_KEY,
    BUILD_ENV.NEXT_PUBLIC_APP_URL,
    BUILD_ENV.EMAIL_FROM,
    BUILD_ENV[WRITER_TOKEN_ENV],
    'an-existing-different-value',
    'line one',
    TOKEN,
  ]) {
    assert.equal(text.includes(value), false, 'a receipt must not contain a value');
  }
  assert.deepEqual(
    new Set(result.receipts.map(receipt => receipt.outcome)),
    new Set(['created_equal', 'exists_differs'])
  );
  for (const receipt of result.receipts) assert.ok(OUTCOMES.includes(receipt.outcome));
  assert.equal(lines[0], `folders\tvercel/kilocode-app/production\tcreated`);
  assert.equal(lines.filter(line => line.startsWith('receipt\t')).length, 4);
  assert.ok(
    lines.includes(`excluded\tvercel/kilocode-app/production\t${WRITER_TOKEN_ENV}\twriter_token`)
  );
  assert.equal(
    lines.at(-1),
    [
      'summary',
      'vercel/kilocode-app/production',
      'names=4',
      'created_equal=3',
      'exists_equal=0',
      'exists_differs=1',
      'failed=0',
      `excluded=${result.excluded.length}`,
    ].join('\t')
  );
});

test('a run without a token or fetch implementation is refused, not attempted', async () => {
  const infisical = fakeInfisical();
  for (const accessToken of ['', undefined, 1]) {
    assert.deepEqual(
      await runVercelProductionExport({
        project: PROJECT,
        env: BUILD_ENV,
        accessToken,
        fetchImpl: infisical.fetchImpl,
      }),
      { outcome: 'invalid_input', folders: 'skipped', receipts: [], excluded: [] }
    );
  }
  assert.equal(infisical.requests.length, 0);
});
