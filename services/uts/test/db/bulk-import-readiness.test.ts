import { createHash, randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import { type AccountImportRequest, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import {
  BULK_HEARTBEAT_PATH,
  BULK_READINESS_PATH,
  bulkReadinessDeps,
} from '../../src/subjects/bulk-readiness';
import { subjectDeps } from '../../src/subjects/deps';
import { importContinuityFor } from '../../src/subjects/import-continuity';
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

let heartbeatGeneration = 0;
function heartbeat() {
  return { accept_by: Date.now() + 15_000, generation: ++heartbeatGeneration };
}

function unbound<T>(name: string): T {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`${name} is not bound in a database test`);
      },
    }
  ) as T;
}

/** A complete Worker env for a database test: every durable object is unbound. */
function testEnv(overrides: Partial<Env>): Env {
  return {
    UTS_ENVIRONMENT: 'production',
    DO_JURISDICTION: 'eu',
    WEBAUTHN_RP_ID: 'app.kilo.ai',
    WEBAUTHN_ORIGINS: 'https://app.kilo.ai',
    UTS_SIGNER_DO: unbound('UTS_SIGNER_DO'),
    UTS_KEY_SET_DO: unbound('UTS_KEY_SET_DO'),
    UTS_AUDIT_RELAY_DO: unbound('UTS_AUDIT_RELAY_DO'),
    AUDIT_QUEUE: unbound('AUDIT_QUEUE'),
    UTS_FEED_DO: unbound('UTS_FEED_DO'),
    UTS_MANAGER_AUTH_DO: unbound('UTS_MANAGER_AUTH_DO'),
    UTS_LOGIN_ROTATION_DO: unbound('UTS_LOGIN_ROTATION_DO'),
    ...overrides,
  };
}

/** The one field these tests read, with the rest of the binding shaped, never dialled. */
function identityStore(connectionString: string): NonNullable<Env['IDENTITY_STORE']> {
  return {
    connectionString,
    host: 'hyperdrive.invalid',
    port: 5432,
    user: 'uts_app_a',
    password: 'fixture',
    database: 'uts',
    connect: unbound('IDENTITY_STORE.connect'),
  };
}

