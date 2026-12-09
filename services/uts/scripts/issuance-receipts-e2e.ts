import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { TokenResponseSchema, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import pg from 'pg';
import { z } from 'zod';
import { isLoopbackHost } from './connection';

// Run from services/uts with a migrated local identity store, the local Hyperdrive URLs,
// UTS_E2E_ADMIN_URL, UTS_E2E_BASE_URL and a free UTS_E2E_INSPECTOR_PORT. Own the database and ports.
const base = new URL(z.url().parse(process.env.UTS_E2E_BASE_URL));
const inspector = z.coerce
  .number()
  .int()
  .min(1024)
  .max(65535)
  .parse(process.env.UTS_E2E_INSPECTOR_PORT);
const adminUrl = z.url().parse(process.env.UTS_E2E_ADMIN_URL);
const adminEndpoint = new URL(adminUrl);
assert.ok(isLoopbackHost(adminEndpoint) && adminEndpoint.search === '');
for (const suffix of ['', '_PAT', '_REPLICA', '_IMPORT']) {
  const url = new URL(
    z
      .url()
      .parse(process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE${suffix}`])
  );
  assert.ok(
    isLoopbackHost(url) &&
      url.search === '' &&
      url.host === adminEndpoint.host &&
      url.pathname === adminEndpoint.pathname
  );
}
assert.ok(isLoopbackHost(base) && base.protocol === 'http:' && base.port !== '');

const account = 'dev:uts-local';
const callback = 'http://127.0.0.1:4100/callback';
const profile = 'kilo-api:profile.read';
const pats = 'uts:pats.manage';
const fixtureScope = 'fixture:read';
const thirdParty = `https://client.example.com/${randomUUID()}`;
const thirdPartyCallback = 'https://client.example.com/callback';
const cookie = randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const verifier = randomBytes(32).toString('base64url');
const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
const jwk = await exportJWK(publicKey);
const jkt = await calculateJwkThumbprint(jwk, 'sha256');
const proof = () =>
  new SignJWT({ jti: randomUUID(), htm: 'POST', htu: `${UTS_ENDPOINTS.development.issuer}/token` })
    .setIssuedAt()
    .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk })
    .sign(privateKey);

function request(path: string, init?: RequestInit) {
  return fetch(new URL(path, base), {
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
    ...init,
  });
}

function form(path: string, fields: Record<string, string>, headers?: Record<string, string>) {
  return request(path, { method: 'POST', body: new URLSearchParams(fields), headers });
}

async function authorize(scope: string, consent?: string) {
  const client_id = consent === undefined ? 'kilo-cli' : thirdParty;
  const redirect_uri = consent === undefined ? callback : thirdPartyCallback;
  const query = new URLSearchParams({
    client_id,
    redirect_uri,
    scope,
    response_type: 'code',
    code_challenge: sha256(verifier).toString('base64url'),
    code_challenge_method: 'S256',
    state: 'receipt-e2e',
    ...(consent === undefined ? { dpop_jkt: jkt } : { dev_consent_id: consent }),
  });
  const response = await request(`/authorize?${query.toString()}`);
  assert.equal(response.status, 302);
  const location = new URL(z.string().parse(response.headers.get('Location')));
  assert.equal(location.searchParams.get('error'), null);
  return {
    grant_type: 'authorization_code',
    code: z.string().parse(location.searchParams.get('code')),
    client_id,
    redirect_uri,
    code_verifier: verifier,
  };
}

async function tokens(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Pragma'), 'no-cache');
  return TokenResponseSchema.parse(await response.json());
}

async function refuse(response: Response, status: number, error: string) {
  assert.equal(response.status, status);
  assert.equal(z.object({ error: z.string() }).parse(await response.json()).error, error);
}

const readOutbox = () => request('/__dev/credential-issuance');
let seen = 0;
const ids = new Set<string>();
const receipt = z.strictObject({
  specversion: z.literal('1.0'),
  id: z.uuid(),
  source: z.literal('kilo:credential-issuance:development'),
  type: z.literal('ai.kilo.user_credential.issued'),
  time: z.iso.datetime(),
  datacontenttype: z.literal('application/json'),
  data: z.strictObject({
    classUid: z.literal(6003),
    activityId: z.number(),
    outcome: z.literal('success'),
    actor: z.strictObject({ kind: z.literal('system'), id: z.literal('uts') }),
    attributes: z.record(z.string(), z.string()),
  }),
});

type ExpectedReceipt = [
  kind: 'access' | 'refresh',
  change: 'created' | 'validity_extended',
  scope?: string,
];
const created = (scope: string): ExpectedReceipt => ['access', 'created', scope];
const extended = (scope: string): ExpectedReceipt => ['access', 'validity_extended', scope];
const newRefresh: ExpectedReceipt = ['refresh', 'created'];

async function expectReceipts(
  label: string,
  flow: string,
  expected: ExpectedReceipt[],
  retry?: string
) {
  const response = await readOutbox();
  assert.equal(response.status, 200);
  const all = z.array(receipt).parse(await response.json());
  assert.deepEqual(
    all.slice(0, seen).map(event => event.id),
    [...ids],
    `${label}: prior receipts persisted`
  );
  const newEvents = all.slice(seen);
  const actual = newEvents.map(({ id, data }) => {
    assert.ok(!ids.has(id), `${label}: receipt UUID is unique`);
    ids.add(id);
    const { version, kind, change, scope } = data.attributes;
    z.uuid().parse(version);
    assert.deepEqual(
      data.attributes,
      {
        version,
        kind,
        change,
        producer: 'uts',
        route: flow === 'device_code' ? 'device_token' : 'oauth_token',
        family: 'uts',
        flow,
        ...(retry === undefined ? {} : { retry }),
        ...(scope === undefined ? {} : { scope }),
      },
      `${label}: only approved receipt dimensions`
    );
    assert.equal(data.activityId, change === 'validity_extended' ? 3 : 1, label);
    return [kind, change, ...(scope === undefined ? [] : [scope])];
  });
  assert.deepEqual(
    actual.map(row => JSON.stringify(row)).sort(),
    expected.map(row => JSON.stringify(row)).sort(),
    label
  );
  seen = all.length;
  console.log(`${label}: ${actual.length} receipts`);
}

const IdRowSchema = z.object({ id: z.uuid() });

async function seed(admin: pg.Client) {
  await admin.query('SET ROLE uts_owner');
  await admin.query(
    "INSERT INTO uts.accounts (id, primary_email) VALUES ($1, 'receipt@example.com') ON CONFLICT DO NOTHING",
    [account]
  );
  await admin.query(
    `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
    VALUES ($1, 'Receipt fixture', ARRAY[$2]::text[], '{}', now(), now() + interval '1 hour')`,
    [thirdParty, thirdPartyCallback]
  );
  const session = await admin.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
    VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '30 days') RETURNING id`,
    [account, sha256(cookie)]
  );
  const pass = await admin.query(
    `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by, expires_at)
    VALUES ($1, $2, 'b', 'third_party_approve', '{recent_sign_in}', now() + interval '10 minutes') RETURNING id`,
    [account, IdRowSchema.parse(session.rows[0]).id]
  );
  const consent = await admin.query(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
    VALUES ($1, $2, ARRAY[$3]::text[], $4) RETURNING id`,
    [account, thirdParty, fixtureScope, IdRowSchema.parse(pass.rows[0]).id]
  );
  return IdRowSchema.parse(consent.rows[0]).id;
}

