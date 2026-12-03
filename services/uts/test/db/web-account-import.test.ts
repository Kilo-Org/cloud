import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import {
  ACCOUNT_IMPORT_MAX_PASSKEYS,
  type ImportContinuityAttestation,
  type ImportContinuityProvider,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ENDPOINTS,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_IMPORT_REPLAY_HEADER,
  createUtsAccountOperator,
  type GuidedAccountImportRequest,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handleAccountCheckRequest, replicaAccountCheck } from '../../src/account/check';
import { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { importContinuityFor } from '../../src/subjects/import-continuity';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { handleInternalRequest } from '../../src/subjects/routes';
import type { SubjectDeps } from '../../src/subjects/operations';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase } from './harness';

let database: TestDatabase;
beforeAll(async () => {
  database = await TestDatabase.create();
});
afterAll(async () => {
  resetStsCallerVerifier();
  await database.drop();
});

it('imports exact Web subjects, refuses collisions and rechecks live provider pairs before SQL', async () => {
  const owner = await database.connectAsOwner();
  const identityStore = new IdentityStore(await database.connect('uts_app_a'));
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const kid = 'local-import-test';
  const key = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const publicJwk = { ...(await exportJWK(key.publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    extensionReleaseClient: false,
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
  };
  const vars = {
    SIGNIN_OPENAI_CLIENT_ID: 'fixture-openai-uts',
    SIGNIN_ANACONDA_CLIENT_ID: 'fixture-anaconda-uts',
    SIGNIN_GITLAB_CLIENT_ID: 'fixture-gitlab-uts',
    SIGNIN_APPLE_ENABLED: 'true',
    SIGNIN_APPLE_CLIENT_ID: 'fixture-apple-services',
    SIGNIN_APPLE_TEAM_ID: 'fixture-team',
    SIGNIN_APPLE_KEY_ID: 'fixture-key',
    SIGNIN_ANTHROPIC_CLIENT_ID: 'fixture-claude',
    SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE: 'fixture-audience',
    SIGNIN_ANTHROPIC_ASSERTION_ISSUER: 'fixture-assertion-issuer',
    SIGNIN_ANTHROPIC_ASSERTION_SUBJECT: 'fixture-assertion-subject',
    SIGNIN_ANTHROPIC_ASSERTION_KEY_ID: 'fixture-key',
  };
  const makeContinuity = (
    extra: Partial<typeof vars> & {
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS?: string;
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS?: string;
    } = {},
    secretState: 'fresh' | 'stale' | 'unavailable' = 'fresh'
  ) =>
    importContinuityFor({ ...vars, ...extra }, config, async () =>
      secretState !== 'unavailable'
        ? {
            status: 'read',
            ...(secretState === 'stale' ? { stale: true } : {}),
            values: {
              SIGNIN_OPENAI_CLIENT_SECRET: 'fixture-secret',
              SIGNIN_ANACONDA_CLIENT_SECRET: 'fixture-secret',
              SIGNIN_GITLAB_CLIENT_SECRET: 'fixture-secret',
              SIGNIN_APPLE_PRIVATE_KEY: 'fixture-key',
              SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'fixture-key',
            },
          }
        : { status: 'unavailable' }
    );
  let continuity = makeContinuity();
  // The production canary both routes enforce; each scenario below sets its one id.
  const canary = { environment: 'production' as const, appUserId: null as string | null };
  const { serviceTokens } = deployedStsCallers(config, context, () => async () => ({
    body: { keys: [publicJwk] },
    age: null,
    oldestAge: null,
  }));
  const subjects: SubjectDeps = {
    environment: config.environment,
    rpId: config.relyingParty.rpId,
    subjects: work => work(identityStoreSubjects(identityStore, continuity)),
    publish: async () => {
      throw new Error('An account import must not publish revocations');
    },
  };
  let authoritySyncEnabled = false;
  const scopes: string[] = [];
  const tokens = new Map<string, string>();
  let lastStatus: number | undefined;
  const operator = createUtsAccountOperator({
    issuer: 'https://uts-import.test.invalid',
    async mint({ audience, scope }) {
      expect(audience).toBe('uts');
      scopes.push(scope);
      const held = tokens.get(scope);
      if (held !== undefined) return held;
      const now = Math.floor(Date.now() / 1000);
      const signed = await new SignJWT({ client_id: 'web', req: 'web', scope, env: 'production' })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
        .setIssuer(STS_ISSUERS.production)
        .setAudience(audience)
        .setSubject(serviceSubject('web'))
        .setJti(randomUUID())
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(key.privateKey);
      tokens.set(scope, signed);
      return signed;
    },
    async fetchImpl(input, init) {
      // No network fetch and no Vercel identity; only the local test key and Postgres roles.
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe('https://uts-import.test.invalid');
      const { pathname } = new URL(request.url);
      const checked = await handleAccountCheckRequest(request, pathname, {
        serviceTokens,
        canary,
        check: replicaAccountCheck(database.url('uts_reader_a'), context),
      });
      if (checked !== null) {
        lastStatus = checked.status;
        return checked;
      }
      const imported = await handleInternalRequest(request, pathname, {
        authoritySyncEnabled,
        bulkRequested: false,
        serviceTokens,
        canary,
        subjects,
        readImportContinuity: continuity.read,
      });
      if (imported === null) throw new Error('No UTS test route matched');
      lastStatus = imported.status;
      return imported;
    },
  });
  const appUserId = randomUUID();
  canary.appUserId = appUserId;
  const credentialId = randomBytes(32);
  const snapshot: AccountImportRequest = {
    app_user_id: appUserId,
    primary_email: 'legacy.fixture@example.test',
    status: 'active',
    verified_identities: [
      {
        provider: 'google',
        provider_subject: 'owned-google-fixture',
        verified_email: 'legacy.fixture@example.test',
        workos_connection_id: null,
        linked_at: '2025-03-04T05:06:07.000Z',
      },
    ],
    sso_authority: null,
    source_version: 1,
    passkeys: [
      {
        credential_id: credentialId.toString('base64url'),
        public_key: randomBytes(64).toString('base64url'),
        sign_count: 3,
        transports: ['internal'],
        backup_eligible: true,
        backed_up: true,
        aaguid: null,
        name: 'Test passkey',
        user_handle: createHash('sha256').update(appUserId).digest('base64url'),
        created_at: '2025-03-04T05:06:07.000Z',
      },
    ],
  };

  expect(await operator.importAccount(snapshot)).toEqual({ outcome: 'unavailable' });
  expect(await operator.checkAccount(appUserId)).toEqual({ exists: false });
  authoritySyncEnabled = true;
  expect(await operator.importAccount(snapshot)).toEqual({ outcome: 'imported' });
  expect(await operator.checkAccount(appUserId)).toEqual({ exists: true });
  expect(await operator.importAccount(snapshot)).toEqual({ outcome: 'already_imported' });

  // Exact same signed token for each scope as above, but this valid snapshot has no collisions.
  const outsider = randomUUID();
  expect(
    await operator.importAccount({
      ...snapshot,
      app_user_id: outsider,
      primary_email: 'outsider.fixture@example.test',
      verified_identities: [],
      passkeys: [],
    })
  ).toEqual({ outcome: 'unavailable' });
  expect(lastStatus).toBe(403);
  expect(await operator.checkAccount(outsider)).toBeNull();
  expect(lastStatus).toBe(403);
  expect((await owner.query('SELECT id FROM uts.accounts')).rows).toEqual([{ id: appUserId }]);

  // No configured id fails closed in production, through the full signed-token route.
  canary.appUserId = null;
  expect(await operator.importAccount(snapshot)).toEqual({ outcome: 'unavailable' });
  expect(await operator.checkAccount(appUserId)).toBeNull();
  canary.appUserId = appUserId;

  const emailCollision = randomUUID();
  canary.appUserId = emailCollision;
  expect(
    await operator.importAccount({
      ...snapshot,
      app_user_id: emailCollision,
      verified_identities: [],
      passkeys: [],
    })
  ).toEqual({ outcome: 'refused', error: 'email_taken' });
  expect(await operator.checkAccount(emailCollision)).toEqual({ exists: false });
  const identityCollision = randomUUID();
  canary.appUserId = identityCollision;
  expect(
    await operator.importAccount({
      ...snapshot,
      app_user_id: identityCollision,
      primary_email: 'other.fixture@example.test',
      passkeys: [],
    })
  ).toEqual({ outcome: 'refused', error: 'identity_taken' });
  expect(await operator.checkAccount(identityCollision)).toEqual({ exists: false });
  canary.appUserId = appUserId;

  expect((await owner.query('SELECT id, primary_email FROM uts.accounts')).rows).toEqual([
    { id: appUserId, primary_email: snapshot.primary_email },
  ]);
  expect(
    (await owner.query('SELECT account_id, provider_subject FROM uts.sign_in_methods')).rows
  ).toEqual([{ account_id: appUserId, provider_subject: 'owned-google-fixture' }]);
  expect(
    (await owner.query('SELECT account_id, credential_id FROM uts.passkey_credentials')).rows
  ).toEqual([{ account_id: appUserId, credential_id: credentialId }]);
  expect(scopes).toEqual([
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
  ]);

  const fixtureProviders = [
    [
      'openai',
      'https://auth.openai.com',
      'fixture-openai-web',
      vars.SIGNIN_OPENAI_CLIENT_ID,
      'public-openai',
      null,
    ],
    [
      'anaconda',
      'https://auth.anaconda.com/api/auth',
      'fixture-anaconda-web',
      vars.SIGNIN_ANACONDA_CLIENT_ID,
      'public-anaconda',
      null,
    ],
    [
      'gitlab',
      'https://gitlab.com',
      'fixture-gitlab-web',
      vars.SIGNIN_GITLAB_CLIENT_ID,
      '917',
      null,
    ],
    [
      'apple',
      'https://appleid.apple.com',
      vars.SIGNIN_APPLE_CLIENT_ID,
      vars.SIGNIN_APPLE_CLIENT_ID,
      'apple-key',
      vars.SIGNIN_APPLE_TEAM_ID,
    ],
    [
      'anthropic',
      'https://identity.anthropic.com/users',
      vars.SIGNIN_ANTHROPIC_CLIENT_ID,
      vars.SIGNIN_ANTHROPIC_CLIENT_ID,
      'claude-key',
      null,
    ],
  ] as const;
  const pairs: Partial<Record<ImportContinuityProvider, ImportContinuityAttestation>> = {};
  const versions: Partial<Record<ImportContinuityProvider, string>> = {};
  for (const [provider, issuer, webClient, utsClient, , teamId] of fixtureProviders) {
    const version = `sha256:${createHash('sha256').update(`reviewed-${provider}`).digest('hex')}`;
    versions[provider] = version;
    pairs[provider] = {
      sourceEnvironment: 'production',
      basis:
        provider === 'gitlab'
          ? 'gitlab_rest_id_equals_oidc_sub'
          : webClient === utsClient
            ? 'same_registration'
            : 'public_oidc_subject',
      evidence: `fixture-${provider}`,
      legacy: { issuer, clientId: webClient, teamId },
      uts: { issuer, clientId: utsClient, teamId },
      utsRegistrationVersion: version,
    };
  }
  const fixtureAttestations = JSON.stringify(pairs);
  const qualified = {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: fixtureAttestations,
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify(versions),
  };
  const nextVersion = `sha256:${'f'.repeat(64)}`;
  const unauthenticated = await handleInternalRequest(
    new Request('https://uts-import.test.invalid' + UTS_ACCOUNT_IMPORT_CONTINUITY_PATH, {
      method: 'POST',
      body: '{}',
    }),
    UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
    {
      authoritySyncEnabled,
      bulkRequested: false,
      serviceTokens,
      canary,
      subjects,
      readImportContinuity: continuity.read,
    }
  );
  expect(unauthenticated?.status).toBe(401);
  async function readRegistrations() {
    const result = await operator.readImportContinuity();
    if (result.status !== 'read')
      throw new Error('Registration readback did not return a contract');
    return result.registrations;
  }
  expect(await readRegistrations()).toMatchObject({
    openai: { status: 'unattested' },
    anaconda: { status: 'unattested' },
    gitlab: { status: 'unattested' },
  });

  const denied = { outcome: 'refused', error: 'provider_continuity_mismatch' };
  for (const [provider, , , , subject] of fixtureProviders) {
    const pair = pairs[provider];
    if (pair === undefined) throw new Error('fixture pair missing');
    const id = randomUUID();
    canary.appUserId = id;
    const primary = `${provider}.fixture@example.test`;
    const method = {
      provider,
      provider_subject: subject,
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2025-03-04T05:06:07.000Z',
    };
    const signedSnapshot = {
      ...snapshot,
      app_user_id: id,
      primary_email: primary,
      passkeys: [],
      verified_identities: [
        { ...method, continuity: pair },
        {
          ...method,
          provider: 'email' as const,
          provider_subject: primary,
          verified_email: primary,
        },
      ],
    };
    continuity = makeContinuity();
    expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
    if (provider === 'gitlab') {
      const rawId = randomUUID();
      const rawEmail = 'legacy.gitlab.fixture@example.test';
      canary.appUserId = rawId;
      const raw = {
        ...signedSnapshot,
        app_user_id: rawId,
        primary_email: rawEmail,
        verified_identities: [
          { ...method, provider_subject: '918' },
          {
            ...method,
            provider: 'email' as const,
            provider_subject: rawEmail,
            verified_email: rawEmail,
          },
        ],
      };
      expect(await operator.importAccount(raw)).toEqual({ outcome: 'imported' });
      continuity = makeContinuity({ UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: '{"gitlab":null}' });
      expect(await operator.importAccount(raw)).toEqual(denied);
      continuity = makeContinuity({
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({
          gitlab: pair.utsRegistrationVersion,
        }),
      });
      expect(await operator.importAccount(raw)).toEqual(denied);
      canary.appUserId = id;
    }
    continuity = makeContinuity({ UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: fixtureAttestations });
    expect((await readRegistrations())[provider]).toEqual({ status: 'invalid' });
    expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
    continuity = makeContinuity({
      ...qualified,
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({
        ...versions,
        [provider]: nextVersion,
      }),
    });
    expect((await readRegistrations())[provider]).toEqual({ status: 'mismatch' });
    expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
    expect(lastStatus).toBe(409);
    expect(await operator.checkAccount(id)).toEqual({ exists: false });
    continuity = makeContinuity(qualified);
    expect((await readRegistrations())[provider]).toEqual({
      status: 'attested',
      pair,
    });
    if (provider === 'openai') {
      for (const outage of ['unavailable', 'stale'] as const) {
        continuity = makeContinuity(qualified, outage);
        expect((await readRegistrations()).openai).toEqual({ status: 'unavailable' });
        expect(await operator.deliverAccountImport(signedSnapshot)).toEqual({
          result: { outcome: 'unavailable' },
          status: 503,
          retryAfterMs: 2000,
        });
        expect(await operator.checkAccount(id)).toEqual({ exists: false });
      }
      continuity = makeContinuity(qualified);
    }
    expect(
      await operator.importAccount({
        ...signedSnapshot,
        verified_identities: signedSnapshot.verified_identities.map(identity =>
          identity.provider === provider
            ? { ...identity, continuity: { ...pair, utsRegistrationVersion: nextVersion } }
            : identity
        ),
      })
    ).toEqual(denied);
    expect(
      await operator.importAccount({ ...signedSnapshot, verified_identities: [method] })
    ).toEqual(denied);
    expect(
      await operator.importAccount({
        ...signedSnapshot,
        verified_identities: [{ ...method, continuity: pair }],
      })
    ).toEqual(denied);
    if (provider === 'gitlab') {
      continuity = makeContinuity({
        ...qualified,
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({
          ...pairs,
          gitlab: { ...pair, basis: 'public_oidc_subject' },
        }),
      });
      expect((await readRegistrations()).gitlab).toEqual({ status: 'invalid' });
      expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
      continuity = makeContinuity(qualified);
      expect(
        await operator.importAccount({
          ...signedSnapshot,
          verified_identities: [{ ...method, continuity: pair, verified_email: primary }],
        })
      ).toEqual(denied);
    }
    if (provider === 'apple') {
      continuity = makeContinuity({ ...qualified, SIGNIN_APPLE_ENABLED: 'false' });
      expect((await readRegistrations()).apple).toEqual({ status: 'invalid' });
      expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
      expect(lastStatus).toBe(409);
      expect(await operator.checkAccount(id)).toEqual({ exists: false });
    }
    const shifted =
      provider === 'apple'
        ? { SIGNIN_APPLE_TEAM_ID: 'rotated-team' }
        : provider === 'anthropic'
          ? { SIGNIN_ANTHROPIC_CLIENT_ID: 'rotated-claude-client' }
          : provider === 'openai'
            ? { SIGNIN_OPENAI_CLIENT_ID: 'rotated-openai-client' }
            : provider === 'anaconda'
              ? { SIGNIN_ANACONDA_CLIENT_ID: 'rotated-anaconda-client' }
              : { SIGNIN_GITLAB_CLIENT_ID: 'rotated-gitlab-client' };
    continuity = makeContinuity({
      ...qualified,
      ...shifted,
    });
    expect((await readRegistrations())[provider]).toEqual({ status: 'mismatch' });
    expect(await operator.importAccount(signedSnapshot)).toEqual(denied);
    expect(lastStatus).toBe(409);
    expect(await operator.checkAccount(id)).toEqual({ exists: false });

    continuity = makeContinuity(qualified);
    expect(await operator.importAccount(signedSnapshot)).toEqual({ outcome: 'imported' });
    if (provider === 'openai')
      expect(await operator.importAccount(signedSnapshot)).toEqual({ outcome: 'already_imported' });
    expect(
      (
        await owner.query(
          'SELECT provider_subject, verified_email FROM uts.sign_in_methods WHERE account_id = $1 AND provider = $2',
          [id, provider]
        )
      ).rows
    ).toEqual([{ provider_subject: subject, verified_email: null }]);
  }

  // Combined continuity + guided replay: a scoped snapshot with no provider mailbox is refused
  // ordinarily and admitted only by the route-validated exact mailbox header.
  const openaiPair = pairs.openai;
  if (openaiPair === undefined) throw new Error('fixture pair missing');
  const replayPasskey = (): AccountImportRequest['passkeys'][number] => ({
    credential_id: randomBytes(32).toString('base64url'),
    public_key: randomBytes(64).toString('base64url'),
    sign_count: 0,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Guided replay passkey',
    user_handle: createHash('sha256').update(randomUUID()).digest('base64url'),
    created_at: '2025-03-04T05:06:07.000Z',
  });
  const mailboxSnapshot = (id: string, email: string): AccountImportRequest => ({
    app_user_id: id,
    primary_email: email,
    status: 'active',
    verified_identities: [
      {
        provider: 'openai',
        provider_subject: 'public-openai-replay',
        legacy_provider_subject: 'https://auth.openai.com#public-openai-replay',
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-03-04T05:06:07.000Z',
        continuity: openaiPair,
      },
    ],
    sso_authority: null,
    passkeys: [replayPasskey()],
    source_version: 1,
  });
  async function replayImport(
    snapshot: AccountImportRequest | GuidedAccountImportRequest,
    mode: string
  ) {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      client_id: 'web',
      req: 'web',
      scope: UTS_ACCOUNT_IMPORT_SCOPE,
      env: 'production',
    })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
      .setIssuer(STS_ISSUERS.production)
      .setAudience('uts')
      .setSubject(serviceSubject('web'))
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(key.privateKey);
    return await handleInternalRequest(
      new Request('https://uts-import.test.invalid' + UTS_ACCOUNT_IMPORT_PATH, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, [UTS_IMPORT_REPLAY_HEADER]: mode },
        body: JSON.stringify(snapshot),
      }),
      UTS_ACCOUNT_IMPORT_PATH,
      {
        authoritySyncEnabled: true,
        bulkRequested: false,
        guidedReplayEnabled: true,
        serviceTokens,
        canary,
        subjects,
        readImportContinuity: continuity.read,
      }
    );
  }
  continuity = makeContinuity(qualified);
  const ordinaryId = randomUUID();
  canary.appUserId = ordinaryId;
  expect(
    await operator.importAccount(mailboxSnapshot(ordinaryId, 'guided.ordinary@example.test'))
  ).toEqual(denied);
  expect(await operator.checkAccount(ordinaryId)).toEqual({ exists: false });

  // The authorized exact mailbox replay reaches SQL 0035 without an email method.
  const mailboxId = randomUUID();
  canary.appUserId = mailboxId;
  const mailboxResponse = await replayImport(
    mailboxSnapshot(mailboxId, 'guided.mailbox@example.test'),
    UTS_EXACT_MAILBOX_REPLAY
  );
  expect(mailboxResponse?.status).toBe(200);
  expect(await mailboxResponse?.json()).toEqual({
    outcome: 'imported',
    account_id: mailboxId,
    replay_attestation: UTS_EXACT_MAILBOX_REPLAY,
  });
  expect(
    (
      await owner.query(
        'SELECT provider, provider_subject FROM uts.sign_in_methods WHERE account_id = $1',
        [mailboxId]
      )
    ).rows
  ).toEqual([{ provider: 'openai', provider_subject: 'public-openai-replay' }]);
  expect(
    (
      await owner.query('SELECT 1 FROM uts.guided_mailbox_import_proofs WHERE account_id = $1', [
        mailboxId,
      ])
    ).rowCount
  ).toBe(1);

  // A stale registration still refuses before SQL, even with the authorized header.
  const staleId = randomUUID();
  canary.appUserId = staleId;
  continuity = makeContinuity({
    ...qualified,
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({
      ...versions,
      openai: nextVersion,
    }),
  });
  const staleResponse = await replayImport(
    mailboxSnapshot(staleId, 'guided.stale@example.test'),
    UTS_EXACT_MAILBOX_REPLAY
  );
  expect(staleResponse?.status).toBe(409);
  expect(await staleResponse?.json()).toEqual(denied);
  expect(await operator.checkAccount(staleId)).toEqual({ exists: false });

  // Only the exact mailbox mode replaces the mailbox predicate; the exact alias mode does not.
  continuity = makeContinuity(qualified);
  const aliasId = randomUUID();
  canary.appUserId = aliasId;
  const aliasResponse = await replayImport(
    mailboxSnapshot(aliasId, 'guided.alias@example.test'),
    UTS_EXACT_IMPORT_REPLAY
  );
  expect(aliasResponse?.status).toBe(409);
  expect(await aliasResponse?.json()).toEqual(denied);

  const boundId = randomUUID();
  canary.appUserId = boundId;
  const intent = randomUUID();
  const flow = randomUUID();
  const now = new Date();
  const app = await database.connect('uts_app_a');
  const launch = randomBytes(32);
  const state = randomBytes(32);
  const binder = randomBytes(32);
  const completion = randomBytes(32);
  const registration = vars.SIGNIN_OPENAI_CLIENT_ID;
  const issuer = 'https://auth.openai.com';
  const alias = 'legacy-openai-bound';
  const subject = 'current-openai-bound';
  await app.query(
    `SELECT uts.begin_bound_guided_provider_attempt('production', $1, 'openai', $2, $3,
      $4, NULL, NULL, NULL, $5, $6, $7)`,
    [intent, registration, launch, new Date(now.getTime() + 60_000), boundId, flow, alias]
  );
  await app.query(
    "SELECT uts.launch_guided_provider_attempt('production', $1, $2, $3, NULL, NULL)",
    [launch, state, binder]
  );
  await app.query("SELECT uts.take_guided_provider_callback('production', 'openai', $1, $2, $3)", [
    registration,
    state,
    binder,
  ]);
  await app.query(
    "SELECT uts.settle_guided_provider_callback('production', $1, $2, $3, NULL, NULL, NULL, $4)",
    [intent, subject, issuer, completion]
  );
  const bound: GuidedAccountImportRequest = {
    ...mailboxSnapshot(boundId, 'guided.bound@example.test'),
    verified_identities: [
      {
        provider: 'openai',
        provider_subject: subject,
        legacy_provider_subject: alias,
        verified_email: null,
        linked_at: now.toISOString(),
        workos_connection_id: null,
      },
    ],
    guided_import: {
      web_flow_id: flow,
      attempts: [
        {
          intent_id: intent,
          provider: 'openai',
          legacy_provider_subject: alias,
          registration,
          issuer,
        },
      ],
    },
  };
  const unclaimed = await replayImport(bound, UTS_EXACT_MAILBOX_REPLAY);
  expect(unclaimed?.status).toBe(409);
  expect(await unclaimed?.json()).toEqual(denied);
  expect(await operator.checkAccount(boundId)).toEqual({ exists: false });
  await app.query("SELECT uts.claim_guided_provider_attempt('production', $1, $2)", [
    intent,
    completion,
  ]);
  for (const outcome of ['imported', 'already_imported']) {
    const response = await replayImport(bound, UTS_EXACT_MAILBOX_REPLAY);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      outcome,
      account_id: boundId,
      replay_attestation: UTS_EXACT_MAILBOX_REPLAY,
    });
  }
  expect(
    (
      await owner.query(
        `SELECT provider, provider_subject, verified_email,
    legacy_credential_ref = uts.identity_credential_ref('openai', $2) AS alias_matches
    FROM uts.sign_in_methods WHERE account_id = $1`,
        [boundId, alias]
      )
    ).rows
  ).toEqual([
    { provider: 'openai', provider_subject: subject, verified_email: null, alias_matches: true },
  ]);

  // An unscoped snapshot keeps its ordinary mail method and needs no replay evidence.
  const plainId = randomUUID();
  canary.appUserId = plainId;
  const plainEmail = 'guided.plain@example.test';
  expect(
    await operator.importAccount({
      app_user_id: plainId,
      primary_email: plainEmail,
      status: 'active',
      verified_identities: [
        {
          provider: 'google',
          provider_subject: 'guided-google',
          verified_email: plainEmail,
          workos_connection_id: null,
          linked_at: '2025-03-04T05:06:07.000Z',
        },
        {
          provider: 'email',
          provider_subject: plainEmail,
          verified_email: plainEmail,
          workos_connection_id: null,
          linked_at: '2025-03-04T05:06:07.000Z',
        },
      ],
      sso_authority: null,
      passkeys: [],
      source_version: 1,
    })
  ).toEqual({ outcome: 'imported' });

  // The measured maximum travels whole; one more is refused by the receiver, never truncated.
  const capUser = randomUUID();
  canary.appUserId = capUser;
  const capPasskeys = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      credential_id: randomBytes(32).toString('base64url'),
      public_key: randomBytes(64).toString('base64url'),
      sign_count: index,
      transports: ['internal'],
      backup_eligible: true,
      backed_up: true,
      aaguid: null,
      name: `Cap passkey ${index}`,
      user_handle: createHash('sha256').update(capUser).digest('base64url'),
      created_at: '2025-03-04T05:06:07.000Z',
    }));
  expect(
    await operator.importAccount({
      app_user_id: capUser,
      primary_email: 'passkey.cap.fixture@example.test',
      status: 'active',
      verified_identities: [],
      sso_authority: null,
      passkeys: capPasskeys(ACCOUNT_IMPORT_MAX_PASSKEYS),
      source_version: 1,
    })
  ).toEqual({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        'SELECT count(*)::int AS passkeys FROM uts.passkey_credentials WHERE account_id = $1',
        [capUser]
      )
    ).rows
  ).toEqual([{ passkeys: ACCOUNT_IMPORT_MAX_PASSKEYS }]);

  const overCapUser = randomUUID();
  canary.appUserId = overCapUser;
  const overCapResponse = await handleInternalRequest(
    new Request(`${UTS_ENDPOINTS.production.issuer}${UTS_ACCOUNT_IMPORT_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.get(UTS_ACCOUNT_IMPORT_SCOPE)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        app_user_id: overCapUser,
        primary_email: 'passkey.overcap.fixture@example.test',
        status: 'active',
        verified_identities: [],
        sso_authority: null,
        source_version: 1,
        passkeys: capPasskeys(ACCOUNT_IMPORT_MAX_PASSKEYS + 1),
      }),
    }),
    UTS_ACCOUNT_IMPORT_PATH,
    {
      authoritySyncEnabled,
      bulkRequested: false,
      serviceTokens,
      canary,
      subjects,
      readImportContinuity: continuity.read,
    }
  );
  expect(overCapResponse?.status).toBe(400);
  expect((await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [overCapUser])).rows).toEqual(
    []
  );
});
