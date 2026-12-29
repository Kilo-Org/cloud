import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  orgMembershipRevocationKey,
  type AccountImportRequest,
  type CredentialRemovalRequest,
  type MembershipRemovedRequest,
  type SubjectOperation,
  type UtsSsoResolveRequest,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { identityStoreWebSessions } from '../../src/bff/store';
import { liveBrowserSessionFeedEntriesQuery } from '../../src/bff/session-end';
import { IdentityStore, createUtsDb } from '../../src/db/client';
import { type DeviceContext, type GrantStore, identityStoreGrants } from '../../src/grants/store';
import { signInWithMethod } from '../../src/signin/identity-settlement';
import { importAccountRows } from '../../src/subjects/account-import';
import { requiredSsoOrganization } from '../../src/subjects/credential-authority';
import { maintainSubjectOperationRows } from '../../src/subjects/maintenance-store';
import {
  RETRY_AFTER_SECONDS,
  type SubjectDeps,
  runSubjectOperation,
} from '../../src/subjects/operations';
import { type FeedEntry, serializeList } from '../../src/revocation/entries';
import { type SignInStore, identityStoreSignIn } from '../../src/signin/store';
import { applySubjectOperation } from '../../src/subjects/revoke-store';
import { type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { identityStoreThirdParty } from '../../src/third-party/store';
import {
  TestDatabase,
  insertAccount,
  insertBotKey,
  insertBrowserSession,
  insertGatePass,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * Identity import, authority sync and subject operations (migration 0014) through the Worker's own
 * statements (`src/subjects/store.ts`), run as the app login. Fixtures that other slices write
 * (sessions, grants, PATs, families, bot keys) are inserted as the owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let subjects: SubjectStore;
let signIn: SignInStore;
let grants: GrantStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  const store = new IdentityStore(app);
  subjects = identityStoreSubjects(store, undefined, undefined, false, {
    sso: authorityFixture.sso,
  });
  const importer = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  subjects.importAccount = importer.importAccount;
  signIn = identityStoreSignIn(store, authorityFixture.sso);
  grants = identityStoreGrants(store, authorityFixture.ports);
});
afterAll(() => db.drop());

const environment = 'development';
const workload = 'web';
const actor = 'admin:staff-1';

function operation(
  op: SubjectOperation,
  subject: string,
  reason: string,
  sourceVersion: number,
  operationId: string = randomUUID()
) {
  return subjects.applyOperation({
    environment,
    workload,
    operation: op,
    operationId,
    subject,
    reason,
    actor,
    sourceVersion,
  });
}

function kindsOf(entries: readonly FeedEntry[]) {
  return entries.map(entry => entry.kind).sort();
}

/** Every credential a signed-in user can hold, as the sign-in and account slices write them. */
async function credentials(accountId: string) {
  const browser = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '30 days')
     RETURNING id`,
    [accountId, randomBytes(32)]
  );
  const grant = async (clientId: string, clientClass: 'desktop' | 'mobile') => {
    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, $2, 'test device', 'linux', now(), '{passkey}') RETURNING id`,
      [accountId, clientClass]
    );
    const row = await owner.query<{ id: string }>(
      `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, '{uts:pats.manage}', now() + interval '30 days',
         now() + interval '180 days')
       RETURNING id`,
      [accountId, device.rows[0].id, clientId, clientClass, randomBytes(32), randomBytes(32)]
    );
    return row.rows[0].id;
  };
  const cli = await grant('kilo-cli', 'desktop');
  const mobile = await grant('kilo-mobile', 'mobile');
  const pat = await owner.query<{ id: string }>(
    `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
       scope, gate_pass_id, expires_at)
     VALUES ($1, 'test', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '30 days')
     RETURNING id`,
    [accountId, randomBytes(32), await insertGatePass(owner, accountId, 'pat_create')]
  );
  const clientId = `https://client.example.com/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
       fetched_at, cache_expires_at)
     VALUES ($1, 'Test client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 day')`,
    [clientId]
  );
  const consent = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id`,
    [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
  );
  const family = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
       auth_time, amr, expires_at)
     VALUES ($1, $2, $3, '{uts:probe.read}', now(), '{oauth}', now() + interval '90 days')
     RETURNING id`,
    [accountId, clientId, consent.rows[0].id]
  );
  return {
    browser: browser.rows[0].id,
    cli,
    mobile,
    pat: pat.rows[0].id,
    family: family.rows[0].id,
  };
}

async function statuses(accountId: string) {
  const result = await owner.query<{ kind: string; status: string }>(
    `SELECT 'browser' AS kind, status::text FROM uts.browser_sessions WHERE account_id = $1
     UNION ALL SELECT client_id, status::text FROM uts.refresh_grants WHERE account_id = $1
     UNION ALL SELECT 'pat', status::text FROM uts.personal_access_tokens WHERE account_id = $1
     UNION ALL SELECT 'family', status::text FROM uts.third_party_grant_families WHERE account_id = $1`,
    [accountId]
  );
  return Object.fromEntries(result.rows.map(row => [row.kind, row.status]));
}

async function accountRow(accountId: string) {
  const result = await owner.query<{
    status: string;
    status_version: bigint;
    email_version: bigint;
    revoked_before: Date | null;
    blocked_at: Date | null;
  }>(
    `SELECT status, status_version, email_version, revoked_before, blocked_at
     FROM uts.accounts WHERE id = $1`,
    [accountId]
  );
  return result.rows[0] ?? null;
}

async function auditTypes(accountId: string) {
  const result = await owner.query<{ event_type: string; actor: unknown }>(
    `SELECT event_type, event #> '{data,actor}' AS actor FROM uts.audit_events
     WHERE account_id = $1 ORDER BY id`,
    [accountId]
  );
  return result.rows;
}

function importRequest(overrides: Partial<AccountImportRequest> = {}): AccountImportRequest {
  return {
    app_user_id: `oauth/google:${randomUUID()}`,
    primary_email: `${randomBytes(5).toString('hex')}@example.com`,
    status: 'active',
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 0,
    ...overrides,
  };
}

const importAccount = (request: AccountImportRequest, enforceSsoPolicy = false) =>
  subjects.importAccount({ environment, workload, request, rpId: 'localhost', enforceSsoPolicy });

/**
 * Seeds the organization mirror the test's Web stand-in reads: a required policy for `orgId`, its
 * active connections and its verified domains. `version` is the policy's own event version.
 */
async function syncSso(
  orgId: string,
  workosOrg: string,
  connections: string[],
  version: number,
  domains: string[] = []
) {
  authorityFixture.policy(orgId, 'required');
  authorityFixture.disconnect(orgId);
  for (const connection of connections)
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
  authorityFixture.unverifyDomains(orgId);
  for (const domain of domains) authorityFixture.domain(orgId, domain);
  return { outcome: 'applied' as const };
}

