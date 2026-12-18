import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PREVIEW_HOST = 'kilocode-app-fixture-kilocode.vercel.app';
const PREVIEW_ORIGIN = `https://${PREVIEW_HOST}`;
const PRODUCTION_ORIGIN = 'https://app.kilo.ai';
const ORGANIZATION_ID = '00000000-0000-0000-0000-000000000001';
const PERMISSION_PATH = `/api/organizations/${ORGANIZATION_ID}/policy/permission?os=linux`;
const MEMBER_TOKEN = 'fixture-member-token';
const BYPASS_SECRET = 'fixture-probe-bypass';
const API_TOKEN = 'fixture-vercel-api-token';
const ETAG = `"${'a'.repeat(43)}"`;
const NEUTRAL_ETAG = `"${'b'.repeat(43)}"`;
const POLICY = JSON.stringify({
  schema_version: 2,
  organization_id: ORGANIZATION_ID,
  managed: true,
  revision: 1,
  max_age_seconds: 300,
  policy: {
    agent_permissions: {
      layers: [{ schema_version: 2, tools: { browser_open: 'deny' } }],
    },
  },
});
const NEUTRAL_POLICY = JSON.stringify({
  schema_version: 1,
  organization_id: ORGANIZATION_ID,
  managed: false,
  revision: 0,
  max_age_seconds: 300,
  policy: {},
});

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
  headers: {
    etag: ETAG,
    'cache-control': 'private, no-store, no-transform',
    'content-type': 'application/vnd.kilo.permission-policy+json',
  },
};
const POLICY_304 = {
  status: 304,
  headers: { etag: ETAG, 'cache-control': 'private, no-store, no-transform' },
};
const NEUTRAL_OK = {
  ...POLICY_OK,
  body: NEUTRAL_POLICY,
  headers: { ...POLICY_OK.headers, etag: NEUTRAL_ETAG },
};
const NEUTRAL_304 = {
  ...POLICY_304,
  headers: { ...POLICY_304.headers, etag: NEUTRAL_ETAG },
};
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