const persist = await mkdtemp(join(tmpdir(), 'uts-issuance-receipts-'));
let worker: ChildProcess | undefined;
let exited: Promise<void> | undefined;
let coverageGaps = 0;

async function expectCoverageGap(previous: number) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (coverageGaps > previous) return;
    await delay(50);
  }
  throw new Error('the uncovered retry did not log a receipt coverage gap');
}

async function stopWorker() {
  if (worker?.pid !== undefined && worker.exitCode === null && worker.signalCode === null) {
    process.kill(-worker.pid, 'SIGTERM');
  }
  await exited;
}

async function startWorker(enabled: boolean) {
  const args = [
    'dev',
    '--local',
    '-c',
    'wrangler.dev.jsonc',
    '--ip',
    base.hostname,
    '--port',
    base.port,
    '--inspector-port',
    String(inspector),
    '--persist-to',
    persist,
    '--show-interactive-dev-session',
    'false',
    '--var',
    `UTS_LOCAL_SECRETS:${JSON.stringify({ DEVICE_USER_CODE_KEY: randomBytes(32).toString('base64url') })}`,
  ];
  if (enabled) args.push('--var', 'CREDENTIAL_ISSUANCE_RECEIPTS:true');
  worker = spawn('./node_modules/.bin/wrangler', args, {
    detached: true,
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const { input, output } of [
    { input: worker.stdout, output: process.stdout },
    { input: worker.stderr, output: process.stderr },
  ]) {
    if (input === null) throw new Error('missing fixture Worker log stream');
    createInterface({ input }).on('line', line => {
      if (line.includes('"reason":"unproven_refresh_history"')) coverageGaps += 1;
      output.write(`${line}\n`);
    });
  }
  const exit = Promise.withResolvers<void>();
  worker.once('exit', () => exit.resolve());
  worker.once('error', () => exit.resolve());
  exited = exit.promise;
  for (let count = 0; count < 100; count += 1) {
    if (worker.exitCode !== null) break;
    const response = await request('/.well-known/oauth-authorization-server').catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  throw new Error('local receipt fixture Worker did not start');
}

const admin = new pg.Client({ connectionString: adminUrl });
try {
  await admin.connect();
  const consent = await seed(admin);
  await startWorker(false);
  const offExchange = await authorize(profile);
  const offMint = await tokens(await form('/token', offExchange, { DPoP: await proof() }));
  assert.equal((await readOutbox()).status, 404);
  await stopWorker();
  await startWorker(true);
  await expectReceipts('default-off mint, then flag on', 'authorization_code', []);
  const offGapBaseline = coverageGaps;
  const offRetry = await tokens(await form('/token', offExchange, { DPoP: await proof() }));
  assert.ok(
    offMint.refresh_token !== undefined && offRetry.refresh_token === offMint.refresh_token
  );
  await expectReceipts(
    'off-to-on retry omits the unproven refresh',
    'authorization_code',
    [created(profile)],
    'code_retry'
  );
  await expectCoverageGap(offGapBaseline);

  const exchange = await authorize(`${profile} ${pats}`);
  await refuse(
    await form('/token', exchange, { DPoP: await proof(), 'Kilo-Dev-Signing': 'unavailable' }),
    503,
    'temporarily_unavailable'
  );
  const committed = await admin.query(
    'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
    [sha256(exchange.code)]
  );
  assert.equal(z.object({ status: z.string() }).parse(committed.rows[0]).status, 'consumed');
  await expectReceipts('committed code with signer 503', 'authorization_code', []);

  const recovered = await tokens(await form('/token', exchange, { DPoP: await proof() }));
  const refresh = z.string().parse(recovered.refresh_token);
  await expectReceipts(
    'first successful code_retry',
    'authorization_code',
    [created(profile), created(pats), newRefresh],
    'code_retry'
  );

  await stopWorker();
  await startWorker(true);
  const repeated = await tokens(
    await form('/token', { ...exchange, scope: profile }, { DPoP: await proof() })
  );
  assert.ok(repeated.refresh_token === refresh && repeated.access_token !== recovered.access_token);
  await expectReceipts(
    'repeated code_retry after restart',
    'authorization_code',
    [created(profile)],
    'code_retry'
  );

  const firstPartyRefresh = {
    grant_type: 'refresh_token',
    client_id: 'kilo-cli',
    refresh_token: refresh,
    scope: profile,
  };
  await refuse(
    await form('/token', firstPartyRefresh, {
      DPoP: await proof(),
      'Kilo-Dev-Signing': 'unavailable',
    }),
    503,
    'temporarily_unavailable'
  );
  await expectReceipts('committed first-party refresh with signer 503', 'refresh_token', []);
  const refreshed = await tokens(await form('/token', firstPartyRefresh, { DPoP: await proof() }));
  assert.equal(refreshed.refresh_token, undefined);
  await expectReceipts('non-rotating first-party refresh', 'refresh_token', [extended(profile)]);

  const race = await authorize(profile);
  await refuse(
    await form('/token', race, { DPoP: await proof(), 'Kilo-Dev-Signing': 'unavailable' }),
    503,
    'temporarily_unavailable'
  );
  const concurrent = await Promise.all(
    [proof(), proof()].map(async header =>
      tokens(await form('/token', race, { DPoP: await header }))
    )
  );
  assert.ok(concurrent[0].refresh_token === concurrent[1].refresh_token);
  assert.ok(concurrent[0].access_token !== concurrent[1].access_token);
  await expectReceipts(
    'two concurrent successful code_retry responses',
    'authorization_code',
    [created(profile), created(profile), newRefresh],
    'code_retry'
  );

  const third = await tokens(await form('/token', await authorize(fixtureScope, consent)));
  await expectReceipts(
    'third-party initial exchange',
    'authorization_code',
    [created(fixtureScope), newRefresh],
    'initial'
  );
  const rotated = await tokens(
    await form('/token', {
      grant_type: 'refresh_token',
      client_id: thirdParty,
      refresh_token: z.string().parse(third.refresh_token),
    })
  );
  assert.ok(rotated.refresh_token !== undefined && rotated.refresh_token !== third.refresh_token);
  await expectReceipts('rotating fixture-scope refresh', 'refresh_token', [
    extended(fixtureScope),
    newRefresh,
  ]);

  const pair = await form('/device_authorization', { client_id: 'kilo-cli', scope: profile });
  assert.equal(pair.status, 200);
  const { device_code, user_code } = z
    .object({ device_code: z.string(), user_code: z.string() })
    .parse(await pair.json());
  await expectReceipts('pairing', 'device_code', []);
  const device = {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: 'kilo-cli',
    device_code,
  };
  await refuse(await form('/token', device, { DPoP: await proof() }), 400, 'authorization_pending');
  await refuse(await form('/token', device, { DPoP: await proof() }), 400, 'slow_down');
  await expectReceipts('pending poll', 'device_code', []);
  const approval = await form(
    '/device',
    { user_code },
    {
      Cookie: `__Host-uts_session=${cookie}`,
      Origin: base.origin,
    }
  );
  assert.equal(approval.status, 200);
  const approvalHtml = await approval.text();
  const binding = /data-approval-session="([^"]+)"/.exec(approvalHtml)?.[1];
  const approvalBinding = /data-approval-binding="([^"]+)"/.exec(approvalHtml)?.[1];
  const deviceCodeId = /data-device-code-id="([^"]+)"/.exec(approvalHtml)?.[1];
  assert.ok(binding);
  assert.ok(approvalBinding);
  assert.ok(deviceCodeId);
  const approve = await request('/device/decision', {
    method: 'POST',
    headers: {
      Cookie: `__Host-uts_session=${cookie}`,
      Origin: base.origin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      user_code,
      source: 'typed',
      approval_session: binding,
      approval_binding: approvalBinding,
      device_code_id: deviceCodeId,
      approve: true,
    }),
  });
  assert.equal(approve.status, 200);
  assert.equal(z.object({ outcome: z.string() }).parse(await approve.json()).outcome, 'approved');
  await expectReceipts('approval', 'device_code', []);
  await refuse(
    await form('/token', device, { DPoP: await proof(), 'Kilo-Dev-Signing': 'unavailable' }),
    503,
    'temporarily_unavailable'
  );
  await expectReceipts('committed device redemption with signer 503', 'device_code', []);
  const redeemProof = await proof();
  const redeemed = await tokens(await form('/token', device, { DPoP: redeemProof }));
  assert.ok(redeemed.refresh_token !== undefined);
  await expectReceipts('device redemption', 'device_code', [created(profile), newRefresh]);
  await refuse(await form('/token', device, { DPoP: redeemProof }), 400, 'invalid_dpop_proof');
  await expectReceipts('same proof replay', 'device_code', []);
  const deviceRotated = await tokens(await form('/token', device, { DPoP: await proof() }));
  assert.ok(deviceRotated.refresh_token === redeemed.refresh_token);
  await expectReceipts('fresh device retry returns the same credential', 'device_code', [
    created(profile),
    newRefresh,
  ]);

  const expiredPair = await form('/device_authorization', {
    client_id: 'kilo-cli',
    scope: profile,
  });
  assert.equal(expiredPair.status, 200);
  const expired = z.object({ device_code: z.string() }).parse(await expiredPair.json());
  await admin.query(
    `UPDATE uts.device_codes SET created_at = now() - interval '11 minutes',
      expires_at = now() - interval '1 minute' WHERE device_code_hash = $1`,
    [sha256(expired.device_code)]
  );
  await refuse(
    await form('/token', { ...device, ...expired }, { DPoP: await proof() }),
    400,
    'expired_token'
  );
  await expectReceipts('expired poll', 'device_code', []);

  const outageExchange = await authorize(profile);
  let outageRefresh: string;
  await admin.query('REVOKE SELECT ON uts.audit_events FROM uts_app');
  try {
    const outageMint = await tokens(await form('/token', outageExchange, { DPoP: await proof() }));
    outageRefresh = z.string().parse(outageMint.refresh_token);
    await expectReceipts(
      'receipt classification outage does not refuse mint',
      'authorization_code',
      []
    );
  } finally {
    await admin.query('GRANT SELECT ON uts.audit_events TO uts_app');
  }
  const outageGapBaseline = coverageGaps;
  const recoveredOutage = await tokens(
    await form('/token', outageExchange, { DPoP: await proof() })
  );
  assert.ok(recoveredOutage.refresh_token === outageRefresh);
  await expectReceipts(
    'outage-to-healthy retry omits the unproven refresh',
    'authorization_code',
    [created(profile)],
    'code_retry'
  );
  await expectCoverageGap(outageGapBaseline);
} finally {
  await stopWorker();
  await admin.end();
  await rm(persist, { recursive: true, force: true });
}