describe('credential removal authority', () => {
  function removal(
    subject: string,
    credential: CredentialRemovalRequest['credential'],
    source_version: number,
    operation_id = randomUUID()
  ) {
    return subjects.syncCredentialRemoval({
      environment,
      workload,
      request: {
        operation_id,
        subject,
        credential,
        source_version,
        actor,
        assurance: { kind: 'not_attested' },
      },
    });
  }

  type IdentityRemoval = Extract<CredentialRemovalRequest['credential'], { kind: 'identity' }>;

  function identity(
    provider: IdentityRemoval['provider'],
    provider_subject: string = randomUUID()
  ): IdentityRemoval {
    return { kind: 'identity', provider, provider_subject } as const;
  }

  function imported(
    credential: IdentityRemoval,
    legacy_provider_subject?: string
  ): AccountImportRequest['verified_identities'][number] {
    return {
      provider: credential.provider,
      provider_subject: credential.provider_subject,
      legacy_provider_subject,
      verified_email: credential.provider === 'email' ? credential.provider_subject : null,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    };
  }

  function passkey(): AccountImportRequest['passkeys'][number] {
    return {
      credential_id: randomBytes(32).toString('base64url'),
      public_key: randomBytes(77).toString('base64url'),
      sign_count: 0,
      transports: ['internal'],
      backup_eligible: false,
      backed_up: false,
      aaguid: null,
      name: 'Synthetic passkey',
      user_handle: randomBytes(32).toString('base64url'),
      created_at: '2025-01-02T03:04:05Z',
    };
  }

  async function signInAs(
    request: AccountImportRequest,
    credential: IdentityRemoval,
    client = owner
  ) {
    const result = await signInWithMethod(
      createUtsDb(client),
      {
        environment: 'development',
        network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
        sessionTokenHash: randomBytes(32),
      },
      {
        provider: credential.provider,
        subject: credential.provider_subject,
        email: request.primary_email,
        connectionId: null,
        workosOrganizationId: null,
      },
      'oauth',
      undefined,
      {
        checkedAccountId: request.app_user_id,
        checkedDomain: request.primary_email
          .slice(request.primary_email.lastIndexOf('@') + 1)
          .toLowerCase(),
        required: false,
        liveAuthority: async () => ({ outcome: 'not_found' as const }),
      },
      null,
      null
    );
    return result.outcome;
  }

  it('rejects older snapshots and equal-version snapshots carrying either exact obsolete target', async () => {
    const legacy = identity('linkedin');
    const replacement = identity('linkedin');
    const key = passkey();
    const base = importRequest({ source_version: 3 });
    const id = base.app_user_id;
    const op = randomUUID();
    expect(await removal(id, legacy, 3, op)).toMatchObject({ outcome: 'no_subject' });
    expect(
      await removal(id, { kind: 'passkey', credential_id: key.credential_id }, 3)
    ).toMatchObject({ outcome: 'no_subject' });
    expect(await removal(id, legacy, 3, op)).toMatchObject({ outcome: 'already_applied' });
    await expect(removal(id, replacement, 3, op)).rejects.toMatchObject({ sqlState: '22023' });
    await expect(removal(id, legacy, 4, op)).rejects.toMatchObject({ sqlState: '22023' });
    for (const snapshot of [
      { ...base, source_version: 2 },
      {
        ...base,
        verified_identities: [
          ...base.verified_identities,
          imported(replacement, legacy.provider_subject),
        ],
      },
      { ...base, passkeys: [key] },
    ]) {
      expect(await importAccount(snapshot)).toEqual({ outcome: 'refused', error: 'stale' });
    }
    expect(await importAccount({ ...base, verified_identities: [], source_version: 4 })).toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await accountRow(id)).toBeNull();
    expect(await importAccount(base)).toEqual({ outcome: 'imported' });
    expect(
      await importAccount({
        ...base,
        verified_identities: [imported(replacement, legacy.provider_subject)],
      })
    ).toEqual({ outcome: 'refused', error: 'stale' });
  });

  it('attests already_imported only when the email, identities and passkeys all match', async () => {
    const request = importRequest();
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await importAccount(request)).toEqual({ outcome: 'already_imported' });
    // A replay naming a passkey UTS never imported must not be attested as complete.
    expect(await importAccount({ ...request, passkeys: [passkey()] })).toEqual({
      outcome: 'refused',
      error: 'stale',
    });
    expect(
      await importAccount({ ...request, primary_email: `other-${request.primary_email}` })
    ).toEqual({ outcome: 'refused', error: 'stale' });
    expect(
      await importAccount({
        ...request,
        verified_identities: [
          ...request.verified_identities,
          {
            provider: 'github',
            provider_subject: randomUUID(),
            verified_email: null,
            workos_connection_id: null,
            linked_at: '2025-01-02T03:04:05Z',
          },
        ],
      })
    ).toEqual({ outcome: 'refused', error: 'stale' });
  });

  it('removes the rebound import and its native exact overlap but not unrelated accounts', async () => {
    const legacy = identity('linkedin');
    const rebound = identity('linkedin');
    const retained = identity('google', legacy.provider_subject);
    const replacement = imported(rebound, legacy.provider_subject);
    const request = importRequest({
      verified_identities: [replacement, imported(retained)],
      source_version: 8,
    });
    const id = request.app_user_id;
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await importAccount(request)).toEqual({ outcome: 'already_imported' });
    // The same legacy key can appear as an alias on another account, or as a UTS-added method.
    const unrelated = importRequest({
      verified_identities: [imported(identity('linkedin'), legacy.provider_subject)],
    });
    expect(await importAccount(unrelated)).toEqual({ outcome: 'imported' });
    await owner.query(
      'INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject) VALUES ($1, $2, $3)',
      [id, legacy.provider, legacy.provider_subject]
    );
    await credentials(id);
    const op = randomUUID();
    const lateEmail = await subjects.syncPrimaryEmail({
      environment,
      workload,
      operationId: randomUUID(),
      subject: id,
      actor,
      sourceVersion: 10,
      primaryEmail: `changed-${request.primary_email}`,
    });
    expect(lateEmail.outcome).toBe('applied');
    const originalRemoval = await removal(id, legacy, 9, op);
    expect(originalRemoval).toMatchObject({ outcome: 'applied' });
    if (originalRemoval.outcome !== 'applied') throw new Error('expected a removal');
    expect(kindsOf(originalRemoval.feedEntries)).toContain('subject');
    expect(await statuses(id)).toEqual({
      browser: 'revoked',
      'kilo-cli': 'revoked',
      'kilo-mobile': 'revoked',
      pat: 'revoked',
      family: 'revoked',
    });
    expect(await removal(id, legacy, 9, op)).toEqual({
      outcome: 'already_applied',
      feedEntries: originalRemoval.feedEntries,
    });
    expect(await removal(id, legacy, 8)).toEqual({ outcome: 'already_applied', feedEntries: [] });
    const rows = await owner.query(
      `SELECT provider_subject, added_at FROM uts.sign_in_methods WHERE account_id = $1 ORDER BY provider`,
      [id]
    );
    expect(rows.rows).toEqual([
      { provider_subject: retained.provider_subject, added_at: new Date('2025-01-02T03:04:05Z') },
    ]);
    const other = await owner.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [
      unrelated.app_user_id,
    ]);
    expect(other.rowCount).toBe(1);
    expect(await importAccount(request)).toEqual({ outcome: 'refused', error: 'stale' });
    expect(
      await signInAs({ ...request, primary_email: `changed-${request.primary_email}` }, rebound)
    ).toBe('account_missing');
    expect(await signInAs(request, retained)).toBe('signed_in');
    const notice = await owner.query(
      `SELECT notice.details, audit.event #> '{data,attributes}' AS attributes FROM uts.notices AS notice
       JOIN uts.audit_events AS audit ON audit.event_id = notice.audit_event_id
       WHERE notice.account_id = $1 AND notice.kind = 'sign_in_method_changed'`,
      [id]
    );
    expect(notice.rows).toEqual([
      {
        details: { method: 'linkedin', change: 'removed' },
        attributes: {
          method: 'linkedin',
          operationId: op,
          removed: true,
          requestedBy: actor,
          sourceVersion: 9,
          recoveryRequired: false,
          downgradeAssurance: 'not_attested',
        },
      },
    ]);
  });

  it('matches an imported OpenAI method by the exact Web key carried as its legacy alias', async () => {
    const exact = 'https://auth.openai.com#openai-fixture';
    const stripped = identity('openai', 'openai-fixture');
    const base = importRequest({ source_version: 2 });
    const request = {
      ...base,
      verified_identities: [...base.verified_identities, imported(stripped, exact)],
    };
    const id = request.app_user_id;
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    // Web removes the key it stored. The import stamped that exact key as the method's
    // provenance, so the removal deletes the method.
    expect(await removal(id, identity('openai', exact), 3)).toMatchObject({ outcome: 'applied' });
    expect(
      (
        await owner.query(
          `SELECT provider_subject FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'openai'`,
          [id]
        )
      ).rows
    ).toEqual([]);

    // The normalized UTS subject is a different key and must not delete a method whose exact
    // Web key was the alias.
    const aliasOnly = {
      ...importRequest({ source_version: 2 }),
      verified_identities: [imported(stripped, exact)],
    };
    expect(await importAccount(aliasOnly)).toEqual({ outcome: 'imported' });
    expect(await removal(aliasOnly.app_user_id, stripped, 3)).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    expect(
      (
        await owner.query(
          `SELECT provider_subject FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'openai'`,
          [aliasOnly.app_user_id]
        )
      ).rows
    ).toEqual([{ provider_subject: stripped.provider_subject }]);
  });

  it('preserves credential removal fence provenance as authority advances the version', async () => {
    const method = identity('openai', 'fence-fixture');
    const exact = 'https://auth.openai.com#fence-fixture';
    const request = importRequest({
      verified_identities: [imported(identity('google')), imported(method, exact)],
    });
    const subject = request.app_user_id;
    const gone = identity('openai', exact);
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await removal(subject, gone, 2)).toMatchObject({ outcome: 'applied' });
    const login = await db.connect('uts_app_a');
    for (const change of [
      'effective_ref = NULL',
      "effective_ref = sha256('other'::bytea)",
      'source_version = 1',
    ]) {
      await expect(
        login.query(`UPDATE uts.credential_removal_fences SET ${change} WHERE subject = $1`, [
          subject,
        ])
      ).rejects.toMatchObject({ code: '23514' });
    }
    expect(await removal(subject, gone, 3)).toMatchObject({ outcome: 'already_applied' });
    const saved = await owner.query(
      `SELECT source_version, effective_ref = sha256(convert_to('identity:openai:fence-fixture', 'UTF8')) AS exact
       FROM uts.credential_removal_fences WHERE subject = $1`,
      [subject]
    );
    expect(saved.rows).toEqual([{ source_version: 3n, exact: true }]);

    const absent = randomUUID();
    const removedKey = { kind: 'passkey', credential_id: passkey().credential_id } as const;
    expect(await removal(absent, removedKey, 1)).toMatchObject({ outcome: 'no_subject' });
    for (const value of [null, 'sso']) {
      await expect(
        login.query(
          'UPDATE uts.credential_removal_fences SET legacy_class = $2 WHERE subject = $1',
          [absent, value]
        )
      ).rejects.toMatchObject({ code: '23514' });
    }
    expect(await removal(absent, removedKey, 2)).toMatchObject({ outcome: 'no_subject' });
    expect(
      (
        await owner.query(
          'SELECT source_version, legacy_class FROM uts.credential_removal_fences WHERE subject = $1',
          [absent]
        )
      ).rows
    ).toEqual([{ source_version: 2n, legacy_class: 'passkey' }]);
  });

  it('orders exact passkey removal for imported and native credentials', async () => {
    const key = passkey();
    const request = importRequest({ source_version: 9, passkeys: [key] });
    const id = request.app_user_id;
    const native = randomBytes(32);
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
        backed_up, rp_id, name, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'localhost', 'UTS key', $4, $5)`,
      [id, native, randomBytes(77), randomBytes(32), await insertGatePass(owner, id, 'passkey_add')]
    );
    const login = await db.connect('uts_app_a');
    await expect(
      login.query(
        'DELETE FROM uts.passkey_credentials WHERE account_id = $1 AND credential_id = $2',
        [id, Buffer.from(key.credential_id, 'base64url')]
      )
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      login.query(
        'DELETE FROM uts.passkey_credentials WHERE account_id = $1 AND credential_id = $2',
        [id, native]
      )
    ).rejects.toMatchObject({ code: '23514' });
    const importedKey = { kind: 'passkey', credential_id: key.credential_id } as const;
    const nativeKey = { kind: 'passkey', credential_id: native.toString('base64url') } as const;
    expect(await removal(id, importedKey, 8)).toMatchObject({ outcome: 'already_applied' });
    expect(await removal(id, nativeKey, 8)).toMatchObject({ outcome: 'already_applied' });
    expect(
      (await owner.query('SELECT 1 FROM uts.passkey_credentials WHERE account_id = $1', [id]))
        .rowCount
    ).toBe(2);
    expect(await removal(id, nativeKey, 10)).toMatchObject({ outcome: 'applied' });
    expect(
      (
        await owner.query(
          'SELECT credential_id FROM uts.passkey_credentials WHERE account_id = $1',
          [id]
        )
      ).rows
    ).toEqual([{ credential_id: Buffer.from(key.credential_id, 'base64url') }]);
  });

  it.each([8, 9])(
    'keeps a Google account active when Web removes a passkey UTS never held, snapshot at version %s',
    async sourceVersion => {
      const key = passkey();
      const google = identity('google');
      const request = importRequest({
        verified_identities: [imported(google)],
        source_version: sourceVersion,
      });
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      const id = request.app_user_id;
      await credentials(id);
      const event = { kind: 'passkey', credential_id: key.credential_id } as const;
      const op = randomUUID();
      const answer = await removal(id, event, 8, op);
      expect(answer).toMatchObject({ outcome: 'already_applied' });
      expect(await removal(id, event, 8, op)).toEqual(answer);
      expect(await accountRow(id)).toMatchObject({ status: 'active', blocked_at: null });
      expect(await statuses(id)).toMatchObject({ browser: 'active' });
      expect(await signInAs(request, google)).toBe('signed_in');
    }
  );

  it('removes the last passkey of a Google account without credential recovery', async () => {
    const key = passkey();
    const google = identity('google');
    const request = importRequest({ verified_identities: [imported(google)], passkeys: [key] });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const id = request.app_user_id;
    await credentials(id);
    expect(
      await removal(id, { kind: 'passkey', credential_id: key.credential_id }, 1)
    ).toMatchObject({ outcome: 'applied' });
    expect(
      (await owner.query('SELECT 1 FROM uts.passkey_credentials WHERE account_id = $1', [id]))
        .rowCount
    ).toBe(0);
    expect(await accountRow(id)).toMatchObject({
      status: 'active',
      blocked_at: null,
      revoked_before: expect.any(Date),
    });
    expect(await statuses(id)).toMatchObject({ browser: 'revoked' });
    expect(await signInAs(request, google)).toBe('signed_in');
    const audit = await owner.query(
      `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.credential_removal.synced'`,
      [id]
    );
    expect(audit.rows).toEqual([
      {
        attributes: expect.objectContaining({
          removed: true,
          recoveryRequired: false,
        }),
      },
    ]);
  });

  it('still requires credential recovery when the removed passkey was the only method', async () => {
    const key = passkey();
    const request = importRequest({ verified_identities: [], passkeys: [key] });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const id = request.app_user_id;
    expect(
      await removal(id, { kind: 'passkey', credential_id: key.credential_id }, 1)
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await accountRow(id)).toMatchObject({ status: 'blocked' });
  });

  it('uses qualifying SSO, not just a stored provider label, to preserve strength in either order', async () => {
    const org = randomUUID();
    const domain = `fixture-${randomUUID()}.example.com`;
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    await syncSso(org, workosOrg, [connection], 1, [domain]);
    const removed = identity('workos');
    for (const qualifies of [false, true]) {
      for (const removeFirst of [false, true]) {
        const request = importRequest({
          source_version: 9,
          primary_email: `member-${randomUUID()}@${domain}`,
        });
        const current = imported(identity('workos'));
        request.verified_identities.push({
          ...current,
          workos_connection_id: connection,
          verified_email: qualifies ? `fixture@${domain}` : 'unmatched@example.com',
        });
        request.sso_authority = {
          app_organization_id: org,
          workos_organization_id: workosOrg,
          workos_connection_id: connection,
          role: 'member',
        };
        const id = request.app_user_id;
        if (removeFirst) {
          expect(await removal(id, removed, 8)).toMatchObject({ outcome: 'no_subject' });
          expect(await importAccount(request)).toEqual(
            qualifies
              ? { outcome: 'imported' }
              : { outcome: 'refused', error: 'credential_recovery_required' }
          );
        } else {
          expect(await importAccount(request)).toEqual({ outcome: 'imported' });
          expect(await removal(id, removed, 8)).toMatchObject(
            qualifies
              ? { outcome: 'already_applied' }
              : { outcome: 'refused', error: 'credential_recovery_required' }
          );
        }
      }
    }
  });

  it('counts a mirrored WorkOS method that stores only its WorkOS connection id', async () => {
    const org = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    const domain = `textonly-${randomUUID()}.example.com`;
    await syncSso(org, workosOrg, [connection], 1, [domain]);
    const google = identity('google');
    const email = `person-${randomUUID()}@${domain}`;
    const request = importRequest({
      primary_email: email,
      source_version: 9,
      verified_identities: [
        imported(google),
        {
          ...imported(identity('workos')),
          workos_connection_id: connection,
          verified_email: email,
        },
      ],
      sso_authority: {
        app_organization_id: org,
        workos_organization_id: workosOrg,
        workos_connection_id: connection,
        role: 'member',
      },
    });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await removal(request.app_user_id, google, 10)).toMatchObject({ outcome: 'applied' });
    expect(await accountRow(request.app_user_id)).toMatchObject({ status: 'active' });
  });

  it('does not count an inactive mirrored WorkOS connection as live SSO', async () => {
    const org = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    authorityFixture.connection(org, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    const google = identity('google');
    const domain = `inactive-${randomUUID()}.example.com`;
    authorityFixture.domain(org, domain);
    const email = `person@${domain}`;
    const request = importRequest({
      primary_email: email,
      source_version: 9,
      verified_identities: [
        imported(google),
        {
          ...imported(identity('workos')),
          workos_connection_id: connection,
          verified_email: email,
        },
      ],
      sso_authority: {
        app_organization_id: org,
        workos_organization_id: workosOrg,
        workos_connection_id: connection,
        role: 'member',
      },
    });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    authorityFixture.connectionStatus(connection, 'inactive');
    // The live authority serves no active connection for the organization, so the method proves
    // nothing and the removal leaves the account without a usable way back in.
    expect(
      await subjects.syncCredentialRemoval({
        environment,
        workload,
        request: {
          operation_id: randomUUID(),
          subject: request.app_user_id,
          credential: google,
          source_version: 10,
          actor,
          assurance: { kind: 'not_attested' },
        },
      })
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await accountRow(request.app_user_id)).toMatchObject({ status: 'blocked' });
  });

  it('counts an unmirrored WorkOS method only when the live authority serves its mailbox domain', async () => {
    const authorityStore = (
      answer: (
        input: UtsSsoResolveRequest
      ) => UtsSsoResolveResponse | Promise<UtsSsoResolveResponse>
    ) => {
      const asked: UtsSsoResolveRequest[] = [];
      return {
        asked,
        store: identityStoreSubjects(new IdentityStore(app), undefined, undefined, false, {
          sso: async input => {
            asked.push(input);
            return await answer(input);
          },
        }),
      };
    };
    const serving = (connection: string, domains: string[]): UtsSsoResolveResponse => ({
      outcome: 'ok',
      appOrganizationId: randomUUID(),
      orgName: 'Organization fixture',
      workosOrganizationId: `org_${randomUUID()}`,
      workosConnectionIds: [connection],
      workosConnectionId: connection,
      verifiedDomains: domains,
      enforcement: 'off',
    });
    const removeWith = (
      store: SubjectStore,
      subject: string,
      credential: CredentialRemovalRequest['credential'],
      source_version: number
    ) =>
      store.syncCredentialRemoval({
        environment,
        workload,
        request: {
          operation_id: randomUUID(),
          subject,
          credential,
          source_version,
          actor,
          assurance: { kind: 'not_attested' },
        },
      });
    const unmirroredAccount = async (connection: string, withPasskey = false) => {
      const google = identity('google');
      const key = passkey();
      const request = importRequest({
        primary_email: `${randomBytes(5).toString('hex')}@example.com`,
        source_version: 9,
        verified_identities: [imported(google)],
        ...(withPasskey ? { passkeys: [key] } : {}),
      });
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      await owner.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
         VALUES ($1, 'workos', $2, $3)`,
        [request.app_user_id, randomUUID(), connection]
      );
      return { subject: request.app_user_id, google, key };
    };

    // An organization that does not require SSO still serves its active connection by its own id.
    const served = `conn_${randomUUID()}`;
    const kept = await unmirroredAccount(served);
    const off = authorityStore(() => serving(served, ['example.com']));
    expect(await removeWith(off.store, kept.subject, kept.google, 10)).toMatchObject({
      outcome: 'applied',
    });
    expect(off.asked).toEqual([
      { kind: 'connection', workosConnectionId: served },
      { kind: 'domain', domain: 'example.com' },
    ]);
    expect(await accountRow(kept.subject)).toMatchObject({ status: 'active' });

    // A connection whose verified set does not name the mailbox's domain proves nothing about it.
    const other = await unmirroredAccount(served);
    const mismatch = authorityStore(() => serving(served, ['other.example']));
    expect(await removeWith(mismatch.store, other.subject, other.google, 10)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await accountRow(other.subject)).toMatchObject({ status: 'blocked' });

    // A failed read never decides when a local method already keeps the account usable.
    const local = await unmirroredAccount(served, true);
    const retried = authorityStore(input =>
      input.kind === 'domain' ? { outcome: 'not_found' } : { outcome: 'retry' }
    );
    expect(await removeWith(retried.store, local.subject, local.google, 10)).toMatchObject({
      outcome: 'applied',
    });
    expect(await accountRow(local.subject)).toMatchObject({ status: 'active' });

    // Without a local method the same failed read is a retry, never a guess in either direction.
    const alone = await unmirroredAccount(served);
    const unavailable = authorityStore(input =>
      input.kind === 'domain' ? { outcome: 'not_found' } : { outcome: 'retry' }
    );
    await expect(
      removeWith(unavailable.store, alone.subject, alone.google, 10)
    ).rejects.toMatchObject({ sqlState: '40001' });

    // Removing one WorkOS method while the other's live read fails, on a domain that does not
    // require SSO: the local method keeps the account usable, so the failed read cannot change
    // the outcome and the removal applies without a retry or credential recovery.
    const twin = await unmirroredAccount(served);
    const otherConnection = `conn_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
       VALUES ($1, 'workos', $2, $3)`,
      [twin.subject, randomUUID(), otherConnection]
    );
    const removed = await owner.query<{ provider_subject: string }>(
      `SELECT provider_subject FROM uts.sign_in_methods
        WHERE account_id = $1 AND provider = 'workos' AND workos_connection_id = $2`,
      [twin.subject, served]
    );
    const flaky = authorityStore(input =>
      input.kind === 'domain'
        ? { outcome: 'not_found' }
        : input.kind === 'connection' && input.workosConnectionId === otherConnection
          ? { outcome: 'retry' }
          : serving(served, ['example.com'])
    );
    expect(
      await removeWith(
        flaky.store,
        twin.subject,
        identity('workos', removed.rows[0]?.provider_subject),
        10
      )
    ).toMatchObject({ outcome: 'applied' });
    expect(await accountRow(twin.subject)).toMatchObject({ status: 'active', blocked_at: null });

    const active = await unmirroredAccount(served, true);
    const policyUnavailable = authorityStore(input =>
      input.kind === 'domain' ? { outcome: 'retry' } : serving(served, ['example.com'])
    );
    await expect(
      removeWith(policyUnavailable.store, active.subject, active.google, 10)
    ).rejects.toMatchObject({ sqlState: '40001' });
    expect(await accountRow(active.subject)).toMatchObject({ status: 'active', blocked_at: null });
    const keptCredential = await owner.query(
      `SELECT 1 FROM uts.sign_in_methods
       WHERE account_id = $1 AND provider = 'google' AND provider_subject = $2`,
      [active.subject, active.google.provider_subject]
    );
    expect(keptCredential.rowCount).toBe(1);

    // The same outage on an account already in credential recovery decides nothing: the
    // terminal refused outcome stands without a useless retry.
    const recovering = await unmirroredAccount(served);
    const recoveringOther = `conn_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
       VALUES ($1, 'workos', $2, $3)`,
      [recovering.subject, randomUUID(), recoveringOther]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [recovering.subject]
    );
    const removedRecovering = await owner.query<{ provider_subject: string }>(
      `SELECT provider_subject FROM uts.sign_in_methods
        WHERE account_id = $1 AND provider = 'workos' AND workos_connection_id = $2`,
      [recovering.subject, served]
    );
    const flakyRecovering = authorityStore(input =>
      input.kind === 'domain'
        ? { outcome: 'retry' }
        : input.kind === 'connection' && input.workosConnectionId === recoveringOther
          ? { outcome: 'retry' }
          : serving(served, ['example.com'])
    );
    expect(
      await removeWith(
        flakyRecovering.store,
        recovering.subject,
        identity('workos', removedRecovering.rows[0]?.provider_subject),
        10
      )
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(
      (
        await owner.query(
          `SELECT 1 FROM uts.sign_in_methods
         WHERE account_id = $1 AND provider = 'workos' AND workos_connection_id = $2`,
          [recovering.subject, served]
        )
      ).rowCount
    ).toBe(0);
  });

  it('keeps an unmirrored WorkOS method for the domain it was linked for', async () => {
    const google = identity('google');
    const request = importRequest({
      primary_email: `${randomBytes(5).toString('hex')}@personal.example`,
      source_version: 9,
      verified_identities: [imported(google)],
    });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const connection = `conn_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods
         (account_id, provider, provider_subject, verified_email, workos_connection_id)
       VALUES ($1, 'workos', $2, $3, $4)`,
      [request.app_user_id, randomUUID(), 'member@corp.example', connection]
    );
    const asked: UtsSsoResolveRequest[] = [];
    const store = identityStoreSubjects(new IdentityStore(app), undefined, undefined, false, {
      sso: async input => {
        asked.push(input);
        return {
          outcome: 'ok',
          appOrganizationId: randomUUID(),
          orgName: 'Organization fixture',
          workosOrganizationId: `org_${randomUUID()}`,
          workosConnectionIds: [connection],
          workosConnectionId: connection,
          verifiedDomains: ['corp.example'],
          enforcement: 'off',
        };
      },
    });
    // The mailbox moved to personal.example, but the method's own address still names the
    // organization's verified domain, so the connection keeps its authority.
    expect(
      await store.syncCredentialRemoval({
        environment,
        workload,
        request: {
          operation_id: randomUUID(),
          subject: request.app_user_id,
          credential: google,
          source_version: 10,
          actor,
          assurance: { kind: 'not_attested' },
        },
      })
    ).toMatchObject({ outcome: 'applied' });
    expect(asked).toEqual([
      { kind: 'connection', workosConnectionId: connection },
      { kind: 'domain', domain: 'personal.example' },
    ]);
    expect(await accountRow(request.app_user_id)).toMatchObject({ status: 'active' });
  });

  it.each([false, true])(
    'uses the current required-domain policy for a late passkey removal (qualified WorkOS: %s)',
    async qualifies => {
      const org = randomUUID();
      const connection = `conn_${randomUUID()}`;
      const workosOrg = `org_${randomUUID()}`;
      const domain = `required-${randomUUID()}.example.com`;
      await syncSso(org, workosOrg, [connection], 1, qualifies ? [domain] : []);
      const prior = passkey();
      const replacement = passkey();
      const request = importRequest({
        passkeys: [replacement],
        source_version: 9,
        primary_email: `person@${domain}`,
      });
      if (qualifies) {
        request.verified_identities.push({
          ...imported(identity('workos')),
          workos_connection_id: connection,
          verified_email: request.primary_email,
        });
        request.sso_authority = {
          app_organization_id: org,
          workos_organization_id: workosOrg,
          workos_connection_id: connection,
          role: 'member',
        };
      }
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      await credentials(request.app_user_id);
      await syncSso(org, workosOrg, [connection], 2, [domain]);
      const answer = await removal(
        request.app_user_id,
        { kind: 'passkey', credential_id: prior.credential_id },
        8
      );
      expect(answer).toMatchObject(
        qualifies
          ? { outcome: 'already_applied', feedEntries: [] }
          : {
              outcome: 'refused',
              error: 'credential_recovery_required',
              feedEntries: expect.arrayContaining([
                expect.objectContaining({ kind: 'subject', id: request.app_user_id }),
              ]),
            }
      );
      const keys = await owner.query(
        'SELECT credential_id FROM uts.passkey_credentials WHERE account_id = $1',
        [request.app_user_id]
      );
      expect(keys.rows).toEqual([
        { credential_id: Buffer.from(replacement.credential_id, 'base64url') },
      ]);
      expect(await accountRow(request.app_user_id)).toMatchObject({
        status: qualifies ? 'active' : 'blocked',
      });
    }
  );

  it('does not silently downgrade the SSO requirement when the last SSO method is removed', async () => {
    const org = randomUUID();
    const conn = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    const domain = `required-${randomUUID()}.example.com`;
    expect(await syncSso(org, workosOrg, [conn], 1, [domain])).toMatchObject({
      outcome: 'applied',
    });
    const workos = identity('workos');
    const withSso = importRequest({
      primary_email: `member@${domain}`,
      verified_identities: [
        imported(identity('google')),
        { ...imported(workos), workos_connection_id: conn },
      ],
      sso_authority: {
        app_organization_id: org,
        workos_organization_id: workosOrg,
        workos_connection_id: conn,
        role: 'member',
      },
    });
    expect(await importAccount(withSso)).toEqual({ outcome: 'imported' });
    expect(await removal(withSso.app_user_id, workos, 1)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await accountRow(withSso.app_user_id)).toMatchObject({ status: 'blocked' });
    const audit = await owner.query(
      `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.credential_removal.synced'`,
      [withSso.app_user_id]
    );
    expect(audit.rows).toEqual([
      {
        attributes: expect.objectContaining({
          strongestClassLost: 'sso',
          downgradeAssurance: 'not_attested',
        }),
      },
    ]);
  });

  it('settles SSO and passkey removals the same in either order when SSO is optional', async () => {
    const org = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    const domain = `optional-${randomUUID()}.example.com`;
    authorityFixture.policy(org, 'optional');
    authorityFixture.connection(org, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    authorityFixture.domain(org, domain);
    const enroll = (passkeys: AccountImportRequest['passkeys']) => {
      const google = identity('google');
      const workos = identity('workos');
      const request = importRequest({
        primary_email: `member-${randomUUID()}@${domain}`,
        verified_identities: [
          imported(google),
          {
            ...imported(workos),
            workos_connection_id: connection,
            verified_email: `member@${domain}`,
          },
        ],
        sso_authority: {
          app_organization_id: org,
          workos_organization_id: workosOrg,
          workos_connection_id: connection,
          role: 'member',
        },
        passkeys,
      });
      return { request, google, workos };
    };
    const key = passkey();
    const ssoFirst = enroll([key]);
    const firstKey = passkey();
    const passkeyFirst = enroll([firstKey]);
    const ssoOnly = enroll([]);
    const accounts = [ssoFirst, passkeyFirst, ssoOnly];
    for (const { request } of accounts)
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await removal(ssoFirst.request.app_user_id, ssoFirst.workos, 1)).toMatchObject({
      outcome: 'applied',
    });
    expect(
      await removal(
        ssoFirst.request.app_user_id,
        { kind: 'passkey', credential_id: key.credential_id },
        2
      )
    ).toMatchObject({ outcome: 'applied' });
    expect(
      await removal(
        passkeyFirst.request.app_user_id,
        { kind: 'passkey', credential_id: firstKey.credential_id },
        1
      )
    ).toMatchObject({ outcome: 'applied' });
    expect(await removal(passkeyFirst.request.app_user_id, passkeyFirst.workos, 2)).toMatchObject({
      outcome: 'applied',
    });
    expect(await removal(ssoOnly.request.app_user_id, ssoOnly.workos, 1)).toMatchObject({
      outcome: 'applied',
    });
    for (const { request, google } of accounts) {
      expect(await accountRow(request.app_user_id)).toMatchObject({
        status: 'active',
        blocked_at: null,
      });
      expect(await signInAs(request, google)).toBe('signed_in');
    }
    const audit = await owner.query<{ attributes: Record<string, unknown> }>(
      `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
       WHERE account_id = ANY($1) AND event_type = 'ai.kilo.uts.credential_removal.synced'`,
      [accounts.map(({ request }) => request.app_user_id)]
    );
    expect(audit.rows).toHaveLength(5);
    for (const row of audit.rows) {
      expect(row.attributes).toMatchObject({ removed: true, recoveryRequired: false });
      expect(row.attributes).not.toHaveProperty('strongestClassLost');
    }
  });

  it('retires unredeemed email approvals and email-origin third-party refresh', async () => {
    const request = importRequest();
    const email = identity('email', request.primary_email);
    request.verified_identities.push(imported(email));
    const subject = request.app_user_id;
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const emailCode = await approvedDeviceCode(subject, 'email_code');
    const oauthCode = await approvedDeviceCode(subject);
    const clientId = await activeConsent(subject);
    const family = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
       SELECT consent.account_id, consent.client_id, consent.id, '{uts:probe.read}', now(), '{email_code}', now() + interval '1 day'
       FROM uts.third_party_consents AS consent WHERE consent.account_id = $1 AND consent.client_id = $2 RETURNING id`,
      [subject, clientId]
    );
    const tokenHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.third_party_refresh_tokens (family_id, token_hash, idle_expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [family.rows[0].id, tokenHash]
    );
    const refresh = (current: Uint8Array, next: Uint8Array) =>
      grants.refreshThirdParty({
        environment,
        clientId,
        tokenHash: current,
        newTokenHash: next,
        scopes: null,
        resources: null,
      });
    const rotated = randomBytes(32);
    expect((await refresh(tokenHash, rotated)).outcome).toBe('issued');
    const move = {
      environment,
      workload,
      actor,
      operationId: randomUUID(),
      subject,
      primaryEmail: `new-${request.primary_email}`,
      sourceVersion: 2,
    } as const;
    const applied = await subjects.syncPrimaryEmail(move);
    expect(applied).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'third_party_family', id: family.rows[0].id }),
      ]),
    });
    expect(await subjects.syncPrimaryEmail({ ...move })).toEqual({
      ...applied,
      outcome: 'already_applied',
    });
    expect((await deviceExchange(emailCode)).outcome).toBe('access_denied');
    expect((await deviceExchange(oauthCode)).outcome).toBe('issued');
    expect((await refresh(rotated, randomBytes(32))).outcome).toBe('invalid_grant');
    expect(await removal(subject, email, 1)).toMatchObject({ outcome: 'already_applied' });
    expect(await accountRow(subject)).toMatchObject({ status: 'active', revoked_before: null });
  });

  it.each([true, false])(
    'retires email-origin sessions before a later removal (retains another method: %s)',
    async retains => {
      const request = importRequest();
      const email = identity('email', request.primary_email);
      const subject = request.app_user_id;
      request.verified_identities = retains
        ? [...request.verified_identities, imported(email)]
        : [imported(email)];
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      const session = await owner.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{email_code}', now() + interval '1 day', now() + interval '2 days') RETURNING id`,
        [subject, randomBytes(32)]
      );
      if (retains)
        expect(
          await signInAs(
            request,
            identity('google', request.verified_identities[0].provider_subject)
          )
        ).toBe('signed_in');
      const device = await owner.query<{ id: string }>(
        `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
         VALUES ($1, 'desktop', 'test device', 'linux', now(), '{email_code}') RETURNING id`,
        [subject]
      );
      const tokenHash = randomBytes(32);
      const jkt = randomBytes(32);
      const grantId = randomUUID();
      await owner.query(
        `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class, token_hash,
          dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
         VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, '{uts:pats.manage}', now() + interval '1 day', now() + interval '2 days')`,
        [grantId, subject, device.rows[0].id, tokenHash, jkt]
      );
      const refresh = () =>
        grants.refreshFirstParty({
          environment,
          grantId,
          clientId: 'kilo-cli',
          tokenHash,
          proof: proofOf(jkt),
          scopes: null,
          resources: null,
        });
      expect((await refresh()).outcome).toBe('issued');
      const sync = {
        environment,
        workload,
        actor,
        operationId: randomUUID(),
        subject,
        primaryEmail: `new-${request.primary_email}`,
        sourceVersion: 2,
      } as const;
      const answer = await subjects.syncPrimaryEmail(sync);
      expect(answer).toMatchObject(
        retains
          ? { outcome: 'applied' }
          : { outcome: 'refused', error: 'credential_recovery_required' }
      );
      if (answer.outcome === 'retry_later') throw new Error('expected committed mailbox move');
      expect(answer.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'session', id: session.rows[0].id })
      );
      expect(answer.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'grant', id: grantId })
      );
      expect((await refresh()).outcome).toBe('invalid_grant');
      expect(await subjects.syncPrimaryEmail(sync)).toEqual({
        ...answer,
        outcome: retains ? 'already_applied' : 'refused',
      });
      expect(await removal(subject, email, 1)).toMatchObject({
        outcome: retains ? 'already_applied' : 'refused',
      });
      expect((await refresh()).outcome).toBe('invalid_grant');
      expect(
        (
          await owner.query('SELECT status::text FROM uts.device_sessions WHERE id = $1', [
            device.rows[0].id,
          ])
        ).rows
      ).toEqual([{ status: 'revoked' }]);
      expect(
        (
          await owner.query(
            `SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'email'`,
            [subject]
          )
        ).rowCount
      ).toBe(0);
      const rows = await owner.query(
        'SELECT status::text FROM uts.browser_sessions WHERE account_id = $1 ORDER BY status',
        [subject]
      );
      expect(rows.rows).toEqual(
        retains ? [{ status: 'active' }, { status: 'revoked' }] : [{ status: 'revoked' }]
      );
      expect(await accountRow(subject)).toMatchObject({ status: retains ? 'active' : 'blocked' });
    }
  );

  it('contains the last-method case even after an access unblock, and deletion stays terminal', async () => {
    const method = identity('google');
    const request = importRequest({ verified_identities: [imported(method)], source_version: 7 });
    const id = request.app_user_id;
    const op = randomUUID();
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const refused = await removal(id, method, 8, op);
    expect(refused).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await removal(id, method, 8, op)).toEqual(refused);
    expect(await accountRow(id)).toMatchObject({
      status: 'blocked',
      revoked_before: expect.any(Date),
    });
    expect(await operation('unblock', id, 'access_unblock', 90)).toEqual({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signInAs(request, identity('google'))).toBe('account_missing');
    expect(await operation('revoke', id, 'account_deleted', 91)).toMatchObject({
      outcome: 'applied',
    });
    expect(await removal(id, method, 92)).toMatchObject({ outcome: 'no_subject' });
    expect(
      (await owner.query('SELECT 1 FROM uts.credential_removal_fences WHERE subject = $1', [id]))
        .rowCount
    ).toBe(0);
    expect(await importAccount({ ...request, source_version: 93 })).toEqual({
      outcome: 'refused',
      error: 'deleted',
    });
  });

  it('removes the exact credential and contains recovery on an older import', async () => {
    const method = identity('google');
    const request = importRequest({ verified_identities: [imported(method)] });
    const id = request.app_user_id;
    await importAccountRows(
      createUtsDb(owner),
      {
        environment,
        workload,
        request: {
          app_user_id: id,
          primary_email: request.primary_email,
          status: 'active',
          verified_identities: request.verified_identities,
          sso_authority: null,
          passkeys: [],
          source_version: 0,
        },
        rpId: 'localhost',
      },
      false,
      {
        required: await requiredSsoOrganization(authorityFixture.sso, request.primary_email),
        authority: null,
      }
    );
    expect(await removal(id, method, 1)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await accountRow(id)).toMatchObject({ status: 'blocked' });
    expect(
      (
        await owner.query(
          'SELECT provider_subject FROM uts.sign_in_methods WHERE account_id = $1',
          [id]
        )
      ).rows
    ).toEqual([]);
  });

  it.each([true, false])(
    'flags bot keys when credential removal retains another OAuth method: %s',
    async keepMethod => {
      const method = identity('google');
      const request = importRequest({
        verified_identities: [
          imported(method),
          ...(keepMethod ? [imported(identity('github'))] : []),
        ],
      });
      const subject = request.app_user_id;
      expect(await importAccount(request)).toMatchObject({ outcome: 'imported' });
      const key = await insertBotKey(owner, subject);

      expect(await removal(subject, method, 1)).toMatchObject(
        keepMethod
          ? { outcome: 'applied' }
          : { outcome: 'refused', error: 'credential_recovery_required' }
      );
      expect(
        (await owner.query('SELECT status FROM uts.org_bot_keys WHERE id = $1', [key])).rows
      ).toEqual([{ status: 'flagged' }]);
      expect(
        (
          await owner.query(
            `SELECT event #>> '{data,attributes,reason}' AS reason FROM uts.audit_events
             WHERE account_id = $1 AND event_type = 'ai.kilo.uts.bot_key.flagged'
               AND event #>> '{data,attributes,botKeyId}' = $2`,
            [subject, key]
          )
        ).rows
      ).toEqual([{ reason: 'credential_change' }]);
    }
  );
});

