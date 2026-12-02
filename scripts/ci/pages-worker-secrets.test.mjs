import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { SECRET_NAMES, audienceUrl, fetchBundle, main, runBulk } from './pages-worker-secrets.mjs';

const STS = 'https://sts.kiloapps.io';
const values = Object.fromEntries(SECRET_NAMES.map((name, index) => [name, `fake-${index}-value`]));

function bundle(secrets, extra = {}) {
  return {
    status: 'ok',
    workload: 'ci-deploy-pages-dev',
    stale: false,
    missing: [],
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    ...extra,
  };
}

function fetchWith(answers) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push([String(url), init]);
      const next = answers.shift();
      if (!next) throw new Error('unexpected fetch');
      return { status: 200, json: async () => next };
    },
  };
}

test('audienceUrl carries the STS origin as the audience', () => {
  assert.equal(
    audienceUrl('https://example.test/oidc?x=1', STS).toString(),
    'https://example.test/oidc?x=1&audience=https%3A%2F%2Fsts.kiloapps.io'
  );
});

test('fetchBundle reads the four values through OIDC and the workload bundle', async () => {
  const fake = fetchWith([{ value: 'a.b.c' }, bundle(values)]);
  const secrets = await fetchBundle({
    oidcRequestUrl: 'https://example.test/oidc',
    oidcRequestToken: 'request-token',
    stsUrl: STS,
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(secrets, values);
  assert.equal(fake.calls.length, 2);
  assert.match(fake.calls[0][0], /audience=/);
  assert.equal(fake.calls[0][1].headers.authorization, 'Bearer request-token');
  assert.equal(fake.calls[1][0], `${STS}/v1/bundle`);
  assert.equal(fake.calls[1][1].body, '{}');
  assert.equal(fake.calls[1][1].headers.authorization, 'Bearer a.b.c');
});

test('fetchBundle names missing keys and refuses stale, foreign or failed bundles', async () => {
  const missing = fetchWith([{ value: 'a.b.c' }, bundle({ ...values, PAGES_SLACK_BOT_TOKEN: '' })]);
  await assert.rejects(
    fetchBundle({
      oidcRequestUrl: 'https://example.test/oidc',
      oidcRequestToken: 't',
      stsUrl: STS,
      fetchImpl: missing.fetchImpl,
    }),
    /lacks: PAGES_SLACK_BOT_TOKEN/
  );
  for (const extra of [{ stale: true }, { workload: 'ci-other' }, { status: 'denied' }]) {
    const fake = fetchWith([{ value: 'a.b.c' }, bundle(values, extra)]);
    await assert.rejects(
      fetchBundle({
        oidcRequestUrl: 'https://example.test/oidc',
        oidcRequestToken: 't',
        stsUrl: STS,
        fetchImpl: fake.fetchImpl,
      }),
      /no usable ci-deploy-pages-dev bundle/
    );
  }
});

test('runBulk sends the values on stdin, keeps them out of the environment and writes nothing', () => {
  let captured;
  const names = runBulk(values, {
    cwd: '/tmp',
    env: { ...values, CLOUDFLARE_API_TOKEN: 'token', GITHUB_OUTPUT: '/tmp/output' },
    spawnImpl: (command, args, options) => {
      captured = { command, args, options };
      return {
        status: 0,
        stdout: 'Finished processing secrets file:\n✨ 4 secrets successfully created\n',
      };
    },
  });
  assert.deepEqual(names, SECRET_NAMES);
  assert.equal(captured.command, '/tmp/node_modules/.bin/wrangler');
  assert.deepEqual(captured.args, ['secret', 'bulk']);
  assert.deepEqual(JSON.parse(captured.options.input), values);
  assert.equal(captured.options.stdio[0], 'pipe');
  assert.equal(captured.options.env.CLOUDFLARE_API_TOKEN, 'token');
  assert.equal(captured.options.env.WRANGLER_LOG, 'none');
  assert.equal(captured.options.env.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(captured.options.env.WRANGLER_LOG_SANITIZE, 'true');
  assert.equal(captured.options.env.GITHUB_OUTPUT, '/tmp/output');
  for (const name of SECRET_NAMES) assert.equal(captured.options.env[name], undefined);
});

test('runBulk fails without a positive bulk-completion receipt, even on exit 0', () => {
  const receipt = 'Finished processing secrets file:\n✨ 4 secrets successfully created\n';
  for (const [status, stdout] of [
    [0, ''],
    [0, 'Finished processing secrets file:\n'],
    [0, '✨ 4 secrets successfully created\n'],
    [1, receipt],
  ]) {
    assert.throws(
      () => runBulk(values, { spawnImpl: () => ({ status, stdout }) }),
      /wrangler secret bulk (?:exited 1|returned no completion receipt)/
    );
  }
});

test('runBulk accepts an idempotent no-op only with the finished receipt', () => {
  const names = runBulk(values, {
    spawnImpl: () => ({
      status: 0,
      stdout: 'Finished processing secrets file:\nNo secrets were created or deleted\n',
    }),
  });
  assert.deepEqual(names, SECRET_NAMES);
});

test('main prints names only and leaves GITHUB_OUTPUT untouched', async () => {
  const fake = fetchWith([{ value: 'a.b.c' }, bundle(values)]);
  const outputPath = '/tmp/pages-worker-secrets-proof-output';
  if (existsSync(outputPath)) throw new Error('proof path must start absent');
  let stdout = '';
  const original = process.stdout.write;
  process.stdout.write = chunk => {
    stdout += chunk;
    return true;
  };
  try {
    const names = await main({
      env: {
        STS_URL: STS,
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
        GITHUB_OUTPUT: outputPath,
      },
      fetchImpl: fake.fetchImpl,
      spawnImpl: () => ({
        status: 0,
        stdout: 'Finished processing secrets file:\n✨ 4 secrets successfully created\n',
      }),
    });
    assert.deepEqual(names, SECRET_NAMES);
  } finally {
    process.stdout.write = original;
  }
  assert.match(stdout, /wrote 4 names: NOTEBOOK_CLOUD_APP_SESSION_KEYS/);
  for (const value of Object.values(values)) assert.ok(!stdout.includes(value));
  assert.equal(existsSync(outputPath), false);
});
