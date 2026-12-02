import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import {
  SECRET_NAMES,
  WORKER_TOKEN_NAME,
  audienceUrl,
  fetchBundle,
  main,
  patchSecrets,
} from './pages-worker-secrets.mjs';

const STS = 'https://sts.kiloapps.io';
const ACCOUNT = 'e115e769bcdd4c3d66af59d3332cb394';
const values = Object.fromEntries(SECRET_NAMES.map((name, index) => [name, `fake-${index}-value`]));
const token = 'fake-worker-scope-token';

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

function receipt(secrets) {
  return {
    success: true,
    result: Object.fromEntries(
      SECRET_NAMES.filter(name => name in secrets).map(name => [
        name,
        { name, type: 'secret_text' },
      ])
    ),
  };
}

function apiFetch({
  patch = () => ({}),
  secrets = { ...values, [WORKER_TOKEN_NAME]: token },
} = {}) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes('/oidc'))
        return { status: 200, json: async () => ({ value: 'a.b.c' }) };
      if (String(url).endsWith('/v1/bundle'))
        return { status: 200, json: async () => bundle(secrets) };
      if (String(url).includes('/secrets-bulk')) {
        const body = JSON.parse(init.body);
        const answer = patch(body);
        return {
          status: answer.status ?? 200,
          json: async () => answer.json ?? receipt(body.secrets),
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  };
}

test('audienceUrl carries the STS origin as the audience', () => {
  assert.equal(
    audienceUrl('https://example.test/oidc?x=1').toString(),
    'https://example.test/oidc?x=1&audience=https%3A%2F%2Fsts.kiloapps.io'
  );
});

test('fetchBundle reads the four values and the CI-only API token through OIDC', async () => {
  const fake = apiFetch();
  const credentials = await fetchBundle({
    oidcRequestUrl: 'https://example.test/oidc',
    oidcRequestToken: 'request-token',
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(credentials, { secrets: values, token });
  assert.equal(fake.calls.length, 2);
  assert.match(fake.calls[0].url, /audience=/);
  assert.equal(fake.calls[0].init.headers.authorization, 'Bearer request-token');
  assert.equal(fake.calls[1].url, `${STS}/v1/bundle`);
  assert.equal(fake.calls[1].init.body, '{}');
  assert.ok(fake.calls.every(call => call.init.redirect === 'error'));
});

test('patchSecrets writes all four values in one PATCH to the existing Worker', async () => {
  const fake = apiFetch({
    patch: body => ({
      json: {
        success: true,
        result: {
          ...receipt(body.secrets).result,
          PRESERVED_ENTRY: { name: 'PRESERVED_ENTRY', type: 'secret_text' },
        },
      },
    }),
  });
  const names = await patchSecrets(values, {
    accountId: ACCOUNT,
    token: 'token',
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(names, SECRET_NAMES);
  assert.equal(fake.calls.length, 1);
  const { url, init } = fake.calls[0];
  assert.equal(
    url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/pages-dev/secrets-bulk`
  );
  assert.equal(init.method, 'PATCH');
  assert.equal(init.headers.authorization, 'Bearer token');
  assert.deepEqual(JSON.parse(init.body), {
    secrets: Object.fromEntries(
      SECRET_NAMES.map(name => [name, { name, text: values[name], type: 'secret_text' }])
    ),
  });
});

test('patchSecrets fails on a missing Worker, a bad status or a wrong receipt', async () => {
  for (const [patch, expected] of [
    [() => ({ status: 404 }), /Worker pages-dev was not found/],
    [() => ({ status: 500 }), /returned HTTP 500/],
    [body => ({ json: { success: false, result: receipt(body.secrets).result } }), /does not bind/],
    [
      body => {
        const result = receipt(body.secrets).result;
        delete result[SECRET_NAMES[0]];
        return { json: { success: true, result } };
      },
      /does not bind/,
    ],
    [
      body => {
        const result = receipt(body.secrets).result;
        result[SECRET_NAMES[0]] = { name: 'OTHER', type: 'secret_text' };
        return { json: { success: true, result } };
      },
      /does not bind/,
    ],
    [
      body => {
        const result = receipt(body.secrets).result;
        result[SECRET_NAMES[0]] = { name: SECRET_NAMES[0], type: 'plain_text' };
        return { json: { success: true, result } };
      },
      /does not bind/,
    ],
  ]) {
    const fake = apiFetch({ patch });
    await assert.rejects(
      patchSecrets(values, { accountId: ACCOUNT, token: 'token', fetchImpl: fake.fetchImpl }),
      expected
    );
  }
});

test('main prints names only, pins pages-dev and leaves GITHUB_OUTPUT untouched', async () => {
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
        STS_URL: 'https://unexpected.test',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        CLOUDFLARE_API_TOKEN: 'must-not-use-ambient-token',
        PAGES_WORKER: 'other-worker',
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
  assert.ok(!stdout.includes(token));
  assert.equal(existsSync(outputPath), false);
  assert.match(fake.calls[2].url, /\/workers\/scripts\/pages-dev\/secrets-bulk$/);
  assert.equal(fake.calls[2].init.headers.authorization, `Bearer ${token}`);
  assert.ok(!fake.calls[2].init.body.includes(token));
  assert.equal(fake.calls[2].init.redirect, 'error');
});

test('a missing CI token or missing Worker secret prevents a provider request', async () => {
  const all = { ...values, [WORKER_TOKEN_NAME]: token };
  for (const missing of [WORKER_TOKEN_NAME, SECRET_NAMES[0]]) {
    const secrets = { ...all };
    delete secrets[missing];
    const fake = apiFetch({ secrets });
    await assert.rejects(
      main({
        env: {
          CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
          CLOUDFLARE_API_TOKEN: 'must-not-use-ambient-token',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
        },
        fetchImpl: fake.fetchImpl,
      }),
      { message: `STS bundle lacks: ${missing}` }
    );
    assert.deepEqual(
      fake.calls.map(call => new URL(call.url).hostname),
      ['example.test', 'sts.kiloapps.io']
    );
  }
});

test('a keyring-only sync works with no unrelated values and leaves their bindings untouched', async () => {
  const name = 'NOTEBOOK_CLOUD_APP_SESSION_KEYS';
  const fake = apiFetch({ secrets: { [name]: values[name], [WORKER_TOKEN_NAME]: token } });
  const written = await main({
    env: {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
      PAGES_SECRET_SET: 'session-keyring',
    },
    fetchImpl: fake.fetchImpl,
  });
  assert.deepEqual(written, [name]);
  assert.deepEqual(JSON.parse(fake.calls[2].init.body), {
    secrets: { [name]: { name, text: values[name], type: 'secret_text' } },
  });
});

test('an unknown secret set fails before any credential is requested', async () => {
  const fake = apiFetch();
  await assert.rejects(
    main({ env: { PAGES_SECRET_SET: '__proto__' }, fetchImpl: fake.fetchImpl }),
    /PAGES_SECRET_SET must be all or session-keyring/
  );
  assert.deepEqual(fake.calls, []);
});