describe('uts.import_account', () => {
  it('keeps the app user id, the identities, the passkeys and the SSO tie, once', async () => {
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    const domain = `member-${randomUUID()}.example.com`;
    expect((await syncSso(orgId, workosOrg, [connection], 1, [domain])).outcome).toBe('applied');
    const handle = randomBytes(32).toString('base64url');
    const request = importRequest({
      primary_email: `member@${domain}`,
      verified_identities: [
        {
          provider: 'github',
          provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2024-05-06T07:08:09Z',
        },
        {
          provider: 'workos',
          provider_subject: `prof_${randomUUID()}`,
          verified_email: `member@${domain}`,
          workos_connection_id: connection,
          linked_at: '2025-05-06T07:08:09Z',
        },
      ],
      sso_authority: {
        app_organization_id: orgId,
        workos_organization_id: workosOrg,
        workos_connection_id: connection,
        role: 'member',
      },
      passkeys: [
        {
          credential_id: randomBytes(32).toString('base64url'),
          public_key: randomBytes(77).toString('base64url'),
          sign_count: 7,
          transports: ['internal', 'hybrid'],
          backup_eligible: true,
          backed_up: true,
          aaguid: null,
          name: 'Laptop',
          user_handle: handle,
          created_at: '2025-07-01T00:00:00Z',
        },
      ],
      source_version: 12,
    });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await importAccount(request)).toEqual({ outcome: 'already_imported' });

    const account = await accountRow(request.app_user_id);
    expect(account).toMatchObject({
      status: 'active',
      status_version: 12n,
      email_version: 12n,
      revoked_before: null,
    });
    const methods = await owner.query<{ provider: string; added_at: Date; sso: boolean }>(
      `SELECT provider::text, added_at, workos_connection_id IS NOT NULL AS sso FROM uts.sign_in_methods
       WHERE account_id = $1 ORDER BY provider`,
      [request.app_user_id]
    );
    expect(methods.rows).toEqual([
      { provider: 'github', added_at: new Date('2024-05-06T07:08:09Z'), sso: false },
      { provider: 'workos', added_at: new Date('2025-05-06T07:08:09Z'), sso: true },
    ]);
    const passkeys = await owner.query<{
      handle: string;
      gate: string | null;
      rp_id: string;
      aaguid: string | null;
    }>(
      `SELECT encode(user_handle, 'base64') AS handle, gate_pass_id AS gate, rp_id, aaguid
       FROM uts.passkey_credentials WHERE account_id = $1`,
      [request.app_user_id]
    );
    expect(passkeys.rows).toEqual([
      {
        handle: Buffer.from(handle, 'base64url').toString('base64'),
        gate: null,
        rp_id: 'localhost',
        aaguid: null,
      },
    ]);
    const audit = await auditTypes(request.app_user_id);
    expect(audit).toEqual([
      { event_type: 'ai.kilo.uts.account.imported', actor: { kind: 'workload', id: 'web' } },
    ]);
  });

  it('waits for the SSO sync, and refuses a tie the sync does not hold, writing nothing', async () => {
    const connection = `conn_${randomUUID()}`;
    const orgId = randomUUID();
    const tie = {
      app_organization_id: orgId,
      workos_organization_id: 'org_a',
      workos_connection_id: connection,
      role: 'member' as const,
    };
    const request = importRequest({ sso_authority: tie });
    expect(await importAccount(request)).toEqual({
      outcome: 'retry_later',
      error: 'sso_connection_unknown',
    });
    await syncSso(orgId, 'org_b', [connection], 1);
    expect(await importAccount(request)).toEqual({
      outcome: 'refused',
      error: 'sso_authority_mismatch',
    });
    expect(await accountRow(request.app_user_id)).toBeNull();
  });

  it('refuses an identity, an address or a passkey another account holds', async () => {
    const first = importRequest({
      passkeys: [
        {
          credential_id: randomBytes(32).toString('base64url'),
          public_key: randomBytes(77).toString('base64url'),
          sign_count: 0,
          transports: [],
          backup_eligible: false,
          backed_up: false,
          aaguid: randomUUID(),
          name: 'Key',
          user_handle: randomBytes(32).toString('base64url'),
          created_at: '2025-07-01T00:00:00Z',
        },
      ],
    });
    expect((await importAccount(first)).outcome).toBe('imported');
    expect(
      await importAccount(importRequest({ verified_identities: first.verified_identities }))
    ).toEqual({ outcome: 'refused', error: 'identity_taken' });
    expect(await importAccount(importRequest({ primary_email: first.primary_email }))).toEqual({
      outcome: 'refused',
      error: 'email_taken',
    });
    expect(await importAccount(importRequest({ passkeys: first.passkeys }))).toEqual({
      outcome: 'refused',
      error: 'passkey_taken',
    });
  });

  it('refuses a uts_ id, which only UTS sign-in creates', async () => {
    const request = importRequest({ app_user_id: `uts_${'a'.repeat(26)}` });
    await expect(importAccount(request)).rejects.toMatchObject({ sqlState: '22023' });
  });
});

