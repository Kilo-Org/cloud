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

test('STS/UTS credentials and customer secrets are listed as exclusions, never copied', () => {
  for (const [name, reason] of [
    ['UTS_KILO_WEB_CLIENT_KEY', 'sts_uts_credential'],
    ['STS_TOKEN', 'sts_uts_credential'],
    ['STS_SIGNING_PRIVATE_KEY', 'sts_uts_credential'],
    ['CUSTOMER_API_KEY', 'customer_secret'],
    ['STS_ISSUERS', undefined],
    ['STS_SECURE_PROXY_FORWARD', undefined],
    ['BYOK_ENCRYPTION_KEY', undefined],
  ]) {
    assert.equal(exclusionReason(name), reason, name);
  }

  const { names, excluded } = enumerateExportNames({
    STS_SIGNING_KEY: 'a',
    CUSTOMER_API_KEY: 'b',
    STS_ISSUERS: 'c',
    BYOK_ENCRYPTION_KEY: 'd',
  });
  assert.deepEqual(names, ['BYOK_ENCRYPTION_KEY', 'STS_ISSUERS']);
  assert.deepEqual(excluded, [
    { name: 'CUSTOMER_API_KEY', reason: 'customer_secret' },
    { name: 'STS_SIGNING_KEY', reason: 'sts_uts_credential' },
  ]);
});

test('a run creates the folders shallowest-first, then creates and verifies each name', async () => {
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
      ['/', 'migration-temp'],
      ['/migration-temp', 'vercel'],
      ['/migration-temp/vercel', 'kilocode-app'],
      ['/migration-temp/vercel/kilocode-app', 'production'],
    ]
  );
  assert.deepEqual(result.receipts, [
    {
      source: 'vercel',
      scope: 'vercel/kilocode-app/production',
      name: 'EMAIL_FROM',
      outcome: 'created_equal',
    },
    {
      source: 'vercel',
      scope: 'vercel/kilocode-app/production',
      name: 'NEXT_PUBLIC_APP_URL',
      outcome: 'created_equal',
    },
    {
      source: 'vercel',
      scope: 'vercel/kilocode-app/production',
      name: 'STRIPE_SECRET_KEY',
      outcome: 'created_equal',
    },
  ]);
  assert.equal(infisical.store.get(`${FOLDER}/STRIPE_SECRET_KEY`), BUILD_ENV.STRIPE_SECRET_KEY);
  // One create per name, then one read-back; nothing is updated.
  assert.deepEqual(
    secretRequests(infisical).map(request => request.method),
    ['GET', 'POST', 'GET', 'GET', 'POST', 'GET', 'GET', 'POST', 'GET']
  );
  const create = JSON.parse(
    secretRequests(infisical).find(request => request.method === 'POST').body
  );
  assert.deepEqual(create, {
    projectId: '8cf601df-1c5a-4c8f-9e21-7e9af6728b06',
    environment: 'production',
    secretPath: FOLDER,
    secretValue: BUILD_ENV.EMAIL_FROM,
    type: 'shared',
  });
});

test('a second run reports the folders and targets that already exist', async () => {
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
  assert.deepEqual(
    again.receipts.map(receipt => receipt.outcome),
    ['exists_equal']
  );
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
  assert.deepEqual(
    result.receipts.map(receipt => receipt.outcome),
    ['exists_equal']
  );
  assert.deepEqual(
    secretRequests(infisical).map(request => request.method),
    ['GET']
  );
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
  assert.deepEqual(
    result.receipts.map(receipt => receipt.outcome),
    ['exists_differs']
  );
  assert.equal(infisical.store.get(`${FOLDER}/STRIPE_SECRET_KEY`), 'value-from-an-earlier-run');
  assert.deepEqual(
    secretRequests(infisical).map(request => request.method),
    ['GET']
  );
});