it('refuses an expired heartbeat after the readiness reset instead of failing to read it', async () => {
  const context: ExecutionContext = {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const bulk = bulkReadinessDeps(
    testEnv({
      IDENTITY_STORE: identityStore(database.url('uts_app_a')),
      UTS_AUTHORITY_SYNC_MODE: 'on',
      UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
      UTS_AUTHORITY_HOLD_MODE: 'on',
      UTS_WEB_AUTHORITY_CALLERS: 'on',
      UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
    }),
    config,
    context
  );
  if (bulk === null) throw new Error('bulk receiver was not admitted');
  // The migration leaves the stored cutoff at -infinity; an already expired
  // heartbeat must be a definitive refusal, not an unreadable state.
  expect(await bulk.renew({ accept_by: Date.now() - 1000, generation: 1 })).toBe('refused');
});

it('only admits bulk with live scoped authority and rejects unqualified snapshots before any write', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const owner = await database.connectAsOwner();
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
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
    UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'workos',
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
  expect(await post(BULK_HEARTBEAT_PATH, heartbeat(), syncScope, { configured: null })).toEqual(
    notReady
  );
  expect((await post(BULK_HEARTBEAT_PATH, {}, syncScope, { serviceTokens: refuse })).status).toBe(
    403
  );
  expect((await post(BULK_HEARTBEAT_PATH, {}, syncScope, { workload: 'o11y' })).status).toBe(403);
  expect((await post(BULK_HEARTBEAT_PATH, {}, importScope)).status).toBe(403);
  expect((await post(BULK_HEARTBEAT_PATH, { ready: true }, syncScope)).status).toBe(400);
  expect(await post(BULK_READINESS_PATH, {}, syncScope)).toEqual(notReady);
  await assertNoWrites();

  const firstHeartbeat = heartbeat();
  expect(await post(BULK_HEARTBEAT_PATH, firstHeartbeat, syncScope)).toEqual({
    status: 200,
    body: { ready: true, ...firstHeartbeat },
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
  const workosOrg = `org_${randomUUID()}`;
  const workosConnection = `conn_${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.sso_connections (org_id, workos_organization_id, workos_connection_id)
     VALUES ($1, $2, $3)`,
    [org, workosOrg, workosConnection]
  );
  const otherOrg = randomUUID();
  await owner.query(
    "INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'optional', 1)",
    [otherOrg]
  );
  await owner.query(
    "INSERT INTO uts.sso_domains (org_id, domain, status, verified_at) VALUES ($1, 'other.test', 'verified', now())",
    [otherOrg]
  );
  const workos = {
    ...fixture('member@other.test'),
    verified_identities: [
      {
        provider: 'workos',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: workosConnection,
        linked_at: '2026-01-01T00:00:00Z',
      },
    ],
    sso_authority: {
      app_organization_id: org,
      workos_organization_id: workosOrg,
      workos_connection_id: workosConnection,
      role: 'member',
    },
  } satisfies AccountImportRequest;
  expect(await post(importPath, workos, importScope)).toEqual({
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
  expect(
    await post(importPath, { ...workos, primary_email: 'member@company.test' }, importScope)
  ).toEqual({
    status: 200,
    body: { account_id: workos.app_user_id, outcome: 'imported' },
  });
  const membership = await owner.query(
    'SELECT org_id, role FROM uts.org_memberships WHERE account_id = $1',
    [workos.app_user_id]
  );
  expect(membership.rows).toEqual([{ org_id: org, role: 'member' }]);

  for (const lockType of ['advisory', 'transactionid'] as const) {
    const refreshHeartbeat = heartbeat();
    expect(await post(BULK_HEARTBEAT_PATH, refreshHeartbeat, syncScope)).toEqual({
      status: 200,
      body: { ready: true, ...refreshHeartbeat },
    });
    const contender = fixture(`${lockType}@example.test`);
    const lock = await database.connectAsOwner();
    const {
      rows: [backend],
    } = await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    let pending: Promise<{ status: number; body: unknown }> | undefined;
    try {
      await lock.query('BEGIN');
      if (lockType === 'advisory') {
        await lock.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || $1, 0))",
          [contender.primary_email]
        );
      } else {
        await lock.query(
          `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject)
           VALUES ($1, 'github', $2)`,
          [ordinary.app_user_id, contender.verified_identities[0].provider_subject]
        );
      }
      pending = post(importPath, contender, importScope);
      void pending.catch(() => undefined);
      await vi.waitFor(
        async () => {
          const { rows } = await owner.query(
            `SELECT pid FROM pg_locks WHERE locktype = $2 AND NOT granted
              AND $1 = ANY(pg_blocking_pids(pid))`,
            [backend.pid, lockType]
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 2000, interval: 20 }
      );
      await owner.query(
        "UPDATE uts.web_authority_readiness SET fresh_until = clock_timestamp() - interval '1 second'"
      );
      await lock.query('ROLLBACK');
      expect(await pending).toEqual(notReady);
    } finally {
      await lock.query('ROLLBACK');
      await pending?.catch(() => undefined);
    }
    const writes = await owner.query(
      `SELECT (SELECT count(*)::int FROM uts.accounts WHERE id = $1) AS accounts,
              (SELECT count(*)::int FROM uts.sign_in_methods WHERE account_id = $1) AS methods,
              (SELECT count(*)::int FROM uts.audit_events WHERE account_id = $1) AS audits`,
      [contender.app_user_id]
    );
    expect(writes.rows).toEqual([{ accounts: 0, methods: 0, audits: 0 }]);
  }
  expect(await post(BULK_READINESS_PATH, {}, syncScope)).toEqual(notReady);
  expect(await post(importPath, fixture('expired@example.test'), importScope)).toEqual(notReady);
  expect((await owner.query('SELECT id FROM uts.accounts ORDER BY id')).rows).toEqual(
    [ordinary.app_user_id, workos.app_user_id].sort().map(id => ({ id }))
  );
});

it('reads one request-scoped registration for the admitted bulk receiver', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const vars = {
    SIGNIN_OPENAI_CLIENT_ID: 'fixture-openai-uts',
    SIGNIN_OPENAI_CLIENT_SECRET: 'fixture-secret',
  };
  const version = `sha256:${createHash('sha256').update('reviewed-openai').digest('hex')}`;
  const pair = {
    sourceEnvironment: 'production' as const,
    basis: 'public_oidc_subject' as const,
    evidence: 'fixture-openai',
    legacy: { issuer: 'https://auth.openai.com', clientId: 'fixture-openai-web', teamId: null },
    uts: {
      issuer: 'https://auth.openai.com',
      clientId: vars.SIGNIN_OPENAI_CLIENT_ID,
      teamId: null,
    },
    utsRegistrationVersion: version,
  };
  const qualified = {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: pair }),
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ openai: version }),
  };
  const env = {
    IDENTITY_STORE: { connectionString: database.url('uts_app_a') },
    UTS_AUTHORITY_SYNC_MODE: 'on',
    UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
    UTS_AUTHORITY_HOLD_MODE: 'on',
    UTS_WEB_AUTHORITY_CALLERS: 'on',
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
    UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'openai',
    ...qualified,
  } as Env;
  const continuity = (secretState: 'fresh' | 'unavailable' = 'fresh') =>
    importContinuityFor({ ...vars, ...qualified }, config, async () =>
      secretState === 'fresh'
        ? {
            status: 'read',
            values: { SIGNIN_OPENAI_CLIENT_SECRET: 'fixture-secret' },
          }
        : { status: 'unavailable' }
    );
  async function importWith(
    reader: ReturnType<typeof continuity>,
    claim: typeof pair,
    id = randomUUID()
  ) {
    const bulk = bulkReadinessDeps(env, config, context, reader);
    if (bulk === null) throw new Error('bulk receiver was not admitted');
    expect(await bulk.renew(heartbeat())).toBe('accepted');
    const email = `bulk-continuity-${id}@example.test`;
    return await bulk.subjects.subjects(store =>
      store.importAccount({
        environment: 'production',
        workload: 'web',
        rpId: config.relyingParty.rpId,
        request: {
          app_user_id: id,
          primary_email: email,
          status: 'active',
          verified_identities: [
            {
              provider: 'openai',
              provider_subject: `openai-${id}`,
              verified_email: null,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
              continuity: claim,
            },
            {
              provider: 'email',
              provider_subject: email,
              verified_email: email,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
            },
          ],
          sso_authority: null,
          passkeys: [],
          source_version: 1,
        },
      })
    );
  }

  expect(await importWith(continuity(), pair)).toMatchObject({ outcome: 'imported' });
  expect(
    await importWith(continuity(), { ...pair, utsRegistrationVersion: `sha256:${'f'.repeat(64)}` })
  ).toEqual({ outcome: 'refused', error: 'provider_continuity_mismatch' });
  expect(await importWith(continuity('unavailable'), pair)).toEqual({ outcome: 'unavailable' });
});