describe('tombstones and source versions', () => {
  it('imports a subject blocked before its import as blocked, with revoked_before', async () => {
    const request = importRequest({ source_version: 3 });
    expect(await operation('revoke', request.app_user_id, 'access_block', 3)).toEqual({
      outcome: 'no_subject',
      feedEntries: [],
    });
    const tombstone = await owner.query<{ created_at: Date }>(
      'SELECT created_at FROM uts.subject_tombstones WHERE subject = $1',
      [request.app_user_id]
    );
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const account = await accountRow(request.app_user_id);
    expect(account).toMatchObject({
      status: 'blocked',
      blocked_at: tombstone.rows[0].created_at,
      revoked_before: tombstone.rows[0].created_at,
      status_version: 3n,
    });
    const left = await owner.query('SELECT 1 FROM uts.subject_tombstones WHERE subject = $1', [
      request.app_user_id,
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('imports a subject blocked and unblocked before its import as active', async () => {
    const request = importRequest({ source_version: 5 });
    await operation('revoke', request.app_user_id, 'access_block', 4);
    await operation('unblock', request.app_user_id, 'access_unblock', 5);
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    expect(await accountRow(request.app_user_id)).toMatchObject({ status: 'active' });
  });

  it('refuses an import older than an operation that reached UTS first', async () => {
    const request = importRequest({ source_version: 6 });
    await operation('end-browser-sessions', request.app_user_id, 'staff_signout', 7);
    expect(await importAccount(request)).toEqual({ outcome: 'refused', error: 'stale' });
    expect(await importAccount({ ...request, source_version: 7 })).toEqual({
      outcome: 'imported',
    });
  });

  it('refuses a deleted subject for good, after its operation id is gone too', async () => {
    const request = importRequest({ source_version: 1 });
    const deletion = randomUUID();
    expect(await operation('revoke', request.app_user_id, 'account_deleted', 2, deletion)).toEqual({
      outcome: 'no_subject',
      feedEntries: [],
    });
    await owner.query(
      "UPDATE uts.subject_operations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE operation_id = $1",
      [deletion]
    );
    const maintained = { rows: await maintainSubjectOperationRows(createUtsDb(app)) };
    expect(maintained.rows[0]).toMatchObject({ kind: 'subject_operations' });
    expect(maintained.rows[0].deleted).toBeGreaterThanOrEqual(1);
    expect(await importAccount({ ...request, source_version: 99 })).toEqual({
      outcome: 'refused',
      error: 'deleted',
    });
    expect(await operation('unblock', request.app_user_id, 'access_unblock', 100)).toEqual({
      outcome: 'refused',
      error: 'account_deleted',
    });
    expect((await operation('revoke', request.app_user_id, 'account_deleted', 100)).outcome).toBe(
      'already_applied'
    );
  });

  it('refuses a generic account-deleted revoke for reserved uts_* and bot-* subjects (FIX-24)', async () => {
    for (const subject of [`uts_reserved_${randomUUID()}`, `bot-reserved-${randomUUID()}`]) {
      await expect(operation('revoke', subject, 'account_deleted', 1)).rejects.toMatchObject({
        failure: 'permanent',
        sqlState: '22023',
      });
      expect(
        (await owner.query('SELECT id FROM uts.accounts WHERE id = $1', [subject])).rows
      ).toEqual([]);
      expect(
        (
          await owner.query('SELECT subject FROM uts.subject_tombstones WHERE subject = $1', [
            subject,
          ])
        ).rows
      ).toEqual([]);
    }
  });
});

describe('uts.apply_subject_operation', () => {
  it('blocks: everything revoked, the account blocked, every entry for the feed', async () => {
    const accountId = await insertAccount(owner);
    const held = await credentials(accountId);
    const operationId = randomUUID();
    const blocked = await operation('revoke', accountId, 'access_block', 1, operationId);
    if (blocked.outcome !== 'applied') throw new Error(`block answered ${blocked.outcome}`);
    const ids = (kind: FeedEntry['kind']) =>
      blocked.feedEntries
        .filter(entry => entry.kind === kind)
        .map(entry => entry.id)
        .sort();
    expect(ids('subject')).toEqual([accountId]);
    expect(ids('blocked_account')).toEqual([accountId]);
    expect(ids('grant')).toEqual([held.cli, held.mobile].sort());
    expect(ids('pat')).toEqual([held.pat]);
    expect(ids('third_party_family')).toEqual([held.family]);
    // The fixture's gate passes sit on two more browser sessions, which end too.
    expect(ids('session')).toContain(held.browser);
    expect(ids('session')).toHaveLength(3);
    const subject = blocked.feedEntries.find(entry => entry.kind === 'subject');
    expect(subject?.expiresAt).toBe((subject?.revokedAt ?? 0) + 70 * 60_000);
    expect(await statuses(accountId)).toEqual({
      browser: 'revoked',
      'kilo-cli': 'revoked',
      'kilo-mobile': 'revoked',
      pat: 'revoked',
      family: 'revoked',
    });
    expect(await accountRow(accountId)).toMatchObject({ status: 'blocked', status_version: 1n });
    expect((await auditTypes(accountId)).at(-1)).toEqual({
      event_type: 'ai.kilo.uts.subject.revoked',
      actor: { kind: 'workload', id: 'web' },
    });

    // The same operation id hands the same entries to the feed again; a new id finds the block.
    expect(await operation('revoke', accountId, 'access_block', 1, operationId)).toEqual({
      outcome: 'already_applied',
      feedEntries: blocked.feedEntries,
    });
    expect(await operation('revoke', accountId, 'access_block', 2)).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    // An operation id names one operation of one subject.
    await expect(
      operation('end-browser-sessions', accountId, 'staff_signout', 3, operationId)
    ).rejects.toMatchObject({ sqlState: '22023' });
    // A revocation is terminal: nothing moves a revoked row back.
    for (const table of [
      'browser_sessions',
      'refresh_grants',
      'personal_access_tokens',
      'third_party_grant_families',
    ]) {
      expect(
        await sqlStateOf(() =>
          owner.query(`UPDATE uts.${table} SET status = 'active' WHERE account_id = $1`, [
            accountId,
          ])
        )
      ).toBe('23514');
    }
  });

  it('refuses an unblock under 60 seconds, then unblocks without restoring a grant', async () => {
    const accountId = await insertAccount(owner);
    await credentials(accountId);
    await operation('revoke', accountId, 'access_block', 1);
    const early = await operation('unblock', accountId, 'access_unblock', 2);
    if (early.outcome !== 'retry_later') throw new Error(`early unblock answered ${early.outcome}`);
    expect(early.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(early.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await accountRow(accountId)).toMatchObject({ status: 'blocked' });

    await owner.query(
      "UPDATE uts.accounts SET blocked_at = now() - interval '61 seconds' WHERE id = $1",
      [accountId]
    );
    const unblocked = await operation('unblock', accountId, 'access_unblock', 2);
    if (unblocked.outcome !== 'applied') throw new Error(`unblock answered ${unblocked.outcome}`);
    expect(kindsOf(unblocked.feedEntries)).toEqual(['blocked_account', 'unblocked_account']);
    const [block, unblock] = ['blocked_account', 'unblocked_account'].map(kind =>
      unblocked.feedEntries.find(entry => entry.kind === kind)
    );
    expect(block?.revokedAt).toBe(unblock?.revokedAt);
    expect((unblock?.expiresAt ?? 0) - (block?.expiresAt ?? 0)).toBe(10 * 60_000);
    expect(await accountRow(accountId)).toMatchObject({ status: 'active', blocked_at: null });
    expect(Object.values(await statuses(accountId)).every(status => status === 'revoked')).toBe(
      true
    );
    // An unblock of an account that is not blocked changes nothing.
    expect((await operation('unblock', accountId, 'access_unblock', 3)).outcome).toBe(
      'already_applied'
    );
  });

  it('applies a block or an unblock only at or above the newest source version', async () => {
    const accountId = await insertAccount(owner);
    await operation('revoke', accountId, 'access_block', 10);
    expect((await operation('unblock', accountId, 'access_unblock', 9)).outcome).toBe(
      'already_applied'
    );
    expect(await accountRow(accountId)).toMatchObject({ status: 'blocked', status_version: 10n });
    await owner.query(
      "UPDATE uts.accounts SET blocked_at = now() - interval '61 seconds' WHERE id = $1",
      [accountId]
    );
    expect((await operation('unblock', accountId, 'access_unblock', 12)).outcome).toBe('applied');
    expect((await operation('revoke', accountId, 'access_block', 11)).outcome).toBe(
      'already_applied'
    );
    expect(await accountRow(accountId)).toMatchObject({ status: 'active', status_version: 12n });
    // A revocation applies whatever its version: it only takes access away.
    const recovery = await operation('revoke', accountId, 'account_recovery', 1);
    expect(recovery.outcome).toBe('applied');
    expect((await accountRow(accountId))?.revoked_before).not.toBeNull();
  });

  it('ends browser sessions only, device sessions only, or PATs only', async () => {
    const accountId = await insertAccount(owner);
    await credentials(accountId);
    const browser = await operation('end-browser-sessions', accountId, 'workos_relink', 1);
    if (browser.outcome !== 'applied') throw new Error(`browser end answered ${browser.outcome}`);
    expect(new Set(kindsOf(browser.feedEntries))).toEqual(new Set(['session']));
    expect(await statuses(accountId)).toMatchObject({
      browser: 'revoked',
      'kilo-cli': 'active',
      'kilo-mobile': 'active',
      pat: 'active',
    });
    const device = await operation('end-device-sessions', accountId, 'apple_consent_revoked', 2);
    if (device.outcome !== 'applied') throw new Error(`device end answered ${device.outcome}`);
    expect(kindsOf(device.feedEntries)).toEqual(['grant', 'grant']);
    expect(await statuses(accountId)).toMatchObject({
      'kilo-cli': 'revoked',
      'kilo-mobile': 'revoked',
      pat: 'active',
      family: 'active',
    });
    const pats = await operation('revoke-api-credentials', accountId, 'staff_api_reset', 3);
    if (pats.outcome !== 'applied') throw new Error(`PAT revoke answered ${pats.outcome}`);
    expect(kindsOf(pats.feedEntries)).toEqual(['pat']);
    expect(await statuses(accountId)).toMatchObject({ pat: 'revoked', family: 'active' });
    expect((await accountRow(accountId))?.revoked_before).toBeNull();
    // Nothing active left to end, while the still-live browser session revocation stays in the
    // publish batch (and never includes device grants or PATs).
    const again = await operation('end-browser-sessions', accountId, 'staff_signout', 4);
    expect(again).toEqual({
      outcome: 'already_applied',
      feedEntries: browser.feedEntries,
    });
    await expect(
      operation('end-device-sessions', accountId, 'staff_signout', 5)
    ).rejects.toMatchObject({ sqlState: '22023' });
  });

  it('ends an approved first-party device code even when there are no grants to end', async () => {
    const subject = await insertAccount(owner);
    const approved = await approvedDeviceCode(subject);
    const bystander = await approvedDeviceCode(await insertAccount(owner));

    expect(await operation('end-device-sessions', subject, 'apple_consent_revoked', 1)).toEqual({
      outcome: 'applied',
      feedEntries: [],
    });
    expect((await deviceExchange(approved)).outcome).toBe('access_denied');
    expect((await deviceExchange(bystander)).outcome).toBe('issued');
    expect(
      (await operation('end-device-sessions', subject, 'apple_consent_revoked', 2)).outcome
    ).toBe('already_applied');
  });

  it('reports applied when ending device sessions only deleted authorization codes', async () => {
    const subject = await insertAccount(owner);
    await owner.query(
      `INSERT INTO uts.authorization_codes
       (code_hash, client_id, client_kind, account_id, redirect_uri, scopes, code_challenge,
         dpop_jkt, auth_time, amr, expires_at)
       VALUES ($1, 'kilo-cli', 'first_party', $2, 'http://127.0.0.1/callback',
         ARRAY['gateway:models.read'], $3, $4, now(), '{passkey}', now() + interval '60 seconds')`,
      [randomBytes(32), subject, randomBytes(32).toString('base64url'), randomBytes(32)]
    );
    expect(
      (await operation('end-device-sessions', subject, 'apple_consent_revoked', 1)).outcome
    ).toBe('applied');
    expect(
      (await owner.query('SELECT 1 FROM uts.authorization_codes WHERE account_id = $1', [subject]))
        .rowCount
    ).toBe(0);
    expect(
      (
        await owner.query(
          `SELECT 1 FROM uts.audit_events WHERE account_id = $1
             AND event_type = 'ai.kilo.uts.device_sessions.ended'`,
          [subject]
        )
      ).rowCount
    ).toBe(1);
  });

  it('re-flags a kept bot key when its creator is later blocked', async () => {
    const subject = await insertAccount(owner);
    const keeper = await insertAccount(owner);
    const botKey = await insertBotKey(owner, subject);
    await owner.query(
      `UPDATE uts.org_bot_keys
       SET status = 'kept', flagged_at = now() - interval '2 days',
           kept_at = now() - interval '1 day', kept_by = $2
       WHERE id = $1`,
      [botKey, keeper]
    );
    expect((await operation('revoke', subject, 'access_block', 1)).outcome).toBe('applied');
    const { rows } = await owner.query(
      'SELECT status::text, kept_at FROM uts.org_bot_keys WHERE id = $1',
      [botKey]
    );
    expect(rows).toEqual([{ status: 'flagged', kept_at: null }]);
  });

  it("ends a user's browser sessions for their own sign out everywhere, and no other reason", async () => {
    const accountId = await insertAccount(owner);
    await credentials(accountId);
    const ended = await operation('end-browser-sessions', accountId, 'sign_out', 1);
    if (ended.outcome !== 'applied') throw new Error(`sign-out end answered ${ended.outcome}`);
    expect(new Set(kindsOf(ended.feedEntries))).toEqual(new Set(['session']));
    expect(await statuses(accountId)).toMatchObject({ browser: 'revoked', 'kilo-cli': 'active' });
    await expect(
      operation('end-browser-sessions', accountId, 'user_signout', 2)
    ).rejects.toMatchObject({ sqlState: '22023' });
    await expect(operation('end-device-sessions', accountId, 'sign_out', 3)).rejects.toMatchObject({
      sqlState: '22023',
    });
  });

  it('requires an authority operation for a direct access block or version change', async () => {
    const accountId = await insertAccount(owner);
    await expect(
      app.query("UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1", [
        accountId,
      ])
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query('UPDATE uts.accounts SET status_version = 4 WHERE id = $1', [accountId])
    ).rejects.toMatchObject({ code: '23514' });
    expect(await operation('revoke', accountId, 'access_block', 4)).toMatchObject({
      outcome: 'applied',
    });
  });

  it('erases only through its account_deleted operation', async () => {
    const accountId = await insertAccount(owner);
    await expect(
      app.query('DELETE FROM uts.accounts WHERE id = $1', [accountId])
    ).rejects.toMatchObject({ code: '23514' });
    expect(await accountRow(accountId)).not.toBeNull();
    expect(await operation('revoke', accountId, 'account_deleted', 4)).toMatchObject({
      outcome: 'applied',
    });
    expect(await accountRow(accountId)).toBeNull();
  });

  it('erases retained and live children on account deletion', async () => {
    const accountId = await insertAccount(owner);
    const browserSessionId = await insertBrowserSession(owner, accountId);
    await owner.query(
      `INSERT INTO uts.known_devices (account_id, device_key, first_seen_at, last_seen_at)
       VALUES ($1, $2, now(), now())`,
      [accountId, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.known_networks (account_id, network_key, first_seen_at, last_seen_at)
       VALUES ($1, 'as64512', now(), now())`,
      [accountId]
    );
    const notice = await owner.query<{ id: string }>(
      `INSERT INTO uts.notices (account_id, kind)
       VALUES ($1, 'sessions_revoked')
       RETURNING id`,
      [accountId]
    );
    const signIn = await owner.query<{ id: string }>(
      `INSERT INTO uts.sign_ins (account_id, session_kind, amr, new_device, new_network)
       VALUES ($1, 'browser', '{oauth}', false, false)
       RETURNING id`,
      [accountId]
    );
    const emailCode = await owner.query<{ id: string }>(
      `INSERT INTO uts.email_codes (purpose, email_hash, account_id, code_hash, expires_at, address)
       VALUES ('tier_a', $2, $1, $3, now() + interval '5 minutes', 'new')
       RETURNING id`,
      [accountId, randomBytes(32), randomBytes(32)]
    );
    const confirmation = await owner.query<{ id: string }>(
      `INSERT INTO uts.secret_crud_confirmations
         (account_id, browser_session_id, action, request_id, nonce, target, challenge_hash, expires_at)
       VALUES ($1, $2, 'secret_crud_approve', $3, 'nonce-erasure', 'folder/key', $4,
         now() + interval '4 minutes')
       RETURNING id`,
      [accountId, browserSessionId, randomUUID(), randomBytes(32)]
    );
    const rootId = randomUUID();
    const runId = randomUUID();
    const scope = 'cloud-agent-next:discord.session.launch';
    await owner.query(
      `INSERT INTO uts.workflow_grants
         (id, account_id, purpose, requesting_workload, client_id, allowed_scopes)
       VALUES ($1, $2, 'discord-bot', 'web', 'kilo-web', ARRAY[$3::text])`,
      [rootId, accountId, scope]
    );
    await owner.query(
      `INSERT INTO uts.work_sources (grant_id, environment, kind, audience, target, principal)
       VALUES ($1, 'development', 'installation', 'discord', 'fixture-installation', 'session')`,
      [rootId]
    );
    await owner.query(
      `INSERT INTO uts.bot_runtime_delegations (id, environment, work_grant_id, launch_scope,
         launch_issued_at, launch_kid, deadline, pepper_generation, pepper_tag)
       VALUES ($1, 'development', $2, $3, now(), 'fixture-kid', now() + interval '30 seconds', 1, $4)`,
      [runId, rootId, scope, randomBytes(32)]
    );
    await owner.query(
      `INSERT INTO uts.discord_run_streams (run_id, kilo_session_id, payer_id)
       VALUES ($1, 'fixture-session', $2)`,
      [runId, accountId]
    );
    const ticketHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.discord_run_stream_tickets (ticket_hash, run_id, expires_at)
       VALUES ($1, $2, now() + interval '30 seconds')`,
      [ticketHash, runId]
    );

    const consumedCodeHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.authorization_codes
         (code_hash, client_id, client_kind, account_id, browser_session_id, redirect_uri,
           scopes, code_challenge, dpop_jkt, auth_time, amr, expires_at, status, consumed_at,
           grant_id)
       VALUES ($1, 'kilo-cli', 'first_party', $2, $3, 'https://example.test/callback',
         '{gateway:models.read}', $4, $5, now(), '{passkey}', now() + interval '60 seconds',
         'consumed', now(), $6)`,
      [
        consumedCodeHash,
        accountId,
        browserSessionId,
        randomBytes(32).toString('base64url'),
        randomBytes(32),
        randomUUID(),
      ]
    );
    const flowState = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.sign_in_flows
         (state_hash, provider, binder_hash, intent, link_session_id, gate_pass_id, return_to,
           expires_at)
       VALUES ($1, 'google', $2, 'link', $3, $4, '/', now() + interval '5 minutes')`,
      [
        flowState,
        randomBytes(32),
        browserSessionId,
        await insertGatePass(owner, accountId, 'pat_create', browserSessionId),
      ]
    );
    const thirdPartyClientId = `https://example.test/${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
         fetched_at, cache_expires_at)
       VALUES ($1, 'Test client', '{https://example.test/callback}', '{}', now(),
         now() + interval '1 day')`,
      [thirdPartyClientId]
    );
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id`,
      [
        accountId,
        thirdPartyClientId,
        await insertGatePass(owner, accountId, 'third_party_approve', browserSessionId),
      ]
    );
    const family = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
         auth_time, amr, expires_at)
       VALUES ($1, $2, $3, '{uts:probe.read}', now(), '{oauth}', now() + interval '90 days')
       RETURNING id`,
      [accountId, thirdPartyClientId, consent.rows[0].id]
    );
    const refreshTokenHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.third_party_refresh_tokens (family_id, token_hash, idle_expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [family.rows[0].id, refreshTokenHash]
    );
    const sidebarGrantId = randomUUID();
    const sidebarAuthorizationId = randomUUID();
    await owner.query(
      `INSERT INTO uts.workspace_sidebar_grants
         (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid,
           parent_binding, expires_at)
       VALUES ($1, $2, $3, $4, now(), 'fixture-kid', $5, now() + interval '10 minutes')`,
      [
        sidebarGrantId,
        sidebarAuthorizationId,
        accountId,
        browserSessionId,
        {
          grantId: sidebarGrantId,
          authorizationId: sidebarAuthorizationId,
          workspaceSessionId: `workspace_${randomUUID()}`,
          worktreeId: `worktree_${randomUUID()}`,
          ownerId: accountId,
          organizationId: null,
          deadline: Math.floor(Date.now() / 1000) + 600,
        },
      ]
    );
    const worktreeGrantId = randomUUID();
    const worktreeDestination = {
      grantId: worktreeGrantId,
      destinationSessionId: `workspace_${randomUUID()}`,
      destinationKiloSessionId: 'ses_destination',
      ownerId: accountId,
      organizationId: null,
    };
    await owner.query(
      `INSERT INTO uts.worktree_runtime_grants
         (id, account_id, browser_session_id, subject_issued_at, subject_kid, destination,
           binding, issued_at, deadline)
       VALUES ($1, $2, $3, now(), 'fixture-kid', $4, $5, now() - interval '25 hours',
         now() + interval '10 minutes')`,
      [
        worktreeGrantId,
        accountId,
        browserSessionId,
        worktreeDestination,
        {
          ...worktreeDestination,
          sourceSessionId: `workspace_${randomUUID()}`,
          sourceKiloSessionId: 'ses_source',
          worktreeId: `worktree_${randomUUID()}`,
          operationKey: randomUUID(),
          allocationId: 'allocation',
          payer: { type: 'personal', userId: accountId },
        },
      ]
    );

    const directDeletes: [string, unknown[]][] = [
      ['DELETE FROM uts.known_devices WHERE account_id = $1', [accountId]],
      ['DELETE FROM uts.known_networks WHERE account_id = $1', [accountId]],
      ['DELETE FROM uts.notices WHERE id = $1', [notice.rows[0].id]],
      ['DELETE FROM uts.sign_ins WHERE id = $1', [signIn.rows[0].id]],
      ['DELETE FROM uts.email_codes WHERE id = $1', [emailCode.rows[0].id]],
      ['DELETE FROM uts.secret_crud_confirmations WHERE id = $1', [confirmation.rows[0].id]],
      ['DELETE FROM uts.bot_runtime_delegations WHERE id = $1', [runId]],
      ['DELETE FROM uts.discord_run_stream_tickets WHERE ticket_hash = $1', [ticketHash]],
      ['DELETE FROM uts.authorization_codes WHERE code_hash = $1', [consumedCodeHash]],
      ['DELETE FROM uts.sign_in_flows WHERE state_hash = $1', [flowState]],
      ['DELETE FROM uts.third_party_refresh_tokens WHERE token_hash = $1', [refreshTokenHash]],
      ['DELETE FROM uts.workspace_sidebar_grants WHERE id = $1', [sidebarGrantId]],
      ['DELETE FROM uts.worktree_runtime_grants WHERE id = $1', [worktreeGrantId]],
    ];
    for (const [statement, params] of directDeletes) {
      expect(await sqlStateOf(() => app.query(statement, params))).toBe('23514');
    }

    // Deleting dependent rows from a trigger running as the app login exercises the depth>0
    // path that keeps nested deletes from being mistaken for direct app deletes.
    await owner.query(`
      CREATE FUNCTION uts.test_erase_account_children() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
      BEGIN
        DELETE FROM uts.discord_run_stream_tickets
        WHERE run_id IN (
          SELECT id FROM uts.bot_runtime_delegations
          WHERE work_grant_id IN (
            SELECT id FROM uts.workflow_grants WHERE account_id = OLD.id
          )
        );
        DELETE FROM uts.bot_runtime_delegations
        WHERE work_grant_id IN (
          SELECT id FROM uts.workflow_grants WHERE account_id = OLD.id
        );
        DELETE FROM uts.authorization_codes WHERE account_id = OLD.id;
        DELETE FROM uts.sign_in_flows
        WHERE link_session_id IN (
          SELECT id FROM uts.browser_sessions WHERE account_id = OLD.id
        );
        DELETE FROM uts.workspace_sidebar_grants WHERE account_id = OLD.id;
        DELETE FROM uts.worktree_runtime_grants WHERE account_id = OLD.id;
        DELETE FROM uts.secret_crud_confirmations WHERE account_id = OLD.id;
        DELETE FROM uts.email_codes WHERE account_id = OLD.id;
        DELETE FROM uts.sign_ins WHERE account_id = OLD.id;
        DELETE FROM uts.notices WHERE account_id = OLD.id;
        DELETE FROM uts.known_networks WHERE account_id = OLD.id;
        DELETE FROM uts.known_devices WHERE account_id = OLD.id;
        RETURN OLD;
      END
      $$
    `);
    await owner.query(`
      CREATE TRIGGER test_erase_account_children
      BEFORE DELETE ON uts.accounts FOR EACH ROW
      EXECUTE FUNCTION uts.test_erase_account_children()
    `);
    let deleted;
    try {
      deleted = await operation('revoke', accountId, 'account_deleted', 1);
    } finally {
      await owner.query('DROP TRIGGER test_erase_account_children ON uts.accounts');
      await owner.query('DROP FUNCTION uts.test_erase_account_children()');
    }
    if (deleted.outcome !== 'applied') throw new Error(`deletion answered ${deleted.outcome}`);
    expect(await accountRow(accountId)).toBeNull();
    expect(
      (
        await owner.query(
          'SELECT operation, reason FROM uts.subject_tombstones WHERE subject = $1',
          [accountId]
        )
      ).rows
    ).toEqual([{ operation: 'revoke', reason: 'account_deleted' }]);
    for (const kind of ['subject', 'blocked_account'] as const) {
      const entry = deleted.feedEntries.find(item => item.kind === kind && item.id === accountId);
      expect(entry?.expiresAt).toBe((entry?.revokedAt ?? 0) + 24 * 3_600_000);
    }

    const remaining: [string, unknown[]][] = [
      ['SELECT 1 FROM uts.known_devices WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.known_networks WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.notices WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.sign_ins WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.email_codes WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.secret_crud_confirmations WHERE account_id = $1', [accountId]],
      ['SELECT 1 FROM uts.bot_runtime_delegations WHERE id = $1', [runId]],
      ['SELECT 1 FROM uts.discord_run_stream_tickets WHERE ticket_hash = $1', [ticketHash]],
      ['SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1', [consumedCodeHash]],
      ['SELECT 1 FROM uts.sign_in_flows WHERE state_hash = $1', [flowState]],
      ['SELECT 1 FROM uts.third_party_refresh_tokens WHERE token_hash = $1', [refreshTokenHash]],
      ['SELECT 1 FROM uts.workspace_sidebar_grants WHERE id = $1', [sidebarGrantId]],
      ['SELECT 1 FROM uts.worktree_runtime_grants WHERE id = $1', [worktreeGrantId]],
    ];
    for (const [statement, params] of remaining) {
      expect((await owner.query(statement, params)).rowCount).toBe(0);
    }
  });

  it('only publishes live third-party credentials on account deletion', async () => {
    const accountId = await insertAccount(owner);
    const { browser, family: live } = await credentials(accountId);
    const expired = randomUUID();
    const unredeemed = randomUUID();
    await owner.query(
      `INSERT INTO uts.third_party_grant_families (
         id, account_id, client_id, consent_id, scopes, auth_time, amr, created_at, expires_at
       )
       SELECT seed.id, family.account_id, family.client_id, family.consent_id, family.scopes,
         now() - interval '1 hour', seed.amr, now() - interval '1 hour', now() + interval '89 days'
       FROM uts.third_party_grant_families AS family
       CROSS JOIN (VALUES ($2::uuid, '{oauth}'::uts.auth_method[]),
                          ($3::uuid, '{oauth,device_grant}'::uts.auth_method[])) AS seed(id, amr)
       WHERE family.id = $1`,
      [live, expired, unredeemed]
    );
    await owner.query(
      `INSERT INTO uts.device_codes (
         id, device_code_hash, user_code_hash, client_id, scopes, created_at, expires_at,
         status, account_id, gate_pass_id, approved_at, auth_time, amr, approval_source
       )
       SELECT id, $2, $3, client_id, scopes, now() - interval '11 minutes',
         now() - interval '1 minute', 'approved', account_id, $4, now() - interval '9 minutes',
         auth_time, amr, 'typed'
       FROM uts.third_party_grant_families WHERE id = $1`,
      [
        unredeemed,
        randomBytes(32),
        randomBytes(32),
        await insertGatePass(owner, accountId, 'device_approve', browser),
      ]
    );

    const deleted = await operation('revoke', accountId, 'account_deleted', 4);
    if (deleted.outcome !== 'applied') throw new Error(`deletion answered ${deleted.outcome}`);
    expect(deleted.feedEntries.filter(entry => entry.kind === 'third_party_family')).toEqual([
      expect.objectContaining({ id: live }),
    ]);
    expect(deleted.feedEntries).toContainEqual(
      expect.objectContaining({ kind: 'subject', id: accountId })
    );
    expect(await accountRow(accountId)).toBeNull();
  });

  it('deletes: revokes, lists the subject for 24 hours, flags bot keys, removes the row for good', async () => {
    const accountId = await insertAccount(owner);
    const adminId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.member(adminId, orgId, 'admin');
    await owner.query(
      `INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience,
         scope, gate_pass_id, expires_at)
       VALUES ($1, $2, 'bot', $3, 'wxyz', 'uts', 'uts:probe.read', $4, now() + interval '30 days')`,
      [orgId, accountId, randomBytes(32), await insertGatePass(owner, accountId, 'bot_key_create')]
    );
    await credentials(accountId);
    const deleted = await operation('revoke', accountId, 'account_deleted', 4);
    if (deleted.outcome !== 'applied') throw new Error(`deletion answered ${deleted.outcome}`);
    for (const kind of ['subject', 'blocked_account'] as const) {
      const entry = deleted.feedEntries.find(item => item.kind === kind);
      expect(entry?.expiresAt).toBe((entry?.revokedAt ?? 0) + 24 * 3_600_000);
    }
    expect(await accountRow(accountId)).toBeNull();
    const flagged = await owner.query<{ status: string }>(
      'SELECT status::text FROM uts.org_bot_keys WHERE created_by = $1',
      [accountId]
    );
    expect(flagged.rows).toEqual([{ status: 'flagged' }]);
    // UTS reads no membership mirror, so it no longer addresses a bot_key_flagged notice to the
    // organization's admins; the flag and its audit event are the effect PR 2 keeps.
    const notices = await owner.query(
      "SELECT 1 FROM uts.notices WHERE account_id = $1 AND kind = 'bot_key_flagged'",
      [adminId]
    );
    expect(notices.rowCount).toBe(0);
    expect((await auditTypes(accountId)).map(row => row.event_type).slice(-2)).toEqual([
      'ai.kilo.uts.bot_key.flagged',
      'ai.kilo.uts.subject.revoked',
    ]);
    expect((await operation('revoke', accountId, 'account_deleted', 5)).outcome).toBe(
      'already_applied'
    );
    expect(await operation('unblock', accountId, 'access_unblock', 6)).toEqual({
      outcome: 'refused',
      error: 'account_deleted',
    });
    expect(
      (await operation('end-device-sessions', accountId, 'apple_consent_revoked', 7)).outcome
    ).toBe('no_subject');
    expect(
      await importAccount(importRequest({ app_user_id: accountId, source_version: 9 }))
    ).toEqual({ outcome: 'refused', error: 'deleted' });
  });

  it('records a tombstone and its audit row for a subject UTS does not hold', async () => {
    const subject = `oauth/absent-${randomUUID()}`;
    const operationId = randomUUID();
    expect(
      await operation('revoke-api-credentials', subject, 'staff_api_reset', 2, operationId)
    ).toEqual({
      outcome: 'no_subject',
      feedEntries: [],
    });
    expect(
      await operation('revoke-api-credentials', subject, 'staff_api_reset', 2, operationId)
    ).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    const tombstones = await owner.query(
      'SELECT operation::text, reason, source_version FROM uts.subject_tombstones WHERE subject = $1',
      [subject]
    );
    expect(tombstones.rows).toEqual([
      { operation: 'revoke_api_credentials', reason: 'staff_api_reset', source_version: 2n },
    ]);
    expect((await auditTypes(subject)).map(row => row.event_type)).toEqual([
      'ai.kilo.uts.subject.tombstoned',
    ]);
  });
});

describe('authority sync', () => {
  it('moves the primary email forward only, and waits for an address another account holds', async () => {
    const accountId = await insertAccount(owner);
    const other = await insertAccount(owner);
    const taken = (
      await owner.query<{ primary_email: string }>(
        'SELECT primary_email FROM uts.accounts WHERE id = $1',
        [other]
      )
    ).rows[0].primary_email;
    const sync = (email: string, version: number) =>
      subjects.syncPrimaryEmail({
        environment,
        workload,
        operationId: randomUUID(),
        actor: 'system:scim',
        sourceVersion: version,
        subject: accountId,
        primaryEmail: email,
      });
    expect((await sync('moved@example.com', 3)).outcome).toBe('applied');
    expect((await sync('older@example.com', 2)).outcome).toBe('already_applied');
    expect(await sync(taken, 4)).toEqual({ outcome: 'retry_later', error: 'email_taken' });
    const row = await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [
      accountId,
    ]);
    expect(row.rows).toEqual([{ primary_email: 'moved@example.com' }]);
    const audit = await owner.query<{ text: string }>(
      'SELECT event::text AS text FROM uts.audit_events WHERE account_id = $1',
      [accountId]
    );
    expect(audit.rows.some(item => item.text.includes('moved@example.com'))).toBe(false);
  });
});

describe('membership removal authority', () => {
  function membership(
    subject: string,
    orgId: string,
    change: MembershipRemovedRequest['change'],
    notify: string[] = [],
    operation_id: string = randomUUID()
  ) {
    return subjects.syncMembershipRemoval({
      environment,
      workload,
      request: {
        operation_id,
        subject,
        actor: 'user:owner-1',
        source_version: 7,
        org_id: orgId,
        change,
        notify,
      },
    });
  }

  async function personalPat(accountId: string) {
    const pat = await owner.query<{ id: string }>(
      `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
         scope, gate_pass_id, expires_at, org_id)
       VALUES ($1, 'test', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '30 days', NULL)
       RETURNING id`,
      [accountId, randomBytes(32), await insertGatePass(owner, accountId, 'pat_create')]
    );
    return { pat: pat.rows[0].id };
  }

  /** One credential of each org-bound kind for `accountId`, bound to `orgId`. */
  async function orgCredentials(accountId: string, orgId: string) {
    const pat = await owner.query<{ id: string }>(
      `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
         scope, gate_pass_id, expires_at, org_id)
       VALUES ($1, 'test', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '30 days', $4)
       RETURNING id`,
      [accountId, randomBytes(32), await insertGatePass(owner, accountId, 'pat_create'), orgId]
    );
    const botKey = await owner.query<{ id: string }>(
      `INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience,
         scope, gate_pass_id, expires_at)
       VALUES ($1, $2, 'bot', $3, 'wxyz', 'uts', 'uts:probe.read', $4, now() + interval '30 days')
       RETURNING id`,
      [orgId, accountId, randomBytes(32), await insertGatePass(owner, accountId, 'bot_key_create')]
    );
    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, 'desktop', 'test device', 'linux', now(), '{passkey}') RETURNING id`,
      [accountId]
    );
    const grant = await owner.query<{ id: string }>(
      `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at)
       VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, '{uts:pats.manage}', $5,
         now() + interval '30 days', now() + interval '180 days')
       RETURNING id`,
      [accountId, device.rows[0].id, randomBytes(32), randomBytes(32), orgId]
    );
    const workflow = randomUUID();
    await owner.query(
      `INSERT INTO uts.workflow_grants
         (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id)
       VALUES ($1, $2, 'git-forge', 'web', 'kilo-web', '{uts:probe.read}', $3)`,
      [workflow, accountId, orgId]
    );
    const sandbox = await owner.query<{ id: string }>(
      `INSERT INTO uts.sandbox_grants (account_id, sandbox_session_id, authorization_id,
         allocation_id, allowed_scopes, expires_at, org_id)
       VALUES ($1, $2, 'auth', 'alloc', '{kilo-api:profile.read}', now() + interval '1 hour', $3)
       RETURNING id`,
      [accountId, `session-${randomUUID()}:0`, orgId]
    );
    const lease = randomUUID();
    await owner.query(
      `INSERT INTO uts.runtime_delegations (id, actor, environment, account_id, grant_id,
         client_id, org_id, subject_scope, subject_issued_at, subject_token_id, subject_kid, scope,
         deadline, pepper_generation, pepper_tag)
       VALUES ($1, 'cloud-agent-next', $2, $3, $4, 'kilo-extension', $5,
         'kilo-api:cloud-agent.sessions.write', now(), $6, 'uts-token-05-fixture',
         'kilo-gateway:inference', now() + interval '1 hour', 1, $7)`,
      [lease, environment, accountId, grant.rows[0].id, orgId, randomUUID(), randomBytes(32)]
    );
    return {
      pat: String(pat.rows[0].id),
      botKey: String(botKey.rows[0].id),
      grant: String(grant.rows[0].id),
      workflow,
      sandbox: String(sandbox.rows[0].id),
      lease,
    };
  }

  async function orgStatuses(accountId: string) {
    const { rows } = await owner.query<{ id: string; status: string }>(
      `SELECT id::text, status::text || coalesce(':' || revoke_reason::text, '') AS status
         FROM uts.personal_access_tokens WHERE account_id = $1
       UNION ALL SELECT id::text, status::text FROM uts.org_bot_keys WHERE created_by = $1
       UNION ALL SELECT id::text, status::text || coalesce(':' || revoke_reason::text, '')
         FROM uts.refresh_grants WHERE account_id = $1
       UNION ALL SELECT id::text, status::text FROM uts.workflow_grants WHERE account_id = $1
       UNION ALL SELECT id::text, status::text FROM uts.sandbox_grants WHERE account_id = $1
       UNION ALL SELECT id::text, 'live' FROM uts.runtime_delegations WHERE account_id = $1`,
      [accountId]
    );
    return Object.fromEntries(rows.map(row => [row.id, row.status]));
  }

  async function flagNotices(accountId: string) {
    const { rows } = await owner.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM uts.notices WHERE account_id = $1 AND kind = 'bot_key_flagged'`,
      [accountId]
    );
    return rows.map(row => row.details);
  }

  it("ends only the removed organization's credentials and notifies the named admins", async () => {
    const member = await insertAccount(owner);
    const admin = await insertAccount(owner);
    const orgX = randomUUID();
    const orgY = randomUUID();
    const x = await orgCredentials(member, orgX);
    const y = await orgCredentials(member, orgY);
    const personal = await personalPat(member);
    const operationId = randomUUID();
    const notify = [admin, member, `oauth/absent-${randomUUID()}`];

    const removed = await membership(member, orgX, 'removed', notify, operationId);
    if (removed.outcome !== 'applied') throw new Error(`removal answered ${removed.outcome}`);
    const orgXKey = await orgMembershipRevocationKey(member, orgX);
    expect(removed.feedEntries.map(entry => `${entry.kind}:${entry.id}`).sort()).toEqual(
      [
        `grant:${x.grant}`,
        `pat:${x.pat}`,
        `runtime_lease:${x.lease}`,
        `sandbox_grant:${x.sandbox}`,
        `subject:${orgXKey}`,
        `workflow_grant:${x.workflow}`,
      ].sort()
    );
    const after = await orgStatuses(member);
    expect(after).toEqual({
      [x.pat]: 'revoked:member_removed',
      [x.botKey]: 'flagged',
      [x.grant]: 'revoked:member_removed',
      [x.workflow]: 'revoked',
      [x.sandbox]: 'ended',
      [y.pat]: 'active',
      [y.botKey]: 'active',
      [y.grant]: 'active',
      [y.workflow]: 'active',
      [y.sandbox]: 'active',
      [y.lease]: 'live',
      [personal.pat]: 'active',
    });
    expect(await flagNotices(admin)).toEqual([
      { org: orgX, flaggedKeys: 1, stopsAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) },
    ]);
    expect(await flagNotices(member)).toEqual([]);
    expect((await auditTypes(member)).map(row => row.event_type)).toContain(
      'ai.kilo.uts.org_member.removed'
    );

    // A redelivery answers the first run and republishes its live entries; nothing changes.
    expect(await membership(member, orgX, 'removed', notify, operationId)).toEqual({
      outcome: 'already_applied',
      feedEntries: removed.feedEntries,
    });
    expect(await orgStatuses(member)).toEqual(after);
    expect(await flagNotices(admin)).toHaveLength(1);
    // The same operation id cannot name another organization.
    await expect(membership(member, orgY, 'removed', notify, operationId)).rejects.toMatchObject({
      sqlState: '22023',
    });
    expect(await orgStatuses(member)).toEqual(after);
    // A new removal of the same organization finds no remaining org-bound credentials,
    // and advances only the `(member, orgX)` cutoff while active personal sessions remain.
    expect(await membership(member, orgX, 'removed', notify)).toEqual({
      outcome: 'applied',
      feedEntries: [expect.objectContaining({ kind: 'subject', id: orgXKey })],
    });
  });

  it('revokes org-scoped tokens minted from a personal kilo-cli grant without revoking the personal grant or other orgs', async () => {
    const member = await insertAccount(owner);
    const orgO = randomUUID();
    const orgP = randomUUID();
    authorityFixture
      .organization(orgO)
      .policy(orgO, 'off')
      .member(member, orgO, 'member')
      .organization(orgP)
      .policy(orgP, 'off')
      .member(member, orgP, 'member');

    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, 'desktop', 'cli', 'darwin', now(), '{passkey}') RETURNING id`,
      [member]
    );
    const personalGrantId = randomUUID();
    const tokenHash = randomBytes(32);
    const jkt = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, $6::text[], NULL,
         now() + interval '30 days', now() + interval '180 days')`,
      [
        personalGrantId,
        member,
        device.rows[0].id,
        tokenHash,
        jkt,
        [KILO_API_PROFILE_READ_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
      ]
    );

    // Mint org-O, org-P, and personal tokens from the same personal refresh grant.
    const orgOMint = await grants.refreshFirstParty({
      environment,
      tokenHash,
      grantId: personalGrantId,
      clientId: 'kilo-cli',
      proof: proofOf(jkt),
      requestedOrgId: orgO,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    if (orgOMint.outcome !== 'issued') throw new Error(`expected issued, got ${orgOMint.outcome}`);
    expect(orgOMint.orgId).toBe(orgO);
    expect(orgOMint.mintTime).toBeInstanceOf(Date);

    const orgPMint = await grants.refreshFirstParty({
      environment,
      tokenHash,
      grantId: personalGrantId,
      clientId: 'kilo-cli',
      proof: proofOf(jkt),
      requestedOrgId: orgP,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(orgPMint).toMatchObject({ outcome: 'issued', orgId: orgP });

    // Remove member from org O.
    authorityFixture.removeMember(member, orgO);
    const removed = await membership(member, orgO, 'removed');
    if (removed.outcome !== 'applied') throw new Error(`expected applied, got ${removed.outcome}`);

    const orgOKey = await orgMembershipRevocationKey(member, orgO);
    const orgPKey = await orgMembershipRevocationKey(member, orgP);
    const orgOEntry = removed.feedEntries.find(
      entry => entry.kind === 'subject' && entry.id === orgOKey
    );
    expect(orgOEntry).toBeDefined();
    if (!orgOEntry || orgOEntry.kind !== 'subject') throw new Error('expected subject cutoff');
    if (orgOMint.mintTime === undefined) throw new Error('expected mintTime on silent org mint');
    const mintIatSeconds = Math.floor(orgOMint.mintTime.getTime() / 1000);
    const wire = JSON.parse(serializeList(removed.feedEntries).text) as {
      revoked_before: Record<string, number>;
      revoked_sids: string[];
    };
    expect(wire.revoked_before[orgOKey]).toBeGreaterThanOrEqual(mintIatSeconds);
    expect(wire.revoked_before[member]).toBeUndefined();
    expect(wire.revoked_before[orgPKey]).toBeUndefined();
    expect(wire.revoked_sids).not.toContain(personalGrantId);

    // Personal grant stays active; personal and org-P refreshes keep working while org-O is denied.
    expect(await orgStatuses(member)).toEqual({ [personalGrantId]: 'active' });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-cli',
        proof: proofOf(jkt),
        scopes: [KILO_API_PROFILE_READ_SCOPE],
        resources: ['kilo-api'],
      })
    ).toMatchObject({ outcome: 'issued', orgId: null });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-cli',
        proof: proofOf(jkt),
        requestedOrgId: orgP,
        scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
        resources: ['kilo-api'],
      })
    ).toMatchObject({ outcome: 'issued', orgId: orgP });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-cli',
        proof: proofOf(jkt),
        requestedOrgId: orgO,
        scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
        resources: ['kilo-api'],
      })
    ).toEqual({ outcome: 'org_denied' });

    // A subsequent removal after re-add cleanly advances the existing `(member, orgO)` cutoff row.
    const secondRemoval = await membership(member, orgO, 'removed');
    expect(secondRemoval.outcome).toBe('applied');
    if (secondRemoval.outcome !== 'applied') throw new Error('expected applied');
    const secondEntry = secondRemoval.feedEntries.find(
      entry => entry.kind === 'subject' && entry.id === orgOKey
    );
    expect(secondEntry).toBeDefined();
    if (!secondEntry || secondEntry.kind !== 'subject') throw new Error('expected subject cutoff');
    expect(secondEntry.revokedBefore).toBeGreaterThanOrEqual(orgOEntry.revokedBefore);
  });

  it('revokes org-scoped tokens minted from a personal kilo-mobile grant without revoking the personal grant or other orgs', async () => {
    const member = await insertAccount(owner);
    const orgO = randomUUID();
    const orgP = randomUUID();
    authorityFixture
      .organization(orgO)
      .policy(orgO, 'off')
      .member(member, orgO, 'member')
      .organization(orgP)
      .policy(orgP, 'off')
      .member(member, orgP, 'member');

    // No browser session and no kilo-cli grant: only a live personal kilo-mobile refresh grant.
    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, 'mobile', 'phone', 'ios', now(), '{passkey}') RETURNING id`,
      [member]
    );
    const personalGrantId = randomUUID();
    const tokenHash = randomBytes(32);
    const jkt = randomBytes(32);
    const scopes = [
      KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      KILO_API_UTS_SCOPES.codeReviewsWrite,
      KILO_API_PROFILE_READ_SCOPE,
    ].sort();
    await owner.query(
      `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5, $6::text[], NULL,
         now() + interval '60 days', now() + interval '365 days')`,
      [personalGrantId, member, device.rows[0].id, tokenHash, jkt, scopes]
    );

    const orgOMint = await grants.refreshFirstParty({
      environment,
      tokenHash,
      grantId: personalGrantId,
      clientId: 'kilo-mobile',
      proof: proofOf(jkt),
      requestedOrgId: orgO,
      scopes: [KILO_API_UTS_SCOPES.codeReviewsWrite],
      resources: ['kilo-api'],
    });
    if (orgOMint.outcome !== 'issued') throw new Error(`expected issued, got ${orgOMint.outcome}`);
    expect(orgOMint.orgId).toBe(orgO);
    expect(orgOMint.mintTime).toBeInstanceOf(Date);

    const orgPMint = await grants.refreshFirstParty({
      environment,
      tokenHash,
      grantId: personalGrantId,
      clientId: 'kilo-mobile',
      proof: proofOf(jkt),
      requestedOrgId: orgP,
      scopes: [KILO_API_UTS_SCOPES.cloudAgentSessionsRead],
      resources: ['kilo-api'],
    });
    expect(orgPMint).toMatchObject({ outcome: 'issued', orgId: orgP });

    authorityFixture.removeMember(member, orgO);
    const removed = await membership(member, orgO, 'removed');
    if (removed.outcome !== 'applied') throw new Error(`expected applied, got ${removed.outcome}`);

    const orgOKey = await orgMembershipRevocationKey(member, orgO);
    const orgPKey = await orgMembershipRevocationKey(member, orgP);
    const orgOEntry = removed.feedEntries.find(
      entry => entry.kind === 'subject' && entry.id === orgOKey
    );
    expect(orgOEntry).toBeDefined();
    if (!orgOEntry || orgOEntry.kind !== 'subject') throw new Error('expected subject cutoff');
    if (orgOMint.mintTime === undefined) throw new Error('expected mintTime on silent org mint');
    const mintIatSeconds = Math.floor(orgOMint.mintTime.getTime() / 1000);
    const wire = JSON.parse(serializeList(removed.feedEntries).text) as {
      revoked_before: Record<string, number>;
      revoked_sids: string[];
    };
    expect(wire.revoked_before[orgOKey]).toBeGreaterThanOrEqual(mintIatSeconds);
    expect(wire.revoked_before[member]).toBeUndefined();
    expect(wire.revoked_before[orgPKey]).toBeUndefined();
    expect(wire.revoked_sids).not.toContain(personalGrantId);

    // Personal grant stays active; personal and org-P refreshes keep working while org-O is denied.
    expect(await orgStatuses(member)).toEqual({ [personalGrantId]: 'active' });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-mobile',
        proof: proofOf(jkt),
        scopes: [KILO_API_PROFILE_READ_SCOPE],
        resources: ['kilo-api'],
      })
    ).toMatchObject({ outcome: 'issued', orgId: null });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-mobile',
        proof: proofOf(jkt),
        requestedOrgId: orgP,
        scopes: [KILO_API_UTS_SCOPES.cloudAgentSessionsRead],
        resources: ['kilo-api'],
      })
    ).toMatchObject({ outcome: 'issued', orgId: orgP });
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash,
        grantId: personalGrantId,
        clientId: 'kilo-mobile',
        proof: proofOf(jkt),
        requestedOrgId: orgO,
        scopes: [KILO_API_UTS_SCOPES.codeReviewsWrite],
        resources: ['kilo-api'],
      })
    ).toEqual({ outcome: 'org_denied' });
  });

  async function oidcPolicy(createdBy: string, orgId: string, name: string) {
    const botUserId = `bot-sa-${randomUUID()}`;
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.oidc_trust_policies
         (org_id, bot_user_id, name, issuer, subject_pattern, created_by)
       VALUES ($1, $2, $3, 'https://idp.example.com', 'repo:acme/app', $4) RETURNING id`,
      [orgId, botUserId, name, createdBy]
    );
    return { id: rows[0].id, botUserId };
  }

  async function offboardedPolicies(accountId: string) {
    const { rows } = await owner.query<{ attributes: Record<string, unknown> }>(
      `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.oidc_policy.creator_offboarded'`,
      [accountId]
    );
    return rows.map(row => row.attributes);
  }

  async function policyStatus(policyId: string) {
    const { rows } = await owner.query<{ status: string }>(
      'SELECT status FROM uts.oidc_trust_policies WHERE id = $1',
      [policyId]
    );
    return rows[0]?.status;
  }

  it.each([
    ['removed', 'member_removed'],
    ['demoted', 'member_demoted'],
  ] as const)(
    'shows the remaining admins the OIDC trust policies of a %s admin and keeps them active',
    async (change, reason) => {
      const member = await insertAccount(owner);
      const admin = await insertAccount(owner);
      const orgX = randomUUID();
      const policy = await oidcPolicy(member, orgX, 'deploy');
      // Neither another organization's policy nor another admin's is the member's to review here.
      await oidcPolicy(member, randomUUID(), 'other org');
      await oidcPolicy(admin, orgX, 'other creator');

      await membership(member, orgX, change, [admin, member]);

      expect(await offboardedPolicies(member)).toEqual([
        {
          policyId: policy.id,
          org: orgX,
          name: 'deploy',
          issuer: 'https://idp.example.com',
          botUserId: policy.botUserId,
          createdBy: member,
          reason,
        },
      ]);
      expect(await flagNotices(admin)).toEqual([
        { org: orgX, oidcPolicies: 1, oidcPolicyIds: [policy.id] },
      ]);
      expect(await flagNotices(member)).toEqual([]);
      expect(await policyStatus(policy.id)).toBe('active');
    }
  );

  it('audits the OIDC trust policies of a blocked account', async () => {
    const accountId = await insertAccount(owner);
    const policy = await oidcPolicy(accountId, randomUUID(), 'deploy');
    expect((await operation('revoke', accountId, 'access_block', 4)).outcome).toBe('applied');
    expect(await offboardedPolicies(accountId)).toEqual([
      expect.objectContaining({ policyId: policy.id, reason: 'access_block' }),
    ]);
    expect(await policyStatus(policy.id)).toBe('active');
  });

  it('audits the OIDC trust policies of a deleted account, and its later removal notifies the admins', async () => {
    const accountId = await insertAccount(owner);
    const admin = await insertAccount(owner);
    const orgId = randomUUID();
    const policy = await oidcPolicy(accountId, orgId, 'deploy');
    expect((await operation('revoke', accountId, 'account_deleted', 4)).outcome).toBe('applied');
    expect(await offboardedPolicies(accountId)).toEqual([
      expect.objectContaining({ policyId: policy.id, reason: 'account_deleted' }),
    ]);

    expect((await membership(accountId, orgId, 'removed', [admin])).outcome).toBe('no_subject');
    expect(await flagNotices(admin)).toEqual([
      { org: orgId, oidcPolicies: 1, oidcPolicyIds: [policy.id] },
    ]);
    expect(await policyStatus(policy.id)).toBe('active');
  });

  it('counts the bot keys a deletion flagged when the removal arrives after it', async () => {
    const accountId = await insertAccount(owner);
    const admin = await insertAccount(owner);
    const orgId = randomUUID();
    const botKey = async (org: string, flaggedDaysAgo: number | null) => {
      const { rows } = await owner.query<{ stops_at: string | null }>(
        `INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience,
           scope, gate_pass_id, created_at, expires_at, status, flagged_at)
         VALUES ($1, $2, 'bot', $3, 'wxyz', 'uts', 'uts:probe.read', $4, now() - interval '20 days',
           now() + interval '30 days',
           CASE WHEN $5::integer IS NULL THEN 'active' ELSE 'flagged' END::uts.bot_key_status,
           now() - make_interval(days => $5::integer))
         RETURNING to_char((flagged_at + interval '168 hours') AT TIME ZONE 'UTC',
           'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS stops_at`,
        [
          org,
          accountId,
          randomBytes(32),
          await insertGatePass(owner, accountId, 'bot_key_create'),
          flaggedDaysAgo,
        ]
      );
      return rows[0].stops_at;
    };
    // The deletion flags the active key. Another was flagged before, and a third already stopped.
    await botKey(orgId, null);
    const firstStop = await botKey(orgId, 2);
    await botKey(orgId, 8);
    // A key of another organization stays out of this organization's notice.
    await botKey(randomUUID(), null);
    expect((await operation('revoke', accountId, 'account_deleted', 4)).outcome).toBe('applied');

    expect((await membership(accountId, orgId, 'removed', [admin])).outcome).toBe('no_subject');

    expect(await flagNotices(admin)).toEqual([{ org: orgId, flaggedKeys: 2, stopsAt: firstStop }]);
  });

  it('ends a grant whose scope a demoted member no longer holds', async () => {
    const member = await insertAccount(owner);
    const org = randomUUID();
    const x = await orgCredentials(member, org);
    await owner.query('UPDATE uts.refresh_grants SET allowed_scopes = $2 WHERE id = $1', [
      x.grant,
      ['git-token-service:bitbucket.code-review.pull-request'],
    ]);
    const answer = await membership(member, org, 'demoted');
    expect(answer).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'grant', id: x.grant }),
      ]),
    });
    expect(await orgStatuses(member)).toMatchObject({
      [x.grant]: 'revoked:member_removed',
      [x.pat]: 'active',
      [x.workflow]: 'active',
    });
  });

  it('flags only the bot keys of a demoted member', async () => {
    const member = await insertAccount(owner);
    const admin = await insertAccount(owner);
    const orgX = randomUUID();
    const x = await orgCredentials(member, orgX);
    const demoted = await membership(member, orgX, 'demoted', [admin]);
    expect(demoted).toEqual({
      outcome: 'applied',
      feedEntries: [expect.objectContaining({ kind: 'sandbox_grant', id: x.sandbox })],
    });
    expect(await orgStatuses(member)).toEqual({
      [x.pat]: 'active',
      [x.botKey]: 'flagged',
      [x.grant]: 'active',
      [x.workflow]: 'active',
      [x.sandbox]: 'ended',
      [x.lease]: 'live',
    });
    expect(await flagNotices(admin)).toEqual([
      { org: orgX, flaggedKeys: 1, stopsAt: expect.any(String) },
    ]);
    expect((await auditTypes(member)).map(row => row.event_type)).toContain(
      'ai.kilo.uts.org_member.demoted'
    );
  });

  it('records an account UTS does not hold as no_subject, without a tombstone', async () => {
    const subject = `oauth/absent-${randomUUID()}`;
    const operationId = randomUUID();
    const orgId = randomUUID();
    expect(await membership(subject, orgId, 'removed', [], operationId)).toEqual({
      outcome: 'no_subject',
      feedEntries: [],
    });
    expect(await membership(subject, orgId, 'removed', [], operationId)).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    const tombstones = await owner.query(
      'SELECT 1 FROM uts.subject_tombstones WHERE subject = $1',
      [subject]
    );
    expect(tombstones.rowCount).toBe(0);
  });

  it('refuses a workload other than Web', async () => {
    const member = await insertAccount(owner);
    await expect(
      subjects.syncMembershipRemoval({
        environment,
        workload: 'o11y',
        request: {
          operation_id: randomUUID(),
          subject: member,
          actor: 'system:proof',
          source_version: 1,
          org_id: randomUUID(),
          change: 'removed',
          notify: [],
        },
      })
    ).rejects.toMatchObject({ sqlState: '22023' });
  });
});