test('a Create that loses a race reports the target that was already there', async () => {
  const infisical = fakeInfisical({
    initial: { [`${FOLDER}/EMAIL_FROM`]: BUILD_ENV.EMAIL_FROM },
    getStatus: (_name, requests) =>
      requests.filter(request => request.route === 'secret' && request.method === 'GET').length ===
      1
        ? 404
        : 200,
  });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { EMAIL_FROM: BUILD_ENV.EMAIL_FROM },
    accessToken: TOKEN,
    fetchImpl: infisical.fetchImpl,
  });
  assert.deepEqual(
    result.receipts.map(receipt => receipt.outcome),
    ['exists_equal']
  );
  assert.deepEqual(
    secretRequests(infisical).map(request => request.method),
    ['GET', 'POST', 'GET']
  );
});

test('a refused read or write is a failure for that row alone', async () => {
  const refusedRead = fakeInfisical({ getStatus: name => (name === 'EMAIL_FROM' ? 500 : 200) });
  const read = await runVercelProductionExport({
    project: PROJECT,
    env: { EMAIL_FROM: BUILD_ENV.EMAIL_FROM, STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: refusedRead.fetchImpl,
  });
  assert.deepEqual(
    read.receipts.map(receipt => [receipt.name, receipt.outcome]),
    [
      ['EMAIL_FROM', 'failed'],
      ['STRIPE_SECRET_KEY', 'created_equal'],
    ]
  );

  const refusedWrite = fakeInfisical({ postStatus: name => (name === 'EMAIL_FROM' ? 422 : 200) });
  const write = await runVercelProductionExport({
    project: PROJECT,
    env: { EMAIL_FROM: BUILD_ENV.EMAIL_FROM },
    accessToken: TOKEN,
    fetchImpl: refusedWrite.fetchImpl,
  });
  assert.deepEqual(
    write.receipts.map(receipt => receipt.outcome),
    ['failed']
  );
  assert.equal(refusedWrite.store.size, 0);
});

test('a value the server would alter is a failure, never a stored approximation', async () => {
  const tampered = fakeInfisical({ tamper: (_name, value) => `${value}\n` });
  const result = await runVercelProductionExport({
    project: PROJECT,
    env: { STRIPE_SECRET_KEY: BUILD_ENV.STRIPE_SECRET_KEY },
    accessToken: TOKEN,
    fetchImpl: tampered.fetchImpl,
  });
  assert.deepEqual(
    result.receipts.map(receipt => receipt.outcome),
    ['failed']
  );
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
  assert.deepEqual(
    new Map(result.receipts.map(receipt => [receipt.name, receipt.outcome])),
    new Map([
      ['BLANK_LINES', 'failed'],
      ['EMPTY', 'failed'],
      ['ORDINARY', 'created_equal'],
      ['REFERENCE', 'failed'],
      ['TRAILING_SPACE', 'failed'],
    ])
  );
  assert.deepEqual(
    secretRequests(infisical).map(request => request.name),
    ['ORDINARY', 'ORDINARY', 'ORDINARY']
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
  assert.deepEqual(
    result.receipts.map(receipt => receipt.outcome),
    ['failed']
  );
  assert.deepEqual(secretRequests(infisical), []);
  assert.equal(infisical.store.size, 0);
});

test('receipts carry names and outcomes only, never a value', async () => {
  const infisical = fakeInfisical({
    initial: { [`${FOLDER}/EMAIL_FROM`]: 'an-existing-different-value' },
  });
  const env = { ...BUILD_ENV, UNREADABLE: 'a'.repeat(70_000) };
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
    TOKEN,
  ]) {
    assert.equal(text.includes(value), false, 'a receipt must not contain a value');
  }
  assert.deepEqual(
    new Set(result.receipts.map(receipt => receipt.outcome)),
    new Set(['created_equal', 'exists_differs', 'failed'])
  );
  for (const receipt of result.receipts) assert.ok(OUTCOMES.includes(receipt.outcome));
  assert.equal(lines[0], 'folders\tvercel/kilocode-app/production\tcreated');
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
      'created_equal=2',
      'exists_equal=0',
      'exists_differs=1',
      'failed=1',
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