it('keeps the GitLab legacy path on bulk until the registry names GitLab', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const vars = {
    SIGNIN_GITLAB_CLIENT_ID: 'fixture-gitlab-uts',
    SIGNIN_GITLAB_CLIENT_SECRET: 'fixture-secret',
  };
  const version = `sha256:${createHash('sha256').update('reviewed-gitlab').digest('hex')}`;
  const pair = {
    sourceEnvironment: 'production' as const,
    basis: 'gitlab_rest_id_equals_oidc_sub' as const,
    evidence: 'fixture-gitlab',
    legacy: { issuer: 'https://gitlab.com', clientId: 'fixture-gitlab-web', teamId: null },
    uts: { issuer: 'https://gitlab.com', clientId: vars.SIGNIN_GITLAB_CLIENT_ID, teamId: null },
    utsRegistrationVersion: version,
  };
  const env = (qualified: boolean) =>
    ({
      IDENTITY_STORE: { connectionString: database.url('uts_app_a') },
      UTS_AUTHORITY_SYNC_MODE: 'on',
      UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
      UTS_AUTHORITY_HOLD_MODE: 'on',
      UTS_WEB_AUTHORITY_CALLERS: 'on',
      UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
      ...(qualified
        ? {
            UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ gitlab: pair }),
            UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ gitlab: version }),
          }
        : {}),
    }) as Env;
  const qualifications = {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ gitlab: pair }),
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ gitlab: version }),
  };
  const continuity = (qualified: boolean) =>
    importContinuityFor({ ...vars, ...(qualified ? qualifications : {}) }, config, async () => ({
      status: 'read',
      values: { SIGNIN_GITLAB_CLIENT_SECRET: 'fixture-secret' },
    }));
  async function importGitlab(qualified: boolean, gitlabSubject = String(randomUUID().length)) {
    const bulk = bulkReadinessDeps(env(qualified), config, context, continuity(qualified));
    if (bulk === null) throw new Error('bulk receiver was not admitted');
    expect(await bulk.renew(heartbeat())).toBe('accepted');
    const id = randomUUID();
    const email = `bulk-gitlab-${id}@example.test`;
    return await bulk.subjects.subjects(store =>
      store.importAccount({
        environment: 'production',
        workload: 'web',
        rpId: config.relyingParty.rpId,
        request: {
          app_user_id: id,
          primary_email: email,
          status: 'active',
          verified_identities: [
            {
              provider: 'gitlab',
              provider_subject: gitlabSubject,
              verified_email: null,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
            },
            {
              provider: 'email',
              provider_subject: email,
              verified_email: email,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
            },
          ],
          sso_authority: null,
          passkeys: [],
          source_version: 1,
        },
      })
    );
  }
  const untagged = String(Math.floor(Math.random() * 1e9));
  expect(await importGitlab(false, untagged)).toMatchObject({ outcome: 'imported' });
  expect(await importGitlab(true, untagged)).toEqual({
    outcome: 'refused',
    error: 'provider_continuity_mismatch',
  });
});