describe('round-1 review fixes', () => {
  const email = (subject: string, address: string, version: number) =>
    subjects.syncPrimaryEmail({
      environment,
      workload,
      operationId: randomUUID(),
      actor: 'system:scim',
      sourceVersion: version,
      subject,
      primaryEmail: address,
    });

  it('orders status and email by their own versions; revocations raise neither', async () => {
    const ended = await insertAccount(owner);
    expect((await operation('end-browser-sessions', ended, 'staff_signout', 6)).outcome).toBe(
      'already_applied'
    );
    expect((await operation('revoke', ended, 'access_block', 5)).outcome).toBe('applied');
    expect(await accountRow(ended)).toMatchObject({ status: 'blocked', status_version: 5n });

    const recovered = await insertAccount(owner);
    expect((await operation('revoke', recovered, 'account_recovery', 6)).outcome).toBe('applied');
    const address = `${randomBytes(5).toString('hex')}@example.com`;
    expect((await email(recovered, address, 5)).outcome).toBe('applied');
    expect(await accountRow(recovered)).toMatchObject({ status_version: 0n, email_version: 5n });

    const emailed = await insertAccount(owner);
    expect((await email(emailed, `${randomBytes(5).toString('hex')}@example.com`, 6)).outcome).toBe(
      'applied'
    );
    expect((await operation('revoke', emailed, 'access_block', 5)).outcome).toBe('applied');
    expect(await accountRow(emailed)).toMatchObject({
      status: 'blocked',
      status_version: 5n,
      email_version: 6n,
    });
  });

  it("refuses a session issued before the account's revoked_before after the feed row expired", async () => {
    const accountId = await insertAccount(owner);
    const reader = new IdentityStore(await db.connect('uts_app_a'));
    const sessions = identityStoreWebSessions(reader, {
      orgs: async () => {
        throw new Error('unexpected orgs call');
      },
      sso: async () => {
        throw new Error('unexpected sso call');
      },
    });
    const live = (handle: Buffer) =>
      sessions.read({
        handleHash: handle,
        assertion: {
          jkt: randomBytes(32),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
    await owner.query(
      "UPDATE uts.accounts SET revoked_before = now() - interval '1 minute' WHERE id = $1",
      [accountId]
    );
    const oldHandle = randomBytes(32);
    const oldSession = await insertBrowserSession(owner, accountId);
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash = $2, handle_issued_at = now() - interval '2 minutes', handle_auth_time = now(), handle_amr = '{passkey}' WHERE id = $1",
      [oldSession, oldHandle]
    );
    expect(
      (await owner.query('SELECT status FROM uts.accounts WHERE id = $1', [accountId])).rows
    ).toEqual([{ status: 'active' }]);
    expect(
      (
        await owner.query(
          "SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1",
          [accountId]
        )
      ).rowCount
    ).toBe(0);
    expect(await live(oldHandle)).toEqual({ outcome: 'invalid_session' });
    const newHandle = randomBytes(32);
    const newSession = await insertBrowserSession(owner, accountId);
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash = $2, handle_issued_at = now() + interval '1 second', handle_auth_time = now(), handle_amr = '{passkey}' WHERE id = $1",
      [newSession, newHandle]
    );
    expect(await live(newHandle)).toMatchObject({ outcome: 'active' });
  });

  it('refuses a WorkOS identity outside the SSO tie, without one, or on an inactive connection', async () => {
    const orgId = randomUUID();
    const otherOrg = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const [own, foreign, retired] = [randomUUID(), randomUUID(), randomUUID()].map(
      id => `conn_${id}`
    );
    const domain = `tie-${randomUUID()}.example.com`;
    const tiedRequest = (overrides: Partial<AccountImportRequest>) =>
      importRequest({ primary_email: `${randomUUID()}@${domain}`, ...overrides });
    await syncSso(orgId, workosOrg, [own, retired], 1, [domain]);
    await syncSso(orgId, workosOrg, [own], 2, [domain]);
    await syncSso(otherOrg, `org_${randomUUID()}`, [foreign], 1);
    const workos = (connection: string) => ({
      provider: 'workos' as const,
      provider_subject: `prof_${randomUUID()}`,
      verified_email: null,
      workos_connection_id: connection,
      linked_at: '2025-01-01T00:00:00Z',
    });
    const tie = (connection: string) => ({
      app_organization_id: orgId,
      workos_organization_id: workosOrg,
      workos_connection_id: connection,
      role: 'member' as const,
    });
    const refused = { outcome: 'refused', error: 'sso_authority_mismatch' };
    expect(await importAccount(tiedRequest({ verified_identities: [workos(own)] }))).toEqual(
      refused
    );
    expect(
      await importAccount(
        tiedRequest({ verified_identities: [workos(foreign)], sso_authority: tie(own) })
      )
    ).toEqual(refused);
    expect(
      await importAccount(
        tiedRequest({ verified_identities: [workos(retired)], sso_authority: tie(own) })
      )
    ).toEqual(refused);
    expect(await importAccount(tiedRequest({ sso_authority: tie(retired) }))).toEqual(refused);
    // The organization did not verify this address's domain.
    expect(
      await importAccount(
        importRequest({ verified_identities: [workos(own)], sso_authority: tie(own) })
      )
    ).toEqual(refused);
    expect(
      await importAccount(
        tiedRequest({ verified_identities: [workos(own)], sso_authority: tie(own) })
      )
    ).toEqual({ outcome: 'imported' });
  });

  it('keeps a revoked CI trust policy and an ended sandbox grant final', async () => {
    const accountId = await insertAccount(owner);
    await owner.query(
      `INSERT INTO uts.sandbox_grants (account_id, sandbox_session_id, authorization_id, allocation_id, allowed_scopes, expires_at, status, ended_at)
       VALUES ($1, $2, $3, $4, '{uts:probe.read}', now() + interval '1 hour', 'ended', now())`,
      [accountId, randomUUID(), `auth-${randomUUID()}`, `alloc-${randomUUID()}`]
    );
    await owner.query(
      `INSERT INTO uts.ci_trust_policies (account_id, gate_pass_id, repository, repository_id,
         audience, scopes, status, revoked_at)
       VALUES ($1, $2, 'kilo/e2e', 1, 'uts', '{uts:probe.read}', 'revoked', now())`,
      [accountId, await insertGatePass(owner, accountId, 'ci_policy_create')]
    );
    for (const table of ['sandbox_grants', 'ci_trust_policies']) {
      expect(
        await sqlStateOf(() =>
          owner.query(`UPDATE uts.${table} SET status = 'active' WHERE account_id = $1`, [
            accountId,
          ])
        )
      ).toBe('23514');
    }
  });
});

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const device: DeviceContext = {
  label: 'Kilo CLI',
  platform: 'linux',
  clientIp: '198.51.100.7',
  asn: 64501,
  country: 'FR',
  city: 'Paris',
};

/** A device code the account approved from a fresh browser session; returns the device code. */
async function approvedDeviceCode(
  accountId: string,
  method: 'oauth' | 'email_code' = 'oauth'
): Promise<string> {
  const code = token();
  const userCodeHash = randomBytes(32);
  expect(
    await signIn.createDeviceCode({
      deviceCodeHash: sha256(code),
      userCodeHash,
      clientId: 'kilo-cli',
      scopes: ['gateway:models.read'],
      orgId: null,
      network: {
        userAgent: 'test browser',
        clientIp: `10.${randomBytes(3).join('.')}`,
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    })
  ).toMatchObject({ outcome: 'created' });
  const {
    rows: [{ id: deviceCodeId }],
  } = await owner.query<{ id: string }>(
    'SELECT id FROM uts.device_codes WHERE device_code_hash = $1',
    [sha256(code)]
  );
  const cookie = token();
  await owner.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), ARRAY[$3::uts.auth_method], now() + interval '14 days', now() + interval '29 days')`,
    [accountId, sha256(cookie), method]
  );
  expect(
    await signIn.decideDeviceCode({
      environment,
      userCodeHash,
      deviceCodeId,
      sessionTokenHash: sha256(cookie),
      clientIp: '192.0.2.10',
      source: 'typed',
      approve: true,
    })
  ).toBe('approved');
  return code;
}

function deviceExchange(code: string) {
  return signIn.exchangeDeviceCode({
    environment,
    deviceCodeHash: sha256(code),
    clientId: 'kilo-cli',
    firstParty: {
      clientClass: 'desktop',
      proof: proofOf(randomBytes(32)),
      grantId: randomUUID(),
      device,
    },
    refreshTokenHash: sha256(token()),
    scopes: null,
    resources: null,
  });
}

/** A first-party authorization code of the account, not yet exchanged; returns its exchange. */
async function freshCode(accountId: string) {
  const code = token();
  const challenge = sha256(token()).toString('base64url');
  const jkt = randomBytes(32);
  expect(
    await grants.issueCode({
      environment,
      codeHash: sha256(code),
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
      accountId,
      browserSessionId: null,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      codeChallenge: challenge,
      authTime: new Date(),
      amr: ['passkey'],
    })
  ).toMatchObject({ outcome: 'issued' });
  return () =>
    grants.exchangeCode({
      environment,
      codeHash: sha256(code),
      clientId: 'kilo-cli',
      redirectUri: 'http://127.0.0.1:4100/callback',
      codeChallenge: challenge,
      binding: {
        kind: 'first_party',
        proof: proofOf(jkt),
        clientClass: 'desktop',
        device,
      },
      grantId: randomUUID(),
      refreshTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    });
}

/** An active third-party consent of the account, and the client it names. */
async function activeConsent(accountId: string) {
  const clientId = `https://client.example.com/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
       fetched_at, cache_expires_at)
     VALUES ($1, 'Test client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 day')`,
    [clientId]
  );
  await owner.query(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, '{uts:probe.read}', $3)`,
    [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
  );
  return clientId;
}

