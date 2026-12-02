import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import {
  SECRET_NAMES,
  audienceUrl,
  fetchBundle,
  main,
  putSecrets,
} from './pages-worker-secrets.mjs';

const STS = 'https://sts.kiloapps.io';
const ACCOUNT = 'e115e769bcdd4c3d66af59d3332cb394';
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

function apiFetch({ put = () => ({ status: 200 }) } = {}) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/oidc'))
        return { status: 200, json: async () => ({ value: 'a.b.c' }) };
      if (String(url).endsWith('/v1/bundle'))
        return { status: 200, json: async () => bundle(values) };
      if (String(url).includes('/workers/scripts/')) {
        const body = JSON.parse(init.body);
        const answer = put(body);
        return {
          status: answer.status,
          json: async () => answer.json ?? { success: true, result: { name: body.name } },
        };
      }
      throw new Error(`unexpected fetch ${url}`);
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
  const fake = apiFetch();
  const secrets = await fetchBundle({
    oidcRequestUrl: 'https://example.test/oidc',
    oidcRequestToken: 'request-token',
    stsUrl: STS,
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(secrets, values);
  assert.equal(fake.calls.length, 2);
  assert.match(fake.calls[0].url, /audience=/);
  assert.equal(fake.calls[0].init.headers.authorization, 'Bearer request-token');
  assert.equal(fake.calls[1].url, `${STS}/v1/bundle`);
  assert.equal(fake.calls[1].init.body, '{}');
});

test('putSecrets writes each key to the existing Worker and confirms every name', async () => {
  const fake = apiFetch();
  const names = await putSecrets(values, {
    accountId: ACCOUNT,
    token: 'token',
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(names, SECRET_NAMES);
  assert.equal(fake.calls.length, SECRET_NAMES.length);
  for (const [index, name] of SECRET_NAMES.entries()) {
    const { url, init } = fake.calls[index];
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/pages-dev/secrets`
    );
    assert.equal(init.method, 'PUT');
    assert.equal(init.headers.authorization, 'Bearer token');
    assert.deepEqual(JSON.parse(init.body), { name, text: values[name], type: 'secret_text' });
  }
});

test('putSecrets fails on a missing Worker, a bad status or a missing receipt', async () => {
  for (const [put, expected] of [
    [() => ({ status: 404 }), /Worker pages-dev was not found/],
    [() => ({ status: 500 }), /returned HTTP 500/],
    [
      () => ({ status: 200, json: { success: false, result: { name: 'OTHER' } } }),
      /did not confirm/,
    ],
  ]) {
    const fake = apiFetch({ put });
    await assert.rejects(
      putSecrets(values, { accountId: ACCOUNT, token: 'token', fetchImpl: fake.fetchImpl }),
      expected
    );
  }
});

test('main prints names only and leaves GITHUB_OUTPUT untouched', async () => {
  const outputPath = '/tmp/pages-worker-secrets-proof-output';
  if (existsSync(outputPath)) throw new Error('proof path must start absent');
  const fake = apiFetch();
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
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        CLOUDFLARE_API_TOKEN: 'token',
        GITHUB_OUTPUT: outputPath,
      },
      fetchImpl: fake.fetchImpl,
    });
    assert.deepEqual(names, SECRET_NAMES);
  } finally {
    process.stdout.write = original;
  }
  assert.match(stdout, /wrote 4 names: NOTEBOOK_CLOUD_APP_SESSION_KEYS/);
  for (const value of Object.values(values)) assert.ok(!stdout.includes(value));
  assert.equal(existsSync(outputPath), false);
});