it('answers a tagged provider outside the bulk allowlist without probing secrets or writing', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const version = `sha256:${createHash('sha256').update('reviewed-anthropic').digest('hex')}`;
  const pair = {
    sourceEnvironment: 'production' as const,
    basis: 'same_registration' as const,
    evidence: 'fixture-anthropic',
    legacy: {
      issuer: 'https://identity.anthropic.com/users',
      clientId: 'fixture-anthropic-uts',
      teamId: null,
    },
    uts: {
      issuer: 'https://identity.anthropic.com/users',
      clientId: 'fixture-anthropic-uts',
      teamId: null,
    },
    utsRegistrationVersion: version,
  };
  const env = {
    IDENTITY_STORE: { connectionString: database.url('uts_app_a') },
    SIGNIN_ANTHROPIC_CLIENT_ID: 'fixture-anthropic-uts',
    SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE: 'https://auth.claude.com/v1/oauth/token',
    SIGNIN_ANTHROPIC_ASSERTION_ISSUER: 'fixture-anthropic-uts',
    SIGNIN_ANTHROPIC_ASSERTION_SUBJECT: 'fixture-anthropic-uts',
    SIGNIN_ANTHROPIC_ASSERTION_KEY_ID: 'fixture-anthropic-key',
    UTS_AUTHORITY_SYNC_MODE: 'on',
    UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
    UTS_AUTHORITY_HOLD_MODE: 'on',
    UTS_WEB_AUTHORITY_CALLERS: 'on',
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
    UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'openai',
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ anthropic: pair }),
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ anthropic: version }),
  } as Env;
  let secretReads = 0;
  const continuity = importContinuityFor(env, config, async () => {
    secretReads += 1;
    return { status: 'unavailable' };
  });
  const bulk = bulkReadinessDeps(env, config, context, continuity);
  if (bulk === null) throw new Error('bulk receiver was not admitted');
  const owner = await database.connectAsOwner();
  const importTagged = async () => {
    const id = randomUUID();
    const email = `bulk-excluded-${id}@example.test`;
    const result = await bulk.subjects.subjects(store =>
      store.importAccount({
        environment: 'production',
        workload: 'web',
        rpId: config.relyingParty.rpId,
        request: {
          app_user_id: id,
          primary_email: email,
          status: 'active',
          verified_identities: [
            {
              provider: 'anthropic',
              provider_subject: `anthropic-${id}`,
              verified_email: null,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
              continuity: pair,
            },
            {
              provider: 'email',
              provider_subject: email,
              verified_email: email,
              workos_connection_id: null,
              linked_at: '2025-03-04T05:06:07.000Z',
            },
          ],
          sso_authority: null,
          passkeys: [],
          source_version: 1,
        },
      })
    );
    const writes = await owner.query(
      `SELECT (SELECT count(*)::int FROM uts.accounts WHERE id = $1) AS accounts,
              (SELECT count(*)::int FROM uts.sign_in_methods WHERE account_id = $1) AS methods,
              (SELECT count(*)::int FROM uts.audit_events WHERE account_id = $1) AS audits`,
      [id]
    );
    expect(writes.rows).toEqual([{ accounts: 0, methods: 0, audits: 0 }]);
    return result;
  };

  expect(await bulk.renew(heartbeat())).toBe('accepted');
  expect({ result: await importTagged(), secretReads }).toEqual({
    result: { outcome: 'refused', error: 'unsupported_provider' },
    secretReads: 0,
  });

  await owner.query(
    "UPDATE uts.web_authority_readiness SET fresh_until = clock_timestamp() - interval '1 second'"
  );
  expect({ result: await importTagged(), secretReads }).toEqual({
    result: { outcome: 'not_ready' },
    secretReads: 0,
  });

  await database.endConnections();
});