describe('round-2 review fixes', () => {
  it.each(['account_recovery', 'account_reset', 'access_block'] as const)(
    'a %s revocation stops an approved device code, an unexchanged code, the consents and the bot keys',
    async reason => {
      const accountId = await insertAccount(owner);
      const adminId = await insertAccount(owner);
      const orgId = randomUUID();
      authorityFixture.member(accountId, orgId, 'member');
      authorityFixture.member(adminId, orgId, 'admin');
      await owner.query(
        `INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience,
           scope, gate_pass_id, expires_at)
         VALUES ($1, $2, 'bot', $3, 'wxyz', 'uts', 'uts:probe.read', $4, now() + interval '30 days')`,
        [
          orgId,
          accountId,
          randomBytes(32),
          await insertGatePass(owner, accountId, 'bot_key_create'),
        ]
      );
      const deviceCode = await approvedDeviceCode(accountId);
      const exchangeCode = await freshCode(accountId);
      const clientId = await activeConsent(accountId);

      const revoked = await operation('revoke', accountId, reason, 1);
      expect(revoked.outcome).toBe('applied');

      // Neither pending credential becomes a grant dated after `revoked_before`.
      expect((await deviceExchange(deviceCode)).outcome).toBe('access_denied');
      expect((await exchangeCode()).outcome).toBe('invalid_grant');
      // GET /authorize finds no consent to approve with, so the user consents again.
      expect(
        await identityStoreThirdParty(
          new IdentityStore(app),
          authorityFixture.orgs,
          authorityFixture.sso
        ).findConsent({
          accountId,
          clientId,
          orgId: null,
          scopes: ['uts:probe.read'],
        })
      ).toBeNull();
      // The organization's key stays the organization's: flagged, with no notice, because UTS
      // no longer reads which accounts administer the organization.
      const keys = await owner.query<{ status: string }>(
        'SELECT status::text FROM uts.org_bot_keys WHERE created_by = $1',
        [accountId]
      );
      expect(keys.rows).toEqual([{ status: 'flagged' }]);
      const notices = await owner.query(
        "SELECT 1 FROM uts.notices WHERE account_id = $1 AND kind = 'bot_key_flagged'",
        [adminId]
      );
      expect(notices.rowCount).toBe(0);
      const audit = await owner.query<{ event_type: string; data: Record<string, unknown> }>(
        `SELECT event_type, event #> '{data,attributes}' AS data FROM uts.audit_events
         WHERE account_id = $1 ORDER BY id`,
        [accountId]
      );
      expect(audit.rows.map(row => row.event_type).slice(-2)).toEqual([
        'ai.kilo.uts.bot_key.flagged',
        'ai.kilo.uts.subject.revoked',
      ]);
      expect(audit.rows.at(-1)?.data).toMatchObject({
        deviceCodes: 1,
        authorizationCodes: 1,
        consents: 1,
        flaggedBotKeys: 1,
      });
    }
  );

  it('revokes an account holding an approved SSO-organization device code', async () => {
    const accountId = await insertAccount(owner);
    const deviceCodeHash = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.device_codes
         (device_code_hash, user_code_hash, client_id, scopes, expires_at, status, account_id,
          gate_pass_id, approved_at, auth_time, amr, org_id, selected_sso_connection,
          selected_sso_organization, selected_sso_activation)
       VALUES ($1, $2, 'kilo-cli', '{kilo-api:permission-policy.read}',
               now() + interval '10 minutes', 'approved', $3, $4, now(), now(),
               '{sso,device_grant}', $5, 'conn_1', 'org_1', $6)`,
      [
        deviceCodeHash,
        randomBytes(32),
        accountId,
        await insertGatePass(owner, accountId, 'device_approve'),
        randomUUID(),
        randomUUID(),
      ]
    );
    expect(await operation('revoke', accountId, 'access_block', 1)).toMatchObject({
      outcome: 'applied',
    });
    const stored = await owner.query<{
      status: string;
      selected_sso_connection: string | null;
      selected_sso_organization: string | null;
      selected_sso_activation: string | null;
    }>(
      `SELECT status, selected_sso_connection, selected_sso_organization, selected_sso_activation
       FROM uts.device_codes WHERE device_code_hash = $1`,
      [deviceCodeHash]
    );
    expect(stored.rows).toEqual([
      {
        status: 'denied',
        selected_sso_connection: null,
        selected_sso_organization: null,
        selected_sso_activation: null,
      },
    ]);
  });

  it('refuses a code approved before a subject reset and lets a fresh sign-in through', async () => {
    const accountId = await insertAccount(owner);
    const redirectUri = 'http://127.0.0.1:4100/callback';
    const issue = (authTime: Date, browserSessionId: string | null = null) => {
      const code = token();
      const challenge = sha256(token()).toString('base64url');
      const jkt = randomBytes(32);
      const codeHash = sha256(code);
      return {
        issue: grants.issueCode({
          environment,
          codeHash,
          client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
          accountId,
          browserSessionId,
          redirectUri,
          audiences: ['gateway'],
          scopes: ['gateway:models.read'],
          orgId: null,
          codeChallenge: challenge,
          authTime,
          amr: ['passkey'],
        }),
        redeem: () =>
          grants.exchangeCode({
            environment,
            codeHash,
            clientId: 'kilo-cli',
            redirectUri,
            codeChallenge: challenge,
            binding: {
              kind: 'first_party',
              proof: proofOf(jkt),
              clientClass: 'desktop',
              device,
            },
            grantId: randomUUID(),
            refreshTokenHash: sha256(token()),
            scopes: null,
            resources: null,
          }),
      };
    };
    const beforeReset = new Date(Date.now() - 3_600_000);
    expect((await operation('revoke', accountId, 'account_reset', 1)).outcome).toBe('applied');

    // A browser approval taken before the reset: the code statement refuses it.
    const stale = issue(beforeReset);
    await expect(stale.issue).resolves.toEqual({ outcome: 'access_denied' });

    // The same code inserted after the reset's sweep, as a racing approval that lands late does:
    // redeeming it must not mint a grant dated before the reset.
    const racedCode = token();
    const racedChallenge = sha256(token()).toString('base64url');
    const racedJkt = randomBytes(32);
    const racedHash = sha256(racedCode);
    await owner.query(
      `INSERT INTO uts.authorization_codes
       (code_hash, client_id, client_kind, account_id, redirect_uri, scopes, code_challenge,
         dpop_jkt, auth_time, amr, expires_at)
       VALUES ($1, 'kilo-cli', 'first_party', $2, $3, ARRAY['gateway:models.read'], $4, $5, $6,
         '{passkey}', now() + interval '60 seconds')`,
      [racedHash, accountId, redirectUri, racedChallenge, racedJkt, beforeReset]
    );
    await expect(
      grants.exchangeCode({
        environment,
        codeHash: racedHash,
        clientId: 'kilo-cli',
        redirectUri,
        codeChallenge: racedChallenge,
        binding: {
          kind: 'first_party',
          proof: proofOf(racedJkt),
          clientClass: 'desktop',
          device,
        },
        grantId: randomUUID(),
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });

    // A sign-in after the reset issues and redeems normally.
    const fresh = issue(new Date(Date.now() + 1_000));
    await expect(fresh.issue).resolves.toMatchObject({ outcome: 'issued' });
    await expect(fresh.redeem()).resolves.toMatchObject({ outcome: 'issued' });

    // A browser session that has expired cannot mint a code, whatever the request asks for.
    const expiredSessionId = await insertBrowserSession(owner, accountId);
    await owner.query(
      "UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
      [expiredSessionId]
    );
    const expired = issue(new Date(Date.now() + 2_000), expiredSessionId);
    await expect(expired.issue).resolves.toEqual({ outcome: 'access_denied' });
  });

  it('drops the old address as an email sign-in method, and waits for an address another subject still holds', async () => {
    const first = await insertAccount(owner);
    const second = await insertAccount(owner);
    const firstEmail = (
      await owner.query<{ primary_email: string }>(
        'SELECT primary_email FROM uts.accounts WHERE id = $1',
        [first]
      )
    ).rows[0].primary_email;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [first, firstEmail, firstEmail]
    );
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject) VALUES ($1, 'google', $2)`,
      [first, randomUUID()]
    );
    const sync = (subject: string, email: string, version: number) =>
      subjects.syncPrimaryEmail({
        environment,
        workload,
        operationId: randomUUID(),
        actor: 'system:scim',
        sourceVersion: version,
        subject,
        primaryEmail: email,
      });
    // A mailbox move delivered before the move that frees the address: the outbox retries it.
    expect(await sync(second, firstEmail, 1)).toEqual({
      outcome: 'retry_later',
      error: 'email_taken',
    });
    expect((await sync(first, `moved-${randomUUID()}@example.com`, 1)).outcome).toBe('applied');
    // The old mailbox no longer signs in to the first account.
    const methods = await owner.query(
      `SELECT 1 FROM uts.sign_in_methods WHERE provider = 'email' AND provider_subject = $1`,
      [firstEmail]
    );
    expect(methods.rowCount).toBe(0);
    expect((await sync(second, firstEmail, 1)).outcome).toBe('applied');
  });

  it('waits while another account still signs in by email with the address', async () => {
    const holder = await insertAccount(owner);
    const mover = await insertAccount(owner);
    const address = `kept-${randomUUID()}@example.com`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [holder, address, address]
    );
    expect(
      await subjects.syncPrimaryEmail({
        environment,
        workload,
        operationId: randomUUID(),
        actor: 'system:scim',
        sourceVersion: 1,
        subject: mover,
        primaryEmail: address,
      })
    ).toEqual({ outcome: 'retry_later', error: 'email_taken' });
  });
});

