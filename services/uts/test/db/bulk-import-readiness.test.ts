import { randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import { type AccountImportRequest, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import {
  BULK_HEARTBEAT_PATH,
  BULK_READINESS_PATH,
  bulkReadinessDeps,
} from '../../src/subjects/bulk-readiness';
import { subjectDeps } from '../../src/subjects/deps';
import { handleInternalRequest } from '../../src/subjects/routes';
import { TestDatabase } from './harness';

let database: TestDatabase;
beforeAll(async () => {
  database = await TestDatabase.create();
});
afterAll(async () => {
  resetStsCallerVerifier();
  await database.drop();
});

it('only admits bulk with live scoped authority and rejects unqualified snapshots before any write', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const owner = await database.connectAsOwner();
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const env = {
    IDENTITY_STORE: { connectionString: database.url('uts_app_a') },
    UTS_AUTHORITY_SYNC_MODE: 'on',
    UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
    UTS_AUTHORITY_HOLD_MODE: 'on',
    UTS_WEB_AUTHORITY_CALLERS: 'on',
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
  } as Env;
  const bulk = bulkReadinessDeps(env, config, context);
  expect(bulk).not.toBeNull();
  for (const flag of [
    'UTS_AUTHORITY_SYNC_MODE',
    'UTS_CREDENTIAL_REMOVAL_SYNC_MODE',
    'UTS_AUTHORITY_HOLD_MODE',
    'UTS_WEB_AUTHORITY_CALLERS',
    'UTS_ACCOUNT_IMPORT_BULK_RECEIVER',
  ] as const) {
    expect(bulkReadinessDeps({ ...env, [flag]: 'off' }, config, context)).toBeNull();
  }
  expect(bulkReadinessDeps(env, { ...config, guidedMigration: undefined }, context)).toBeNull();

  const key = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const kid = 'bulk-gate-fixture';
  const publicJwk = { ...(await exportJWK(key.publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  const callers = (allowAuthority: boolean) =>
    deployedStsCallers(
      config,
      context,
      () => async () => ({ body: { keys: [publicJwk] }, age: null, oldestAge: null }),
      allowAuthority
    ).serviceTokens;
  const admit = callers(true);
  const refuse = callers(false);
  const subjects = subjectDeps(env, context, config);
  async function post(
    path: string,
    body: object,
    scope: string,
    { workload = 'web', serviceTokens = admit, configured = bulk } = {}
  ) {
    const jwt = await new SignJWT({ client_id: workload, req: workload, scope, env: 'production' })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(STS_ISSUERS.production)
      .setAudience('uts')
      .setSubject(serviceSubject(workload))
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key.privateKey);
    const request = new Request(`https://uts.fixture.invalid${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const response = await handleInternalRequest(request, path, {
      authoritySyncEnabled: true,
      credentialRemovalEnabled: true,
      authorityHoldEnabled: true,
      bulkRequested: true,
      bulk: configured,
      serviceTokens,
      canary: { environment: 'production', appUserId: null },
      subjects,
    });
    if (response === null) throw new Error('The fixture route did not respond');
    return { status: response.status, body: await response.json() };
  }
  const importPath = '/internal/accounts/import';
  const importScope = 'uts:accounts.import';
  const syncScope = 'uts:authority.sync';
  const notReady = { status: 503, body: { error: 'bulk_import_not_ready' } };
  const fixture = (
    primary: string,
    provider: 'github' | 'apple' = 'github'
  ): AccountImportRequest => ({
    app_user_id: randomUUID(),
    primary_email: primary,
    status: 'active',
    verified_identities: [
      {
        provider,
        provider_subject: randomUUID(),
        verified_email: primary,
        workos_connection_id: null,
        linked_at: '2026-01-01T00:00:00Z',
      },
    ],
    passkeys: [],
    sso_authority: null,
    source_version: 0,
  });
  const ordinary = fixture('ordinary@example.test');
  const assertNoWrites = async () => {
    for (const table of ['accounts', 'sign_in_methods', 'audit_events'] as const) {
      const { rows } = await owner.query(`SELECT count(*)::int AS n FROM uts.${table}`);
      expect(rows).toEqual([{ n: 0 }]);
    }
  };

  expect(await post(importPath, ordinary, importScope)).toEqual(notReady);
  expect(await post(BULK_HEARTBEAT_PATH, {}, syncScope, { configured: null })).toEqual(notReady);
  expect((await post(BULK_HEARTBEAT_PATH, {}, syncScope, { serviceTokens: refuse })).status).toBe(
    403
  );
  expect((await post(BULK_HEARTBEAT_PATH, {}, syncScope, { workload: 'o11y' })).status).toBe(403);
  expect((await post(BULK_HEARTBEAT_PATH, {}, importScope)).status).toBe(403);
  expect((await post(BULK_HEARTBEAT_PATH, { ready: true }, syncScope)).status).toBe(400);
  expect(await post(BULK_READINESS_PATH, {}, syncScope)).toEqual(notReady);
  await assertNoWrites();

  expect(await post(BULK_HEARTBEAT_PATH, {}, syncScope)).toEqual({
    status: 200,
    body: { outcome: 'ready' },
  });
  expect(await post(BULK_READINESS_PATH, {}, syncScope)).toEqual({
    status: 200,
    body: { outcome: 'ready' },
  });
  const unsupported = fixture('unsupported@example.test', 'apple');
  expect(await post(importPath, unsupported, importScope)).toEqual({
    status: 409,
    body: { outcome: 'refused', error: 'unsupported_provider' },
  });
  const unverified = { ...ordinary, verified_identities: [] };
  expect(await post(importPath, unverified, importScope)).toEqual({
    status: 409,
    body: { outcome: 'refused', error: 'unverified_primary_email' },
  });
  const org = randomUUID();
  await owner.query(
    "INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)",
    [org]
  );
  await owner.query(
    "INSERT INTO uts.sso_domains (org_id, domain, status, verified_at) VALUES ($1, 'company.test', 'verified', now())",
    [org]
  );
  expect(await post(importPath, fixture('member@company.test'), importScope)).toEqual({
    status: 409,
    body: { outcome: 'refused', error: 'sso_authority_mismatch' },
  });
  await assertNoWrites();

  expect(await post(importPath, ordinary, importScope)).toMatchObject({
    status: 200,
    body: { account_id: ordinary.app_user_id, outcome: 'imported' },
  });
  expect(await post(importPath, ordinary, importScope)).toMatchObject({
    status: 200,
    body: { account_id: ordinary.app_user_id, outcome: 'already_imported' },
  });
  await owner.query(
    "UPDATE uts.web_authority_readiness SET fresh_until = now() - interval '1 minute'"
  );
  expect(await post(BULK_READINESS_PATH, {}, syncScope)).toEqual(notReady);
  expect(await post(importPath, fixture('expired@example.test'), importScope)).toEqual(notReady);
  expect((await owner.query('SELECT id FROM uts.accounts')).rows).toEqual([
    { id: ordinary.app_user_id },
  ]);
});
