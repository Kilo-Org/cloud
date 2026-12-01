import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import {
  ACCOUNT_IMPORT_MAX_PASSKEYS,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ENDPOINTS,
  createUtsAccountOperator,
  type AccountImportRequest,
} from '@kilocode/uts-contracts';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { handleAccountCheckRequest, replicaAccountCheck } from '../../src/account/check';
import { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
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

it('imports one exact Web subject and refuses email/provider collisions without merging', async () => {
  const owner = await database.connectAsOwner();
  const store = identityStoreSubjects(new IdentityStore(await database.connect('uts_app_a')));
  const context: ExecutionContext = { waitUntil() {}, passThroughOnException() {}, props: {} };
  const kid = 'local-import-test';
  const key = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const publicJwk = { ...(await exportJWK(key.publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  const config: UtsConfig = {
    environment: 'production',
    endpoints: UTS_ENDPOINTS.production,
    jurisdiction: 'eu',
    relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
  };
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
    subjects: work => work(store),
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
        serviceTokens,
        canary,
        subjects,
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
      ...snapshot,
      app_user_id: capUser,
      primary_email: 'passkey.cap.fixture@example.test',
      verified_identities: [],
      passkeys: capPasskeys(ACCOUNT_IMPORT_MAX_PASSKEYS),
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
        ...snapshot,
        app_user_id: overCapUser,
        primary_email: 'passkey.overcap.fixture@example.test',
        verified_identities: [],
        passkeys: capPasskeys(ACCOUNT_IMPORT_MAX_PASSKEYS + 1),
      }),
    }),
    UTS_ACCOUNT_IMPORT_PATH,
    { authoritySyncEnabled: true, serviceTokens, canary, subjects }
  );
  expect(overCapResponse?.status).toBe(400);
  expect((await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [overCapUser])).rows).toEqual(
    []
  );
});