describe('round-3 review fixes', () => {
  const deps = (): SubjectDeps => ({
    environment,
    rpId: 'localhost',
    subjects: work => work(subjects),
    publish: async () => 'published',
  });

  const sessionStatuses = async (ids: readonly string[]) => {
    const { rows } = await owner.query<{ id: string; status: string }>(
      'SELECT id, status::text FROM uts.browser_sessions WHERE id = ANY ($1) ORDER BY id',
      [ids]
    );
    return Object.fromEntries(rows.map(row => [row.id, row.status]));
  };

  it('ends the browser sessions of the directory mailbox move Web delivers', async () => {
    const accountId = await insertAccount(owner);
    const sessions = [
      await insertBrowserSession(owner, accountId),
      await insertBrowserSession(owner, accountId),
    ];
    const operationId = randomUUID();
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: operationId,
          subject: accountId,
          reason: 'scim_mailbox_move',
          actor: 'system:scim-mailbox-move',
          source_version: 1,
        },
        'web'
      )
    ).toEqual({ outcome: 'applied', operationId });
    expect(await sessionStatuses(sessions)).toEqual({
      [sessions[0]]: 'revoked',
      [sessions[1]]: 'revoked',
    });
    // The reason belongs to the directory sync's system actor alone.
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: randomUUID(),
          subject: accountId,
          reason: 'scim_mailbox_move',
          actor: `user:${accountId}`,
          source_version: 2,
        },
        'web'
      )
    ).toEqual({ outcome: 'refused', error: 'reason_not_allowed' });
  });

  it('ends sessions for a user and a staff sign out after an authority hold committed', async () => {
    const accountId = await insertAccount(owner);
    await insertBrowserSession(owner, accountId);
    const effectId = randomUUID();
    const prepared = await subjects.authorityHold({
      environment,
      workload,
      action: 'prepare',
      request: {
        subject: accountId,
        intent_id: randomUUID(),
        predecessor_version: 0,
        mutation_digest: 'a'.repeat(64),
        effects: [
          {
            kind: 'end-browser-sessions',
            body: {
              operation_id: effectId,
              subject: accountId,
              reason: 'staff_signout',
              actor,
              source_version: 1,
            },
          },
        ],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(`hold answered ${prepared.outcome}`);
    // A hold that is still prepared keeps fencing the sign out, as before.
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: randomUUID(),
          subject: accountId,
          reason: 'sign_out',
          actor: `user:${accountId}`,
          source_version: 0,
        },
        'web'
      )
    ).toEqual({ outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS });
    expect(
      (await operation('end-browser-sessions', accountId, 'staff_signout', 1, effectId)).outcome
    ).toBe('applied');
    expect(
      await subjects.authorityHold({
        environment,
        workload,
        action: 'commit',
        request: {
          subject: accountId,
          intent_id: prepared.intent_id,
          batch_digest: prepared.batch_digest,
        },
      })
    ).toMatchObject({ outcome: 'committed' });

    const own = [
      await insertBrowserSession(owner, accountId),
      await insertBrowserSession(owner, accountId),
    ];
    const signOutId = randomUUID();
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: signOutId,
          subject: accountId,
          reason: 'sign_out',
          actor: `user:${accountId}`,
          source_version: 0,
        },
        'web'
      )
    ).toEqual({ outcome: 'applied', operationId: signOutId });
    expect(await sessionStatuses(own)).toEqual({
      [own[0]]: 'revoked',
      [own[1]]: 'revoked',
    });

    const staff = [
      await insertBrowserSession(owner, accountId),
      await insertBrowserSession(owner, accountId),
    ];
    const staffId = randomUUID();
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: staffId,
          subject: accountId,
          reason: 'staff_signout',
          actor: 'admin:staff-1',
          source_version: 0,
        },
        'web'
      )
    ).toEqual({ outcome: 'applied', operationId: staffId });
    expect(await sessionStatuses(staff)).toEqual({
      [staff[0]]: 'revoked',
      [staff[1]]: 'revoked',
    });
    // A versioned, unplanned staff sign out stays on the planned-effect path and remains fenced.
    expect(
      await runSubjectOperation(
        deps(),
        'end-browser-sessions',
        {
          operation_id: randomUUID(),
          subject: accountId,
          reason: 'staff_signout',
          actor: 'admin:staff-1',
          source_version: 2,
        },
        'web'
      )
    ).toEqual({ outcome: 'unavailable', retryAfterSeconds: RETRY_AFTER_SECONDS });
  });

  it('reads the credential-recovery flag from the locked account row', async () => {
    const google = {
      provider: 'google' as const,
      provider_subject: randomUUID(),
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    };
    const request = importRequest({
      verified_identities: [google],
      passkeys: [
        {
          credential_id: randomBytes(32).toString('base64url'),
          public_key: randomBytes(77).toString('base64url'),
          sign_count: 0,
          transports: ['internal'],
          backup_eligible: false,
          backed_up: false,
          aaguid: null,
          name: 'Synthetic passkey',
          user_handle: randomBytes(32).toString('base64url'),
          created_at: '2025-01-02T03:04:05Z',
        },
      ],
      source_version: 2,
    });
    const subject = request.app_user_id;
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });

    const blocker = await db.connectAsOwner();
    try {
      await blocker.query('BEGIN');
      const { rows } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('SELECT 1 FROM uts.accounts WHERE id = $1 FOR UPDATE', [subject]);
      await blocker.query(
        `UPDATE uts.accounts
         SET status = 'blocked', blocked_at = now(), credential_recovery_required = true
         WHERE id = $1`,
        [subject]
      );
      const removal = subjects.syncCredentialRemoval({
        environment,
        workload,
        request: {
          operation_id: randomUUID(),
          subject,
          actor,
          source_version: 3,
          credential: {
            kind: 'identity',
            provider: 'google',
            provider_subject: google.provider_subject,
          },
          assurance: { kind: 'not_attested' },
        },
      });
      await waitForLockWaiters(owner, rows[0].pid, 1);
      await blocker.query('COMMIT');
      // The remaining passkey keeps the account usable, so only the quarantine the blocker wrote
      // can refuse this removal: the decision must read the flag under the row lock.
      await expect(removal).resolves.toMatchObject({
        outcome: 'refused',
        error: 'credential_recovery_required',
      });
    } finally {
      await blocker.end();
    }
  });

  it('preserves blocked_account when replaying an account_deleted revocation', async () => {
    const accountId = await insertAccount(owner);
    const opId = randomUUID();
    const first = await operation('revoke', accountId, 'account_deleted', 1, opId);
    if (first.outcome !== 'applied') throw new Error(`expected applied, got ${first.outcome}`);
    expect(first.feedEntries.some(entry => entry.kind === 'blocked_account')).toBe(true);
    const replay = await operation('revoke', accountId, 'account_deleted', 1, opId);
    if (replay.outcome !== 'already_applied') {
      throw new Error(`expected already_applied, got ${replay.outcome}`);
    }
    expect(replay.feedEntries.some(entry => entry.kind === 'blocked_account')).toBe(true);
  });

  it('strips stale blocked_account when replaying a credential removal after staff clear', async () => {
    const googleSubject = randomUUID();
    const request = importRequest({
      verified_identities: [
        {
          provider: 'google',
          provider_subject: googleSubject,
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ],
      passkeys: [],
      source_version: 1,
    });
    const subject = request.app_user_id;
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    const opId = randomUUID();
    const removalRequest = {
      operation_id: opId,
      subject,
      actor,
      source_version: 2,
      credential: {
        kind: 'identity' as const,
        provider: 'google' as const,
        provider_subject: googleSubject,
      },
      assurance: { kind: 'not_attested' as const },
    };
    const first = await subjects.syncCredentialRemoval({
      environment,
      workload,
      request: removalRequest,
    });
    if (first.outcome !== 'refused') throw new Error(`expected refused, got ${first.outcome}`);
    expect(first.feedEntries.some(entry => entry.kind === 'blocked_account')).toBe(true);
    await owner.query(
      `UPDATE uts.accounts SET status = 'active', blocked_at = NULL, credential_recovery_required = false WHERE id = $1`,
      [subject]
    );
    const replay = await subjects.syncCredentialRemoval({
      environment,
      workload,
      request: removalRequest,
    });
    if (replay.outcome !== 'refused') throw new Error(`expected refused, got ${replay.outcome}`);
    expect(replay.feedEntries.some(entry => entry.kind === 'blocked_account')).toBe(false);
  });

  it('includes still-live browser revocations when a fresh end-browser-sessions follows an unpublished one', async () => {
    const accountId = await insertAccount(owner);
    const addBrowserSession = async () => {
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
         VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '30 days')
         RETURNING id`,
        [accountId, randomBytes(32)]
      );
      return rows[0]!.id;
    };
    const firstSession = await addBrowserSession();
    const first = await operation('end-browser-sessions', accountId, 'sign_out', 0, randomUUID());
    if (first.outcome !== 'applied') throw new Error(`expected applied, got ${first.outcome}`);
    expect(
      first.feedEntries.some(entry => entry.kind === 'session' && entry.id === firstSession)
    ).toBe(true);
    // A fresh confirmation with a new operation id and no intervening sign-in still carries the
    // live revocation entry so publication must succeed before UTS reports completion.
    const fresh = await operation('end-browser-sessions', accountId, 'sign_out', 0, randomUUID());
    if (fresh.outcome !== 'already_applied') {
      throw new Error(`expected already_applied, got ${fresh.outcome}`);
    }
    expect(
      fresh.feedEntries.some(entry => entry.kind === 'session' && entry.id === firstSession)
    ).toBe(true);
    // With an intervening browser sign-in, a fresh confirmation ends the new session AND still
    // republishes the earlier live browser revocation.
    const secondSession = await addBrowserSession();
    const afterSignIn = await operation(
      'end-browser-sessions',
      accountId,
      'sign_out',
      0,
      randomUUID()
    );
    if (afterSignIn.outcome !== 'applied') {
      throw new Error(`expected applied, got ${afterSignIn.outcome}`);
    }
    expect(
      afterSignIn.feedEntries.some(entry => entry.kind === 'session' && entry.id === firstSession)
    ).toBe(true);
    expect(
      afterSignIn.feedEntries.some(entry => entry.kind === 'session' && entry.id === secondSession)
    ).toBe(true);
    // Expired revocation entries are excluded from the publish batch.
    await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
    try {
      await owner.query(`DELETE FROM uts.revocations WHERE kind = 'session' AND subject_id = $1`, [
        firstSession,
      ]);
      await owner.query(
        `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
         VALUES ('session', $1, now() - interval '2 hours', now() - interval '1 minute')`,
        [firstSession]
      );
    } finally {
      await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
    }
    const afterExpiry = await operation(
      'end-browser-sessions',
      accountId,
      'sign_out',
      0,
      randomUUID()
    );
    if (afterExpiry.outcome !== 'already_applied') {
      throw new Error(`expected already_applied, got ${afterExpiry.outcome}`);
    }
    expect(
      afterExpiry.feedEntries.some(entry => entry.kind === 'session' && entry.id === firstSession)
    ).toBe(false);
    expect(
      afterExpiry.feedEntries.some(entry => entry.kind === 'session' && entry.id === secondSession)
    ).toBe(true);
  });
});

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

describe('browser-session feed entry plan', () => {
  it('probes the partial account indexes and joins revocations_kind_subject_key', async () => {
    const { sql: text, params } = liveBrowserSessionFeedEntriesQuery(
      createUtsDb(app),
      randomUUID()
    ).toSQL();
    await app.query('BEGIN');
    try {
      // With sequential scans off the planner must start from the subject's revoked rows through
      // the partial account indexes and probe revocations through its kind/subject unique index.
      await app.query('SET LOCAL enable_seqscan = off');
      const plan = await app.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        `EXPLAIN (FORMAT JSON) ${text}`,
        params
      );
      const nodes = planNodes(plan.rows[0]['QUERY PLAN'][0].Plan);
      const browser = nodes.filter(node => node['Relation Name'] === 'browser_sessions');
      const grants = nodes.filter(node => node['Relation Name'] === 'refresh_grants');
      const revocations = nodes.filter(node => node['Relation Name'] === 'revocations');
      expect(browser.length).toBeGreaterThan(0);
      expect(
        browser.every(node => node['Index Name'] === 'browser_sessions_account_revoked_idx')
      ).toBe(true);
      expect(grants.length).toBeGreaterThan(0);
      expect(
        grants.every(node => node['Index Name'] === 'refresh_grants_account_revoked_status_idx')
      ).toBe(true);
      expect(revocations.length).toBeGreaterThan(0);
      expect(revocations.every(node => node['Index Name'] === 'revocations_kind_subject_key')).toBe(
        true
      );
      expect(nodes.some(node => node['Node Type'] === 'Seq Scan')).toBe(false);
    } finally {
      await app.query('ROLLBACK');
    }
  });
});

describe('pending credentials a revocation must also end', () => {
  it('consumes the open sign-in codes and links for the account’s address on a reset', async () => {
    const accountId = await insertAccount(owner);
    const {
      rows: [{ primary_email: email }],
    } = await owner.query<{ primary_email: string }>(
      'SELECT primary_email FROM uts.accounts WHERE id = $1',
      [accountId]
    );
    const code = async (address: string, status: 'pending' | 'exhausted') => {
      const { rows } = await owner.query<{ id: string }>(
        `INSERT INTO uts.email_codes (purpose, email_hash, email, link_hash, code_hash, binder_hash,
           return_to, expires_at, attempts, status)
         VALUES ('sign_in', $1, $2, $3, $4, $5, '/', now() + interval '10 minutes', $6, $7)
         RETURNING id`,
        [
          randomBytes(32),
          address,
          randomBytes(32),
          randomBytes(32),
          randomBytes(32),
          status === 'exhausted' ? 5 : 0,
          status,
        ]
      );
      return rows[0].id;
    };
    const pending = await code(email, 'pending');
    const exhausted = await code(email, 'exhausted');
    const bystander = await code(`other-${email}`, 'pending');

    expect((await operation('revoke', accountId, 'account_reset', 1)).outcome).toBe('applied');
    const { rows } = await owner.query<{ id: string; status: string }>(
      'SELECT id, status::text FROM uts.email_codes WHERE id = ANY ($1::uuid[])',
      [[pending, exhausted, bystander]]
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: pending, status: 'consumed' },
        { id: exhausted, status: 'consumed' },
        { id: bystander, status: 'pending' },
      ])
    );
  });

  it('consumes sign-in codes when the reset runs under uts_import', async () => {
    const accountId = randomUUID();
    const email = `${accountId}@example.com`;
    await owner.query(
      'INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())',
      [accountId, email]
    );
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.email_codes (purpose, email_hash, email, link_hash, code_hash, binder_hash,
         return_to, expires_at, attempts, status)
       VALUES ('sign_in', $1, $2, $3, $4, $5, '/', now() + interval '10 minutes', 0, 'pending')
       RETURNING id`,
      [randomBytes(32), email, randomBytes(32), randomBytes(32), randomBytes(32)]
    );
    // Mirror reconciliation runs `applySubjectOperation` directly under `uts_import`
    // (without `store.applyOperation`'s `uts_app`-only `web_invalidation_floors` write).
    const importerStore = new IdentityStore(await db.connect('uts_import'));
    expect(
      (
        await importerStore.transaction(tx =>
          applySubjectOperation(tx, {
            environment,
            workload,
            operation: 'revoke',
            operationId: randomUUID(),
            subject: accountId,
            reason: 'account_reset',
            actor,
            sourceVersion: 1,
          })
        )
      ).outcome
    ).toBe('applied');
    const { rows: after } = await owner.query<{ status: string }>(
      'SELECT status::text FROM uts.email_codes WHERE id = $1',
      [rows[0].id]
    );
    expect(after).toEqual([{ status: 'consumed' }]);
  });
});