it('refuses an enrolled import without a live reservation before reading provider secrets', async () => {
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
    guidedMigration: { webOrigin: 'https://app.kilo.ai' },
  };
  const vars = {
    SIGNIN_OPENAI_CLIENT_ID: 'fixture-openai-uts',
    SIGNIN_OPENAI_CLIENT_SECRET: 'fixture-secret',
  };
  const version = `sha256:${createHash('sha256').update('reviewed-openai').digest('hex')}`;
  const pair = {
    sourceEnvironment: 'production' as const,
    basis: 'public_oidc_subject' as const,
    evidence: 'fixture-openai',
    legacy: { issuer: 'https://auth.openai.com', clientId: 'fixture-openai-web', teamId: null },
    uts: {
      issuer: 'https://auth.openai.com',
      clientId: vars.SIGNIN_OPENAI_CLIENT_ID,
      teamId: null,
    },
    utsRegistrationVersion: version,
  };
  const env = testEnv({
    ...vars,
    IDENTITY_STORE: identityStore(database.url('uts_app_a')),
    UTS_AUTHORITY_SYNC_MODE: 'on',
    UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
    UTS_AUTHORITY_HOLD_MODE: 'on',
    UTS_WEB_AUTHORITY_CALLERS: 'on',
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
    UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'openai',
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: pair }),
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ openai: version }),
  });
  let secretReads = 0;
  const bulk = bulkReadinessDeps(
    env,
    config,
    context,
    importContinuityFor(env, config, async () => {
      secretReads += 1;
      return { status: 'read', values: { SIGNIN_OPENAI_CLIENT_SECRET: 'fixture-secret' } };
    })
  );
  if (bulk === null) throw new Error('bulk receiver was not admitted');
  expect(await bulk.renew(heartbeat())).toBe('accepted');
  const id = randomUUID();
  const email = `enrolled-permit-${id}@example.test`;
  const request: AccountImportRequest = {
    app_user_id: id,
    primary_email: email,
    status: 'active',
    verified_identities: [
      {
        provider: 'openai',
        provider_subject: `openai-${id}`,
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-03-04T05:06:07.000Z',
        continuity: pair,
      },
      {
        provider: 'email',
        provider_subject: email,
        verified_email: email,
        workos_connection_id: null,
        linked_at: '2025-03-04T05:06:07.000Z',
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 1,
  };
  const attempt = (enrollment: { epoch: string; snapshotDigest: string }) =>
    bulk.subjects.subjects(store =>
      store.importAccount({
        environment: 'production',
        workload: 'web',
        rpId: config.relyingParty.rpId,
        request,
        enrollment,
      })
    );
  expect(await attempt({ epoch: randomUUID(), snapshotDigest: 'd'.repeat(64) })).toEqual({
    outcome: 'refused',
    error: 'enrollment_not_admitted',
  });
  expect(secretReads).toBe(0);
  const admittedEpoch = randomUUID();
  await (
    await database.connectAsOwner()
  ).query(
    `INSERT INTO uts.web_authority_import_admissions (environment, subject, epoch, source_version,
      request_id, receipt_digest, snapshot_digest, expires_at)
     VALUES ('production', $1, $2, 1, gen_random_uuid(), decode($3,'hex'), decode($4,'hex'),
      clock_timestamp() + interval '15 seconds')`,
    [id, admittedEpoch, 'e'.repeat(64), 'd'.repeat(64)]
  );
  // The item's snapshot differs from the one its reservation admitted: refuse
  // it before provider continuity, and let the next item proceed.
  expect(await attempt({ epoch: admittedEpoch, snapshotDigest: 'c'.repeat(64) })).toEqual({
    outcome: 'refused',
    error: 'enrollment_not_admitted',
  });
  expect(secretReads).toBe(0);
  await attempt({ epoch: admittedEpoch, snapshotDigest: 'd'.repeat(64) });
  expect(secretReads).toBe(1);
  await database.endConnections();
});
