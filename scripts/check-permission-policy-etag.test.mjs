import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const STAGING_ORIGIN = 'https://staging-app.kilo.ai';
const PREVIEW_HOST = 'kilocode-app-fixture-kilocode.vercel.app';
const PREVIEW_ORIGIN = `https://${PREVIEW_HOST}`;
const PERMISSION_PATH =
  '/api/organizations/00000000-0000-0000-0000-000000000001/policy/permission?os=linux';
const MEMBER_TOKEN = 'fixture-member-token';
const BYPASS_SECRET = 'fixture-probe-bypass';
const API_TOKEN = 'fixture-vercel-api-token';
const ETAG = `"${'a'.repeat(43)}"`;
const POLICY = '{"policy":"fixture-policy-content"}';

const DEPLOYMENT = {
  url: PREVIEW_HOST,
  ownerId: 'team_ItxRShuUkJaEd9GmXMEEgunb',
  projectId: 'prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR',
  target: null,
  readyState: 'READY',
};
const API_REQUEST = {
  url: `https://api.vercel.com/v13/deployments/${PREVIEW_HOST}?teamId=${DEPLOYMENT.ownerId}`,
  headers: { authorization: `Bearer ${API_TOKEN}` },
  redirect: 'error',
};

const POLICY_OK = {
  status: 200,
  body: POLICY,
  headers: { etag: ETAG, 'content-type': 'application/vnd.kilo.permission-policy+json' },
};
const POLICY_304 = { status: 304, headers: { etag: ETAG } };
const PRELOAD = String.raw`
import { writeSync } from 'node:fs';
const responses = JSON.parse(process.env.PROBE_TEST_RESPONSES);
globalThis.fetch = async (url, { headers, redirect }) => {
  const request = { url: String(url), headers: Object.fromEntries(new Headers(headers)), redirect };
  writeSync(3, JSON.stringify(request) + '\n');
  const response = responses.shift();
  if (!response) throw new Error('Unexpected request');
  if (response.redirectTo) {
    if (redirect === 'error') throw new Error(response.redirectTo);
    return fetch(response.redirectTo, { headers, redirect });
  }
  return new Response(response.body ?? null, response);
};
`;

function runProbe(origin, responses = [], { bypassSecret = '', apiToken = '' } = {}) {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(PRELOAD)}`,
      fileURLToPath(new URL('./check-permission-policy-etag.mjs', import.meta.url)),
    ],
    {
      env: {
        KILO_POLICY_PROBE_URL: `${origin}${PERMISSION_PATH}`,
        KILO_POLICY_PROBE_TOKEN: MEMBER_TOKEN,
        KILO_POLICY_PROBE_BYPASS_SECRET: bypassSecret,
        KILO_POLICY_PROBE_VERCEL_API_TOKEN: apiToken,
        VERCEL_AUTOMATION_BYPASS_SECRET: 'fixture-ambient-bypass',
        PROBE_TEST_RESPONSES: JSON.stringify(responses),
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      timeout: 5_000,
    }
  );
  assert.ifError(result.error);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: result.output[3]
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line)),
  };
}

function policyRequests(origin, bypassSecret) {
  return ['identity', 'br', 'br'].map((encoding, index) => ({
    url: `${origin}${PERMISSION_PATH}`,
    headers: {
      'accept-encoding': encoding,
      authorization: `Bearer ${MEMBER_TOKEN}`,
      ...(index === 2 ? { 'if-none-match': ETAG } : {}),
      ...(bypassSecret ? { 'x-vercel-protection-bypass': bypassSecret } : {}),
    },
    redirect: 'error',
  }));
}

test('refuses unsafe origins before performing even a lookup', () => {
  for (const origin of [
    'http://staging-app.kilo.ai',
    'https://staging-app.kilo.ai:8443',
    'https://staging-app.kilo.ai.evil.example',
    'https://operator@staging-app.kilo.ai',
    'https://app.kilo.ai',
    'https://api.kilo.ai',
    'https://staging-ai-gateway.kilo.ai',
    'https://localhost',
    'https://external.vercel.app.evil.example',
    `${PREVIEW_ORIGIN}:8443`,
  ]) {
    const result = runProbe(origin, [], { bypassSecret: BYPASS_SECRET, apiToken: API_TOKEN });
    assert.equal(result.status, 1, origin);
    assert.deepEqual(result.calls, [], origin);
  }
});

test('requires a dedicated Vercel API token before checking a Preview candidate', () => {
  for (const apiToken of ['', MEMBER_TOKEN, BYPASS_SECRET]) {
    const result = runProbe(PREVIEW_ORIGIN, [], { bypassSecret: BYPASS_SECRET, apiToken });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  }
});

test('a refused or unverified Preview never receives either probe credential', () => {
  const lookups = [
    ...[
      { ownerId: 'team_other' },
      { projectId: 'prj_other' },
      { url: 'different-deployment.vercel.app' },
      { target: 'production' },
      { target: undefined },
      { customEnvironment: { id: 'env_other' } },
      { readyState: 'BUILDING' },
      { readySubstate: 'PROMOTED' },
      { deletedAt: 1 },
    ].map(fields => ({ status: 200, body: JSON.stringify({ ...DEPLOYMENT, ...fields }) })),
    { status: 404, body: POLICY },
    { status: 200, body: 'not JSON' },
    { redirectTo: 'https://external.example/vercel-redirect' },
  ];
  for (const response of lookups) {
    const result = runProbe(PREVIEW_ORIGIN, [response], {
      bypassSecret: BYPASS_SECRET,
      apiToken: API_TOKEN,
    });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, [API_REQUEST]);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^The Vercel API did not verify[^\n]+\n$/);
  }
});

test('uses staging directly and ignores an ambient bypass secret', () => {
  const result = runProbe(STAGING_ORIGIN, [POLICY_OK, POLICY_OK, POLICY_304], {
    apiToken: API_TOKEN,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, policyRequests(STAGING_ORIGIN));
  assert.match(result.stdout, /^Brotli negotiation:[^\n]+304 with the same ETag and no body\.\n$/);
  assert.doesNotMatch(result.stdout, /fixture-policy-content/);
});

test('verifies the exact Kilo Preview, then uses only the explicit probe bypass there', () => {
  const result = runProbe(
    PREVIEW_ORIGIN,
    [{ status: 200, body: JSON.stringify(DEPLOYMENT) }, POLICY_OK, POLICY_OK, POLICY_304],
    { bypassSecret: BYPASS_SECRET, apiToken: API_TOKEN }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [API_REQUEST, ...policyRequests(PREVIEW_ORIGIN, BYPASS_SECRET)]);
  assert.equal(result.stderr, '');
});

test('does not follow a policy redirect or print its location', () => {
  const result = runProbe(STAGING_ORIGIN, [{ redirectTo: 'https://external.example/redirect' }], {
    bypassSecret: BYPASS_SECRET,
  });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, policyRequests(STAGING_ORIGIN, BYPASS_SECRET).slice(0, 1));
  assert.doesNotMatch(result.stderr, /external\.example/);
});

test('rejects a 304 without the exact ETag', () => {
  const result = runProbe(STAGING_ORIGIN, [
    POLICY_OK,
    POLICY_OK,
    { status: 304, headers: { etag: `W/${ETAG}` } },
  ]);
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, policyRequests(STAGING_ORIGIN));
  assert.equal(result.stderr, 'Expected bodyless 304 with the same ETag (status 304).\n');
});