describe('browser-session feed entries under uts_import', () => {
  it('replays end-browser-sessions under uts_import without reading privileged columns', async () => {
    const accountId = randomUUID();
    await owner.query(
      'INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())',
      [accountId, `${accountId}@example.com`]
    );
    const { rows: sessions } = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '30 days')
       RETURNING id`,
      [accountId, randomBytes(32)]
    );
    const sessionId = sessions[0]!.id;
    // Mirror reconciliation runs `applySubjectOperation` directly under `uts_import`.
    const importerStore = new IdentityStore(await db.connect('uts_import'));
    const result = await importerStore.transaction(tx =>
      applySubjectOperation(tx, {
        environment,
        workload,
        operation: 'end-browser-sessions',
        operationId: randomUUID(),
        subject: accountId,
        reason: 'sign_out',
        actor,
        sourceVersion: 0,
      })
    );
    if (result.outcome !== 'applied') throw new Error(`expected applied, got ${result.outcome}`);
    expect(
      result.feedEntries.some(entry => entry.kind === 'session' && entry.id === sessionId)
    ).toBe(true);
    const fresh = await importerStore.transaction(tx =>
      applySubjectOperation(tx, {
        environment,
        workload,
        operation: 'end-browser-sessions',
        operationId: randomUUID(),
        subject: accountId,
        reason: 'sign_out',
        actor,
        sourceVersion: 0,
      })
    );
    if (fresh.outcome !== 'already_applied') {
      throw new Error(`expected already_applied, got ${fresh.outcome}`);
    }
    expect(
      fresh.feedEntries.some(entry => entry.kind === 'session' && entry.id === sessionId)
    ).toBe(true);
  });
});

describe('managed service account lifecycle without a uts.accounts row', () => {
  async function seedServiceAccountCredentials(orgId: string, serviceAccountId: string) {
    const adminId = await insertAccount(owner);
    const botKeyId = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.org_bot_keys
           (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at, bot_user_id)
         VALUES ($1, $2, 'sa-key', $3, 'abcd', 'kilo-gateway', 'kilo-gateway:inference', $4, now() + interval '30 days', $5)
         RETURNING id`,
        [
          orgId,
          adminId,
          randomBytes(32),
          await insertGatePass(owner, adminId, 'bot_key_create'),
          serviceAccountId,
        ]
      )
    ).rows[0].id;
    const policyId = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.oidc_trust_policies
           (org_id, bot_user_id, name, issuer, subject_pattern, created_by, gate_pass_id)
         VALUES ($1, $2, 'sa-oidc', 'https://idp.example.com', 'repo:acme/app', $3, $4)
         RETURNING id`,
        [
          orgId,
          serviceAccountId,
          adminId,
          await insertGatePass(owner, adminId, 'oidc_policy_create'),
        ]
      )
    ).rows[0].id;
    const clientId = `https://sa-client-${randomUUID().slice(0, 8)}.example.com/client.json`;
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES ($1, 'SA Client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 hour')`,
      [clientId]
    );
    const consentId = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents
           (account_id, client_id, org_id, scopes, gate_pass_id, service_account_id)
         VALUES ($1, $2, $3, '{kilo-gateway:inference}', $4, $5)
         RETURNING id`,
        [
          adminId,
          clientId,
          orgId,
          await insertGatePass(owner, adminId, 'third_party_approve'),
          serviceAccountId,
        ]
      )
    ).rows[0].id;
    const familyId = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_grant_families
           (account_id, client_id, consent_id, org_id, scopes, auth_time, amr, expires_at, service_account_id)
         VALUES ($1, $2, $3, $4, '{kilo-gateway:inference}', now(), '{oauth}', now() + interval '30 days', $5)
         RETURNING id`,
        [adminId, clientId, consentId, orgId, serviceAccountId]
      )
    ).rows[0].id;
    await owner.query(
      `INSERT INTO uts.third_party_refresh_tokens (family_id, token_hash, idle_expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [familyId, randomBytes(32)]
    );
    return { adminId, botKeyId, policyId, consentId, familyId };
  }

  it('revokes SA bot keys, OIDC policies, delegated families and consents on membership removal', async () => {
    const orgId = randomUUID();
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const creds = await seedServiceAccountCredentials(orgId, serviceAccountId);

    const res = await subjects.syncMembershipRemoval({
      environment,
      workload,
      request: {
        operation_id: randomUUID(),
        subject: serviceAccountId,
        actor: 'system:service-account-deletion',
        source_version: 5,
        org_id: orgId,
        change: 'removed',
        notify: [],
      },
    });
    expect(res.outcome).toBe('applied');
    if (res.outcome !== 'applied') throw new Error(`expected applied, got ${res.outcome}`);
    expect(res.feedEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'bot_key', id: creds.botKeyId }),
        expect.objectContaining({ kind: 'grant', id: creds.policyId }),
        expect.objectContaining({ kind: 'third_party_family', id: creds.familyId }),
      ])
    );
    expect(
      (
        await owner.query('SELECT status::text FROM uts.org_bot_keys WHERE id = $1', [
          creds.botKeyId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.oidc_trust_policies WHERE id = $1', [
          creds.policyId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.third_party_grant_families WHERE id = $1', [
          creds.familyId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.third_party_consents WHERE id = $1', [
          creds.consentId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
  });

  it('revokes SA credentials with subject cutoff, supports unblock without lingering blocked_account, and fences stale access_block versions', async () => {
    const orgId = randomUUID();
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const creds = await seedServiceAccountCredentials(orgId, serviceAccountId);

    const blocked = await operation('revoke', serviceAccountId, 'access_block', 10);
    expect(blocked.outcome).toBe('applied');
    if (blocked.outcome !== 'applied') throw new Error(`expected applied, got ${blocked.outcome}`);
    expect(blocked.feedEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'bot_key', id: creds.botKeyId }),
        expect.objectContaining({ kind: 'grant', id: creds.policyId }),
        expect.objectContaining({ kind: 'third_party_family', id: creds.familyId }),
        expect.objectContaining({ kind: 'subject', id: serviceAccountId }),
      ])
    );
    expect(blocked.feedEntries.some(entry => entry.kind === 'blocked_account')).toBe(false);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.org_bot_keys WHERE id = $1', [
          creds.botKeyId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.oidc_trust_policies WHERE id = $1', [
          creds.policyId,
        ])
      ).rows
    ).toEqual([{ status: 'revoked' }]);
    expect((await operation('unblock', serviceAccountId, 'access_unblock', 11)).outcome).toBe(
      'applied'
    );

    const postUnblock = await seedServiceAccountCredentials(orgId, serviceAccountId);
    const staleBlock = await operation('revoke', serviceAccountId, 'access_block', 10);
    expect(staleBlock).toEqual({ outcome: 'already_applied', feedEntries: [] });
    expect(
      (
        await owner.query('SELECT status::text FROM uts.org_bot_keys WHERE id = $1', [
          postUnblock.botKeyId,
        ])
      ).rows
    ).toEqual([{ status: 'active' }]);
    expect(
      (
        await owner.query('SELECT status::text FROM uts.oidc_trust_policies WHERE id = $1', [
          postUnblock.policyId,
        ])
      ).rows
    ).toEqual([{ status: 'active' }]);
  });
});
