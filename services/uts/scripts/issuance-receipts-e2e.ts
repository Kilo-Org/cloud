import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CREDENTIAL_ISSUANCE_TYPE,
  credentialIssuanceSource,
  utsCredentialIssuanceReceiptSchema,
} from '@kilocode/sts-contracts';
import { TokenResponseSchema, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import pg from 'pg';
import { z } from 'zod';
import { DEV_ACCOUNT_ID, DEV_ISSUANCE_OUTBOX_PATH } from '../src/dev-paths';
import { developmentScopes } from '../src/scopes/development-fixtures';
import { isLoopbackHost } from './connection';
import { dpopKey } from './dpop';
import { localDatabaseUrl } from './e2e-store';
import { applyCleanupResult, cleanupFailure, portLeftListening } from './issuance-cleanup';
import { processGroupAlive, stopProcessGroup } from './process-group';
import { registerStopSignals } from './register-stop-signals';

// Run from services/uts with a migrated local identity store, the local Hyperdrive URLs,
// UTS_E2E_ADMIN_URL, UTS_E2E_BASE_URL and a free UTS_E2E_INSPECTOR_PORT. Own the database and ports.
const base = new URL(z.url().parse(process.env.UTS_E2E_BASE_URL));
const inspector = z.coerce
  .number()
  .int()
  .min(1024)
  .max(65535)
  .parse(process.env.UTS_E2E_INSPECTOR_PORT);
const adminEndpoint = localDatabaseUrl('UTS_E2E_ADMIN_URL');
const adminUrl = adminEndpoint.toString();
for (const suffix of ['', '_PAT', '_REPLICA', '_IMPORT']) {
  const url = localDatabaseUrl(
    `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE${suffix}`
  );
  assert.ok(url.host === adminEndpoint.host && url.pathname === adminEndpoint.pathname);
}
assert.ok(isLoopbackHost(base) && base.protocol === 'http:' && base.port !== '');

const account = DEV_ACCOUNT_ID;
const callback = 'http://127.0.0.1:4100/callback';
const profile = 'kilo-api:profile.read';
const pats = 'uts:pats.manage';
const fixtureScope = 'fixture:read';
const thirdParty = `https://client.example.com/${randomUUID()}`;
const thirdPartyCallback = 'https://client.example.com/callback';
const cookie = randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const verifier = randomBytes(32).toString('base64url');
const { jkt, proof } = await dpopKey({ issuer: UTS_ENDPOINTS.development.issuer });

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

const readOutbox = () => request(DEV_ISSUANCE_OUTBOX_PATH);
let seen = 0;
const ids = new Set<string>();
const receipt = utsCredentialIssuanceReceiptSchema({
  isKnownScope: scope => developmentScopes(scope) !== null,
  environment: 'development',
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
  const actual = newEvents.map(({ id, source, type, data }) => {
    assert.ok(!ids.has(id), `${label}: receipt UUID is unique`);
    ids.add(id);
    assert.equal(source, credentialIssuanceSource('development'), `${label}: source`);
    assert.equal(type, CREDENTIAL_ISSUANCE_TYPE, `${label}: type`);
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
let stopping = false;
let cancelled = false;
let cleanupPromise: Promise<void> | undefined;
let worker: ChildProcess | undefined;
let exited: Promise<void> | undefined;
let stopPromise: Promise<void> | undefined;

function stopWorker(): Promise<void> {
  if (stopPromise !== undefined) return stopPromise;
  const current = worker;
  if (current?.pid === undefined) return Promise.resolve();
  const exit = exited ?? Promise.resolve();
  const activeStop = stopProcessGroup(current.pid, exit, {
    termTimeoutMs: 5_000,
    killTimeoutMs: 2_000,
  }).finally(() => {
    if (worker === current) worker = undefined;
    if (exited === exit) exited = undefined;
    if (stopPromise === activeStop) stopPromise = undefined;
  });
  stopPromise = activeStop;
  return activeStop;
}

async function startWorker(enabled: boolean) {
  if (stopping) throw new Error('fixture Worker start refused while stopping');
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
      output.write(`${line}\n`);
    });
  }
  const exit = Promise.withResolvers<void>();
  worker.once('exit', () => exit.resolve());
  worker.once('error', () => exit.resolve());
  exited = exit.promise;
  for (let count = 0; count < 100; count += 1) {
    if (stopping) throw new Error('fixture Worker start interrupted while stopping');
    if (worker === undefined || worker.exitCode !== null) break;
    const response = await request('/.well-known/oauth-authorization-server').catch(() => null);
    if (response?.ok) {
      if (stopping) throw new Error('fixture Worker start interrupted while stopping');
      return;
    }
    await delay(100);
  }
  throw new Error('local receipt fixture Worker did not start');
}

const admin = new pg.Client({ connectionString: adminUrl });
admin.on('error', error => {
  if (!cancelled) console.error(`uts-issuance-e2e admin client error: ${error.message}`);
});

function beginCleanup(): Promise<void> {
  stopping = true;
  if (cleanupPromise === undefined) {
    cleanupPromise = (async () => {
      const errors: string[] = [];
      const workerPid = worker?.pid;
      try {
        await stopWorker();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      try {
        await admin.end();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      try {
        await rm(persist, { recursive: true, force: true });
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
      const leftovers: string[] = [];
      if (workerPid !== undefined && processGroupAlive(workerPid)) {
        leftovers.push(`worker process group ${workerPid} is still running`);
      }
      for (const port of [Number(base.port), inspector]) {
        if (await portLeftListening(port)) leftovers.push(`port ${port} is still listening`);
      }
      if (existsSync(persist)) leftovers.push(`persist directory ${persist} still exists`);
      const failure = cleanupFailure(leftovers, errors);
      if (failure !== undefined) throw failure;
    })();
  }
  return cleanupPromise;
}

registerStopSignals(() => {
  cancelled = true;
  return beginCleanup();
});
let runError: unknown;
try {
  await admin.connect();
  const consent = await seed(admin);
  await startWorker(false);
  const offExchange = await authorize(profile);
  const offMint = await tokens(await form('/token', offExchange, { DPoP: await proof() }));
  assert.equal((await readOutbox()).status, 404);
  console.log('uts-issuance-e2e: restart 1: stopping worker');
  await stopWorker();
  console.log('uts-issuance-e2e: restart 1: starting worker');
  await startWorker(true);
  await expectReceipts('default-off mint, then flag on', 'authorization_code', []);
  assert.ok(offMint.refresh_token !== undefined);
  // Strict single-use: replaying an already-consumed code revokes its grant and emits no receipt.
  await refuse(await form('/token', offExchange, { DPoP: await proof() }), 400, 'invalid_grant');
  await expectReceipts('strict single-use replay emits no receipt', 'authorization_code', []);

  // Post-commit signer 5xx on a spent single-use code answers 400 invalid_grant.
  const failedExchange = await authorize(`${profile} ${pats}`);
  await refuse(
    await form('/token', failedExchange, {
      DPoP: await proof(),
      'Kilo-Dev-Signing': 'unavailable',
    }),
    400,
    'invalid_grant'
  );
  const committed = await admin.query(
    'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
    [sha256(failedExchange.code)]
  );
  assert.equal(z.object({ status: z.string() }).parse(committed.rows[0]).status, 'consumed');
  await expectReceipts('committed code with signer 503', 'authorization_code', []);

  // A fresh authorization code succeeds and produces initial receipts for every scope + refresh.
  const exchange = await authorize(`${profile} ${pats}`);
  const initial = await tokens(await form('/token', exchange, { DPoP: await proof() }));
  assert.ok(z.string().parse(initial.refresh_token).length > 0);
  await expectReceipts(
    'first-party initial exchange',
    'authorization_code',
    [created(profile), created(pats), newRefresh],
    'initial'
  );

  console.log('uts-issuance-e2e: restart 2: stopping worker');
  await stopWorker();
  console.log('uts-issuance-e2e: restart 2: starting worker');
  await startWorker(true);
  await refuse(
    await form('/token', { ...exchange, scope: profile }, { DPoP: await proof() }),
    400,
    'invalid_grant'
  );
  await expectReceipts('replayed code after restart emits no receipt', 'authorization_code', []);

  // Issue a clean grant for the non-rotating refresh checks (the replayed code above revoked `refresh`).
  const refreshGrant = await tokens(
    await form('/token', await authorize(`${profile} ${pats}`), { DPoP: await proof() })
  );
  const liveRefresh = z.string().parse(refreshGrant.refresh_token);
  await expectReceipts(
    'clean grant for refresh checks',
    'authorization_code',
    [created(profile), created(pats), newRefresh],
    'initial'
  );
  const firstPartyRefresh = {
    grant_type: 'refresh_token',
    client_id: 'kilo-cli',
    refresh_token: liveRefresh,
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

  // Two concurrent exchanges of one code: one wins with 200, the second fails 400 invalid_grant.
  const race = await authorize(profile);
  const concurrentResponses = await Promise.all(
    [proof(), proof()].map(async header => form('/token', race, { DPoP: await header }))
  );
  const statuses = concurrentResponses.map(res => res.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400]);
  await expectReceipts(
    'concurrent single-use exchange emits receipts for the winning call only',
    'authorization_code',
    [created(profile), newRefresh],
    'initial'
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
  // First-party device codes are strictly single-use: redeem once, then verify replay is refused.
  const redeemProof = await proof();
  const redeemed = await tokens(await form('/token', device, { DPoP: redeemProof }));
  assert.ok(redeemed.refresh_token !== undefined);
  await expectReceipts('device redemption', 'device_code', [created(profile), newRefresh]);
  await refuse(await form('/token', device, { DPoP: await proof() }), 400, 'invalid_grant');
  await expectReceipts('replayed device code emits no receipt', 'device_code', []);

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
  assert.ok(outageRefresh.length > 0);
  await refuse(await form('/token', outageExchange, { DPoP: await proof() }), 400, 'invalid_grant');
  await expectReceipts('outage replay emits no receipt', 'authorization_code', []);
} catch (error) {
  if (!cancelled) runError = error;
}
let cleanupError: unknown;
try {
  await beginCleanup();
} catch (error) {
  cleanupError = error;
}
applyCleanupResult({ cancelled, runError, cleanupError });
if (cancelled) await new Promise(() => {});