function runProbe(
  origin,
  responses = [],
  {
    bypassSecret = '',
    apiToken = '',
    mode = 'preview',
    expectedOrganizationId = '',
    expectedSchemaVersion = '',
    expectedManaged = '',
    previousTag = '',
    memberToken = MEMBER_TOKEN,
  } = {}
) {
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
        KILO_POLICY_PROBE_TOKEN: memberToken,
        KILO_POLICY_PROBE_BYPASS_SECRET: bypassSecret,
        KILO_POLICY_PROBE_VERCEL_API_TOKEN: apiToken,
        KILO_POLICY_PROBE_MODE: mode,
        KILO_POLICY_PROBE_EXPECTED_ORGANIZATION_ID: expectedOrganizationId,
        KILO_POLICY_PROBE_EXPECTED_SCHEMA_VERSION: expectedSchemaVersion,
        KILO_POLICY_PROBE_EXPECTED_MANAGED: expectedManaged,
        KILO_POLICY_PROBE_PREVIOUS_ETAG: previousTag,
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

function policyRequests(origin, bypassSecret, previousTag = '', currentTag = ETAG) {
  const requests = [
    { encoding: 'identity', tag: '' },
    { encoding: 'br', tag: '' },
    ...(previousTag ? [{ encoding: 'br', tag: previousTag }] : []),
    { encoding: 'br', tag: currentTag },
  ];
  return requests.map(({ encoding, tag }) => ({
    url: `${origin}${PERMISSION_PATH}`,
    headers: {
      'accept-encoding': encoding,
      authorization: `Bearer ${MEMBER_TOKEN}`,
      ...(tag ? { 'if-none-match': tag } : {}),
      ...(bypassSecret ? { 'x-vercel-protection-bypass': bypassSecret } : {}),
    },
    redirect: 'error',
  }));
}

function productionOptions(schemaVersion, managed, previousTag = '') {
  return {
    mode: 'production',
    expectedOrganizationId: ORGANIZATION_ID,
    expectedSchemaVersion: String(schemaVersion),
    expectedManaged: String(managed),
    previousTag,
  };
}

test('refuses unsafe origins before performing even a lookup', () => {
  for (const origin of [
    `http://${PREVIEW_HOST}`,
    `https://operator@${PREVIEW_HOST}`,
    'https://app.kilo.ai',
    'https://api.kilo.ai',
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

test('verifies neutral production before enrollment', () => {
  const result = runProbe(
    PRODUCTION_ORIGIN,
    [NEUTRAL_OK, NEUTRAL_OK, NEUTRAL_304],
    productionOptions(1, false)
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, policyRequests(PRODUCTION_ORIGIN, '', '', NEUTRAL_ETAG));
  assert.match(result.stdout, /Policy envelope: schema v1, unmanaged\./);
  assert.match(result.stdout, new RegExp(`Strong ETag: ${NEUTRAL_ETAG}`));
});

test('verifies the operator-recorded neutral tag does not validate managed v2', () => {
  const result = runProbe(
    PRODUCTION_ORIGIN,
    [POLICY_OK, POLICY_OK, POLICY_OK, POLICY_304],
    productionOptions(2, true, NEUTRAL_ETAG)
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, policyRequests(PRODUCTION_ORIGIN, '', NEUTRAL_ETAG));
  assert.match(result.stdout, /Policy envelope: schema v2, managed\./);
  assert.match(result.stdout, /Pre-enrollment ETag transition: verified\./);
});

test('refuses incomplete or credential-bearing production probes before any request', () => {
  const valid = productionOptions(1, false);
  for (const [origin, options] of [
    [PREVIEW_ORIGIN, valid],
    [PRODUCTION_ORIGIN, { ...valid, bypassSecret: BYPASS_SECRET }],
    [PRODUCTION_ORIGIN, { ...valid, apiToken: API_TOKEN }],
    [PRODUCTION_ORIGIN, { ...valid, expectedOrganizationId: '' }],
    [PRODUCTION_ORIGIN, { ...valid, expectedOrganizationId: crypto.randomUUID() }],
    [PRODUCTION_ORIGIN, { ...valid, expectedSchemaVersion: '' }],
    [PRODUCTION_ORIGIN, { ...valid, expectedManaged: '' }],
    [PRODUCTION_ORIGIN, productionOptions(2, true)],
    [PRODUCTION_ORIGIN, productionOptions(1, false, NEUTRAL_ETAG)],
  ]) {
    const result = runProbe(origin, [], options);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  }
});

test('rejects a managed production response that the canonical reader rejects', () => {
  const invalid = {
    ...POLICY_OK,
    body: POLICY.replace(
      '"layers":[{"schema_version":2,"tools":{"browser_open":"deny"}}]',
      '"layers":[]'
    ),
  };
  const result = runProbe(
    PRODUCTION_ORIGIN,
    [invalid, invalid],
    productionOptions(2, true, NEUTRAL_ETAG)
  );
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, policyRequests(PRODUCTION_ORIGIN, '').slice(0, 2));
  assert.match(result.stderr, /^Expected the same strong ETag/);
});

test('rejects a UTF-8 BOM instead of normalizing different response bytes', () => {
  const bom = { ...POLICY_OK, body: `\uFEFF${POLICY}` };
  const result = runProbe(PRODUCTION_ORIGIN, [bom, bom], productionOptions(2, true, NEUTRAL_ETAG));
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, policyRequests(PRODUCTION_ORIGIN, '').slice(0, 2));
  assert.match(result.stderr, /^Expected the same strong ETag/);
});

test('does not follow a policy redirect or print its location', () => {
  const result = runProbe(
    PREVIEW_ORIGIN,
    [
      { status: 200, body: JSON.stringify(DEPLOYMENT) },
      { redirectTo: 'https://external.example/redirect' },
    ],
    { bypassSecret: BYPASS_SECRET, apiToken: API_TOKEN }
  );
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, [
    API_REQUEST,
    ...policyRequests(PREVIEW_ORIGIN, BYPASS_SECRET).slice(0, 1),
  ]);
  assert.doesNotMatch(result.stderr, /external\.example/);
});

test('rejects a 304 without the exact ETag', () => {
  const result = runProbe(
    PREVIEW_ORIGIN,
    [
      { status: 200, body: JSON.stringify(DEPLOYMENT) },
      POLICY_OK,
      POLICY_OK,
      { status: 304, headers: { etag: `W/${ETAG}` } },
    ],
    { bypassSecret: BYPASS_SECRET, apiToken: API_TOKEN }
  );
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls, [API_REQUEST, ...policyRequests(PREVIEW_ORIGIN, BYPASS_SECRET)]);
  assert.equal(result.stderr, 'Expected bodyless 304 with the same ETag (status 304).\n');
});
