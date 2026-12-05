import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  AccountImportRequest,
  CredentialRemovalRequest,
  SubjectOperation,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { type DeviceContext, type GrantStore, identityStoreGrants } from '../../src/grants/store';
import type { FeedEntry } from '../../src/revocation/entries';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import { type SignInStore, identityStoreSignIn } from '../../src/signin/store';
import { identityStoreSsoAuthority } from '../../src/subjects/authority';
import { type ImportRow, type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { identityStoreThirdParty } from '../../src/third-party/store';
import { TestDatabase, insertAccount, insertGatePass, sqlStateOf } from './harness';

/**
 * Identity import, authority sync, subject operations and the user-created event (migration 0014)
 * through the Worker's own statements (`src/subjects/store.ts`), run as the app login. Fixtures
 * that other slices write (sessions, grants, PATs, families, bot keys) are inserted as the owner.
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
  subjects = identityStoreSubjects(store);
  const importer = identityStoreSubjects(new IdentityStore(await db.connect('uts_import')));
  subjects.importAccount = importer.importAccount;
  signIn = identityStoreSignIn(store);
  grants = identityStoreGrants(store);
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

async function syncSso(
  orgId: string,
  workosOrg: string,
  connections: string[],
  version: number,
  domains: string[] = [],
  operationId: string = randomUUID()
) {
  return await subjects.syncSsoOrganization({
    environment,
    workload,
    operationId,
    actor: 'system:scim',
    sourceVersion: version,
    orgId,
    workosOrganizationId: workosOrg,
    workosConnectionIds: connections,
    verifiedDomains: domains,
    enforcement: 'required',
  });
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
      verified_email: null,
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
    const attempt = await client.query<{ outcome: string }>(
      `SELECT outcome FROM uts.sign_in_with_method('development', $1, $2, $3, true, NULL, 'oauth',
        $4, NULL, NULL, NULL, NULL, NULL, $5)`,
      [
        credential.provider,
        credential.provider_subject,
        request.primary_email,
        randomBytes(32),
        `uts_${'z'.repeat(26)}`,
      ]
    );
    return attempt.rows[0]?.outcome;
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
    for (const snapshot of [base, { ...base, verified_identities: [], source_version: 4 }]) {
      expect(await importAccount(snapshot)).toEqual({
        outcome: 'refused',
        error: 'credential_recovery_required',
      });
    }
    expect(await accountRow(id)).toBeNull();
    expect(await importAccount({ ...base, passkeys: [passkey()] })).toEqual({
      outcome: 'imported',
    });
    expect(
      await importAccount({
        ...base,
        verified_identities: [imported(replacement, legacy.provider_subject)],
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
    ).toBe('link_required');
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
    'contains a snapshot at version %s that arrived after Web removed the final passkey',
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
      expect(answer).toMatchObject({
        outcome: 'refused',
        error: 'credential_recovery_required',
        feedEntries: expect.arrayContaining([expect.objectContaining({ kind: 'subject', id })]),
      });
      expect(await removal(id, event, 8, op)).toEqual(answer);
      expect(await accountRow(id)).toMatchObject({
        status: 'blocked',
        revoked_before: expect.any(Date),
      });
      expect(await signInAs(request, google)).toBe('account_blocked');
      const audit = await owner.query(
        `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
      WHERE account_id = $1 AND event_type = 'ai.kilo.uts.credential_removal.synced'`,
        [id]
      );
      expect(audit.rows).toEqual([
        {
          attributes: expect.objectContaining({
            removed: false,
            strongestClassLost: 'passkey',
            downgradeAssurance: 'not_attested',
          }),
        },
      ]);
    }
  );

  it('uses qualifying SSO, not just a stored provider label, to preserve strength in either order', async () => {
    const org = randomUUID();
    const domain = `fixture-${randomUUID()}.example.com`;
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    await syncSso(org, workosOrg, [connection], 1, [domain]);
    const removed = identity('workos');
    for (const qualifies of [false, true]) {
      for (const removeFirst of [false, true]) {
        const request = importRequest({ source_version: 9 });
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

  it.each([false, true])(
    'uses the current required-domain policy for a late passkey removal (qualified WorkOS: %s)',
    async qualifies => {
      const org = randomUUID();
      const connection = `conn_${randomUUID()}`;
      const workosOrg = `org_${randomUUID()}`;
      const domain = `required-${randomUUID()}.example.com`;
      await syncSso(org, workosOrg, [connection], 1);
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

  it('does not silently downgrade the Tier A requirement when the last strongest method is removed', async () => {
    const key = passkey();
    const google = identity('google');
    const withPasskey = importRequest({ verified_identities: [imported(google)], passkeys: [key] });
    expect(await importAccount(withPasskey)).toEqual({ outcome: 'imported' });
    expect(
      await removal(
        withPasskey.app_user_id,
        { kind: 'passkey', credential_id: key.credential_id },
        1
      )
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await signInAs(withPasskey, google)).toBe('account_blocked');

    const org = randomUUID();
    const conn = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    expect(await syncSso(org, workosOrg, [conn], 1)).toMatchObject({ outcome: 'applied' });
    const workos = identity('workos');
    const withSso = importRequest({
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
       WHERE account_id = ANY($1) AND event_type = 'ai.kilo.uts.credential_removal.synced'
       ORDER BY event #>> '{data,attributes,strongestClassLost}'`,
      [[withPasskey.app_user_id, withSso.app_user_id]]
    );
    expect(audit.rows).toEqual([
      {
        attributes: expect.objectContaining({
          strongestClassLost: 'passkey',
          downgradeAssurance: 'not_attested',
        }),
      },
      {
        attributes: expect.objectContaining({
          strongestClassLost: 'sso',
          downgradeAssurance: 'not_attested',
        }),
      },
    ]);
  });

  it('rechecks a known callback after the concurrent removal releases the account lock', async () => {
    const removed = identity('linkedin');
    const retained = identity('google');
    const request = importRequest({ verified_identities: [imported(removed), imported(retained)] });
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    await owner.query(
      'UPDATE uts.sign_in_methods SET last_used_at = now() WHERE provider = $1 AND provider_subject = $2',
      [removed.provider, removed.provider_subject]
    );
    const callback = await db.connectAsOwner();
    const callbackPid = (await callback.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0].pid;
    await owner.query('BEGIN');
    let pending: Promise<string | undefined> | undefined;
    try {
      const stop = await owner.query<{ outcome: string; pid: number }>(
        `SELECT outcome, pg_backend_pid() AS pid FROM uts.sync_credential_removal('development', $1, $2, $3, $4, 'web', 1)`,
        [randomUUID(), request.app_user_id, removed, actor]
      );
      expect(stop.rows[0].outcome).toBe('applied');
      pending = signInAs(request, removed, callback);
      let blocked = false;
      for (let attempt = 0; attempt < 200 && !blocked; attempt += 1) {
        const waiting = await owner.query<{ blocked: boolean }>(
          'SELECT $1::integer = ANY(pg_blocking_pids($2)) AS blocked',
          [stop.rows[0].pid, callbackPid]
        );
        blocked = waiting.rows[0].blocked;
      }
      expect(blocked).toBe(true);
      await owner.query('COMMIT');
    } finally {
      await owner.query('ROLLBACK');
      await pending;
    }
    expect(await pending).toBe('link_required');
    expect(
      (
        await owner.query('SELECT 1 FROM uts.browser_sessions WHERE account_id = $1', [
          request.app_user_id,
        ])
      ).rowCount
    ).toBe(0);
    expect(await accountRow(request.app_user_id)).toMatchObject({ status: 'active' });
    expect(await signInAs(request, retained)).toBe('signed_in');
  });

  it.each(['removal', 'sign-in'] as const)(
    'serializes passkey use when %s holds the account first',
    async first => {
      const key = passkey();
      const request = importRequest({ passkeys: [key, passkey()] });
      const subject = request.app_user_id;
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      const held = await owner.query<{ id: string }>(
        'SELECT id FROM uts.passkey_credentials WHERE credential_id = $1',
        [Buffer.from(key.credential_id, 'base64url')]
      );
      const challengeHash = randomBytes(32);
      expect(
        await signIn.createChallenge({
          ceremony: 'sign_in',
          challengeHash,
          rpId: 'localhost',
          sessionTokenHash: null,
          newUserHandle: null,
        })
      ).toMatchObject({ outcome: 'created' });
      const passkeyId = held.rows[0].id;
      const tokenHash = randomBytes(32);
      const remover = async (client: pg.Client) =>
        (
          await client.query<{ outcome: string }>(
            `SELECT outcome FROM uts.sync_credential_removal('development', $1, $2, $3, 'system:test', 'web', 1)`,
            [randomUUID(), subject, { kind: 'passkey', credential_id: key.credential_id }]
          )
        ).rows[0].outcome;
      const complete = async (client: pg.Client) =>
        (
          await client.query<{ outcome: string }>(
            `SELECT outcome FROM uts.complete_passkey_sign_in('development', $1, $2, 0, 1, false, $3, NULL, NULL, NULL, NULL, NULL)`,
            [challengeHash, passkeyId, tokenHash]
          )
        ).rows[0].outcome;
      const other = await db.connectAsOwner();
      const otherPid = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await owner.query('BEGIN');
      let pending: Promise<string> | undefined;
      try {
        const holderPid = (await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        if (first === 'removal') {
          await owner.query('SELECT 1 FROM uts.accounts WHERE id = $1 FOR UPDATE', [subject]);
          pending = complete(other);
        } else {
          expect(await complete(owner)).toBe('signed_in');
          pending = remover(other);
        }
        let waiting = false;
        for (let attempt = 0; attempt < 200 && !waiting; attempt += 1) {
          waiting = (
            await owner.query<{ waiting: boolean }>(
              'SELECT $1::integer = ANY(pg_blocking_pids($2)) AS waiting',
              [holderPid, otherPid]
            )
          ).rows[0].waiting;
        }
        expect(waiting).toBe(true);
        if (first === 'removal') expect(await remover(owner)).toBe('applied');
        await owner.query('COMMIT');
      } finally {
        await owner.query('ROLLBACK');
        await pending;
      }
      expect(await pending).toBe(first === 'removal' ? 'counter_conflict' : 'applied');
      const sessions = await owner.query(
        'SELECT status::text FROM uts.browser_sessions WHERE token_hash = $1',
        [tokenHash]
      );
      expect(sessions.rows).toEqual(first === 'removal' ? [] : [{ status: 'revoked' }]);
      expect(await accountRow(subject)).toMatchObject({ status: 'active' });
    }
  );

  it.each(['move', 'approval'] as const)(
    'linearizes an email device approval when %s holds the account first',
    async first => {
      const request = importRequest();
      const subject = request.app_user_id;
      request.verified_identities.push(imported(identity('email', request.primary_email)));
      expect(await importAccount(request)).toEqual({ outcome: 'imported' });
      const sessionHash = randomBytes(32);
      await owner.query(
        `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{email_code}', now() + interval '1 day', now() + interval '2 days')`,
        [subject, sessionHash]
      );
      const code = token();
      const userCodeHash = randomBytes(32);
      const unrelated = token();
      await owner.query(
        `INSERT INTO uts.device_codes (device_code_hash, user_code_hash, client_id, scopes, expires_at)
       VALUES ($1, $2, 'kilo-cli', '{gateway:models.read}', now() + interval '5 minutes'),
              ($3, $4, 'kilo-cli', '{gateway:models.read}', now() + interval '5 minutes')`,
        [sha256(code), userCodeHash, sha256(unrelated), randomBytes(32)]
      );
      const oauth = await approvedDeviceCode(subject);
      const move = (client: pg.Client) =>
        client.query<{ outcome: string }>(
          `SELECT outcome FROM uts.sync_primary_email('development', $1, $2, $3, 'system:test', 'web', 1, true)`,
          [randomUUID(), subject, `new-${request.primary_email}`]
        );
      const approve = (client: pg.Client) =>
        client.query<{ outcome: string }>(
          `SELECT outcome FROM uts.decide_device_code('development', $1, $2, '192.0.2.10', true, true)`,
          [userCodeHash, sessionHash]
        );
      const other = await db.connectAsOwner();
      const otherPid = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await owner.query('BEGIN');
      let pending: Promise<pg.QueryResult<{ outcome: string }>> | undefined;
      try {
        const holderPid = (await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0].pid;
        if (first === 'move') {
          expect((await move(owner)).rows).toEqual([{ outcome: 'applied' }]);
          pending = approve(other);
        } else {
          expect((await approve(owner)).rows).toEqual([{ outcome: 'approved' }]);
          pending = move(other);
        }
        let waiting = false;
        for (let attempt = 0; attempt < 200 && !waiting; attempt += 1) {
          waiting = (
            await owner.query<{ waiting: boolean }>(
              'SELECT $1::integer = ANY(pg_blocking_pids($2)) AS waiting',
              [holderPid, otherPid]
            )
          ).rows[0].waiting;
        }
        expect(waiting).toBe(true);
        await owner.query('COMMIT');
      } finally {
        await owner.query('ROLLBACK');
        await pending;
      }
      expect((await pending)?.rows).toEqual([
        { outcome: first === 'move' ? 'no_session' : 'applied' },
      ]);
      expect((await deviceExchange(code)).outcome).toBe('access_denied');
      expect(
        (
          await owner.query(
            'SELECT status::text, grant_id FROM uts.device_codes WHERE device_code_hash = $1',
            [sha256(code)]
          )
        ).rows
      ).toEqual([{ status: 'denied', grant_id: null }]);
      expect(
        (
          await owner.query(
            'SELECT status::text FROM uts.device_codes WHERE device_code_hash = $1',
            [sha256(unrelated)]
          )
        ).rows
      ).toEqual([{ status: 'pending' }]);
      expect((await deviceExchange(oauth)).outcome).toBe('issued');
    }
  );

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
      revokeEmailAccess: true,
    } as const;
    const applied = await subjects.syncPrimaryEmail(move);
    expect(applied).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'third_party_family', id: family.rows[0].id }),
      ]),
    });
    expect(await subjects.syncPrimaryEmail({ ...move, revokeEmailAccess: false })).toEqual({
      ...applied,
      outcome: 'already_applied',
    });
    expect((await deviceExchange(emailCode)).outcome).toBe('access_denied');
    expect((await deviceExchange(oauthCode)).outcome).toBe('issued');
    expect((await refresh(rotated, randomBytes(32))).outcome).toBe('invalid_grant');
    expect(await removal(subject, email, 1)).toMatchObject({ outcome: 'already_applied' });
    expect(await accountRow(subject)).toMatchObject({ status: 'active' });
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
          proof: { jkt, jti: randomUUID() },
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
        revokeEmailAccess: true,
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

  it('leaves mailbox behavior unchanged when removal sync is off', async () => {
    const request = importRequest();
    const subject = request.app_user_id;
    request.verified_identities = [imported(identity('email', request.primary_email))];
    expect(await importAccount(request)).toEqual({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{email_code}', now() + interval '1 day', now() + interval '2 days')`,
      [subject, randomBytes(32)]
    );
    const moved = await subjects.syncPrimaryEmail({
      environment,
      workload,
      actor,
      operationId: randomUUID(),
      subject,
      primaryEmail: `new-${request.primary_email}`,
      sourceVersion: 2,
      revokeEmailAccess: false,
    });
    expect(moved).toEqual({ outcome: 'applied', feedEntries: [] });
    expect(await accountRow(subject)).toMatchObject({ status: 'active', revoked_before: null });
    expect(
      (
        await owner.query('SELECT status::text FROM uts.browser_sessions WHERE account_id = $1', [
          subject,
        ])
      ).rows
    ).toEqual([{ status: 'active' }]);
  });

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
    expect(await signInAs(request, identity('google'))).toBe('account_blocked');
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
    await owner.query(
      `SELECT * FROM uts.import_account_rows($1, $2, $3, $4, 'active', $5, NULL, '[]', 'localhost', 0)`,
      [
        environment,
        workload,
        id,
        request.primary_email,
        JSON.stringify(request.verified_identities),
      ]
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

  it('serializes import behind a removal that has acquired the subject lock but not committed', async () => {
    const gone = identity('google');
    const request = importRequest({ verified_identities: [imported(gone)], source_version: 4 });
    const id = request.app_user_id;
    await owner.query('BEGIN');
    let blockedImport: Promise<ImportRow> | undefined;
    try {
      const lock = await owner.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid, uts.lock_subject($1)',
        [id]
      );
      const pid = lock.rows[0].pid;
      blockedImport = importAccount(request);
      let waiting = false;
      const monitor = await db.connect();
      for (let attempt = 0; attempt < 200 && !waiting; attempt += 1) {
        const result = await monitor.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [pid]
        );
        waiting = result.rowCount === 1;
      }
      expect(waiting).toBe(true);
      const result = await owner.query(
        'SELECT outcome FROM uts.sync_credential_removal($1, $2, $3, $4, $5, $6, $7)',
        [environment, randomUUID(), id, gone, actor, workload, 4]
      );
      expect(result.rows).toEqual([{ outcome: 'no_subject' }]);
      await owner.query('COMMIT');
    } finally {
      await owner.query('ROLLBACK');
      await blockedImport;
    }
    expect(await blockedImport).toEqual({ outcome: 'refused', error: 'stale' });
  });
});

describe('uts.import_account', () => {
  it('keeps the app user id, the identities, the passkeys and the SSO tie, once', async () => {
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    expect((await syncSso(orgId, workosOrg, [connection], 1)).outcome).toBe('applied');
    const handle = randomBytes(32).toString('base64url');
    const request = importRequest({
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
          verified_email: 'member@example.com',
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
      `SELECT provider::text, added_at, sso_connection_id IS NOT NULL AS sso FROM uts.sign_in_methods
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
    const check = identityStoreSsoAuthority(new IdentityStore(app));
    expect(
      await check({
        subject: request.app_user_id,
        workosConnectionId: connection,
        workosOrganizationId: workosOrg,
      })
    ).toEqual({ status: 'verified', appOrganizationId: orgId });
    const audit = await auditTypes(request.app_user_id);
    expect(audit).toEqual([
      { event_type: 'ai.kilo.uts.account.imported', actor: { kind: 'workload', id: 'web' } },
    ]);
    const events = await owner.query('SELECT 1 FROM uts.app_account_events WHERE account_id = $1', [
      request.app_user_id,
    ]);
    expect(events.rowCount).toBe(0);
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
    const maintained = await app.query<{ kind: string; deleted: number }>(
      'SELECT kind, deleted FROM uts.maintain_subject_operation_rows()'
    );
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
    // Nothing left to end: the effect already holds.
    expect(await operation('end-browser-sessions', accountId, 'staff_signout', 4)).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    await expect(
      operation('end-device-sessions', accountId, 'staff_signout', 5)
    ).rejects.toMatchObject({ sqlState: '22023' });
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
    ).rejects.toMatchObject({ code: '23514', constraint: 'accounts_guard_access_block_cutoff' });
    await expect(
      app.query('UPDATE uts.accounts SET status_version = 4 WHERE id = $1', [accountId])
    ).rejects.toMatchObject({ code: '23514' });
    expect(await operation('revoke', accountId, 'access_block', 4)).toMatchObject({
      outcome: 'applied',
    });
  });

  it('does not erase an account with only a tombstone and subject cutoff', async () => {
    const accountId = await insertAccount(owner);
    await owner.query(
      "UPDATE uts.accounts SET revoked_before = now() - interval '1 minute' WHERE id = $1",
      [accountId]
    );
    await app.query('BEGIN');
    try {
      await app.query(
        `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
         VALUES ($1, 'revoke', 'account_deleted', 4, $2)`,
        [accountId, randomUUID()]
      );
      await app.query(
        `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
         VALUES ('subject', $1, now(), now() + interval '1 day')`,
        [accountId]
      );
      await app.query('DELETE FROM uts.accounts WHERE id = $1', [accountId]);
      // Check the account's own erasure barrier independently of the tombstone INSERT guard.
      await expect(
        app.query('SET CONSTRAINTS uts.accounts_guard_erasure_evidence IMMEDIATE')
      ).rejects.toThrow('account erasure requires its deletion operation receipt and audit');
    } finally {
      await app.query('ROLLBACK');
    }
    expect(await operation('revoke', accountId, 'account_deleted', 4)).toMatchObject({
      outcome: 'applied',
    });
    expect(await accountRow(accountId)).toBeNull();
  });

  it('deletes: revokes, lists the subject for 24 hours, flags bot keys, removes the row for good', async () => {
    const accountId = await insertAccount(owner);
    const adminId = await insertAccount(owner);
    const orgId = randomUUID();
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1), ($1, $3, 'admin', 1)`,
      [orgId, accountId, adminId]
    );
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
    const notices = await owner.query(
      "SELECT 1 FROM uts.notices WHERE account_id = $1 AND kind = 'bot_key_flagged'",
      [adminId]
    );
    expect(notices.rowCount).toBe(1);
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

  it('adds, changes and removes a membership by version; a removal revokes org-bound PATs', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const sync = (role: 'member' | 'admin' | null, version: number) =>
      subjects.syncMembership({
        environment,
        workload,
        operationId: randomUUID(),
        actor: 'admin:owner-1',
        sourceVersion: version,
        subject: accountId,
        orgId,
        role,
      });
    expect((await sync('member', 1)).outcome).toBe('applied');
    expect((await sync('admin', 1)).outcome).toBe('already_applied');
    expect((await sync('admin', 2)).outcome).toBe('applied');
    await expect(
      app.query(
        "UPDATE uts.org_memberships SET role = 'owner' WHERE account_id = $1 AND org_id = $2",
        [accountId, orgId]
      )
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      app.query(
        "UPDATE uts.org_memberships SET role = 'owner', event_version = 3 WHERE account_id = $1 AND org_id = $2",
        [accountId, orgId]
      )
    ).rejects.toThrow('membership change requires its authority operation receipt and audit');
    await owner.query(
      `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
         scope, org_id, gate_pass_id, expires_at)
       VALUES ($1, 'org', $2, 'efgh', 'uts', 'uts:probe.read', $3, $4, now() + interval '30 days')`,
      [accountId, randomBytes(32), orgId, await insertGatePass(owner, accountId, 'pat_create')]
    );
    await app.query('BEGIN');
    try {
      await app.query(
        `UPDATE uts.org_memberships SET status = 'removed', removed_at = now(), event_version = 3
         WHERE account_id = $1 AND org_id = $2`,
        [accountId, orgId]
      );
      await expect(
        app.query('SET CONSTRAINTS uts.org_memberships_guard_removal_result IMMEDIATE')
      ).rejects.toMatchObject({ constraint: 'org_memberships_guard_removal_result' });
    } finally {
      await app.query('ROLLBACK');
    }
    const removed = await sync(null, 3);
    if (removed.outcome !== 'applied') throw new Error(`removal answered ${removed.outcome}`);
    expect(kindsOf(removed.feedEntries)).toEqual(['pat']);
    expect((await sync('member', 2)).outcome).toBe('already_applied');
    const membership = await owner.query(
      'SELECT status::text, role::text FROM uts.org_memberships WHERE org_id = $1 AND account_id = $2',
      [orgId, accountId]
    );
    expect(membership.rows).toEqual([{ status: 'removed', role: 'admin' }]);
  });

  it('maps a WorkOS connection to the app organization only while every link holds', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const [first, second] = [`conn_${randomUUID()}`, `conn_${randomUUID()}`];
    const check = identityStoreSsoAuthority(new IdentityStore(app));
    const verify = (connection: string, organization = workosOrg) =>
      check({
        subject: accountId,
        workosConnectionId: connection,
        workosOrganizationId: organization,
      });
    expect((await syncSso(orgId, workosOrg, [first, second], 5)).outcome).toBe('applied');
    expect((await syncSso(orgId, workosOrg, [first, second], 5)).outcome).toBe('already_applied');
    expect(await verify(first)).toEqual({ status: 'unverified' });
    await subjects.syncMembership({
      environment,
      workload,
      operationId: randomUUID(),
      actor: 'system:scim',
      sourceVersion: 1,
      subject: accountId,
      orgId,
      role: 'member',
    });
    expect(await verify(first)).toEqual({ status: 'verified', appOrganizationId: orgId });
    expect(await verify(first, 'org_other')).toEqual({ status: 'unverified' });
    expect((await syncSso(orgId, workosOrg, [second], 4)).outcome).toBe('already_applied');
    expect((await syncSso(orgId, workosOrg, [second], 6)).outcome).toBe('applied');
    expect(await verify(first)).toEqual({ status: 'unverified' });
    expect(await verify(second)).toEqual({ status: 'verified', appOrganizationId: orgId });
    const policy = await owner.query(
      'SELECT enforcement::text, event_version FROM uts.org_sso_policies WHERE org_id = $1',
      [orgId]
    );
    expect(policy.rows).toEqual([{ enforcement: 'required', event_version: 6n }]);
    await operation('revoke', accountId, 'access_block', 2);
    expect(await verify(second)).toEqual({ status: 'unverified' });
  });
});

describe('uts.subject_revoked_since after migrations 0013 and 0014', () => {
  it('keeps the attributes 0013 gave it: SQL, STABLE, invoker rights, fixed search_path, no grant', async () => {
    const result = await owner.query(
      `SELECT l.lanname AS language, p.provolatile AS volatility, p.prosecdef AS definer,
              p.proconfig AS config, pg_get_function_identity_arguments(p.oid) AS arguments,
              (SELECT count(*)::int FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
               WHERE acl.grantee <> p.proowner) AS other_grantees
       FROM pg_proc AS p JOIN pg_language AS l ON l.oid = p.prolang
       WHERE p.pronamespace = 'uts'::regnamespace AND p.proname = 'subject_revoked_since'`
    );
    expect(result.rows).toEqual([
      {
        language: 'sql',
        volatility: 's',
        definer: false,
        config: ['search_path=pg_catalog, pg_temp'],
        arguments: 'p_account_id text, p_issued_at timestamp with time zone',
        other_grantees: 0,
      },
    ]);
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
    const issuedBefore = new Date(Date.now() - 60_000);
    await operation('revoke', accountId, 'account_reset', 1);
    await owner.query("DELETE FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1", [
      accountId,
    ]);
    const check = async (issuedAt: Date) =>
      (
        await owner.query<{ revoked: boolean }>(
          'SELECT uts.subject_revoked_since($1, $2) AS revoked',
          [accountId, issuedAt]
        )
      ).rows[0].revoked;
    expect(await check(issuedBefore)).toBe(true);
    expect(await check(new Date(Date.now() + 60_000))).toBe(false);
  });

  it('refuses a WorkOS identity outside the SSO tie, without one, or on an inactive connection', async () => {
    const orgId = randomUUID();
    const otherOrg = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const [own, foreign, retired] = [randomUUID(), randomUUID(), randomUUID()].map(
      id => `conn_${id}`
    );
    await syncSso(orgId, workosOrg, [own, retired], 1);
    await syncSso(orgId, workosOrg, [own], 2);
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
    expect(await importAccount(importRequest({ verified_identities: [workos(own)] }))).toEqual(
      refused
    );
    expect(
      await importAccount(
        importRequest({ verified_identities: [workos(foreign)], sso_authority: tie(own) })
      )
    ).toEqual(refused);
    expect(
      await importAccount(
        importRequest({ verified_identities: [workos(retired)], sso_authority: tie(own) })
      )
    ).toEqual(refused);
    expect(await importAccount(importRequest({ sso_authority: tie(retired) }))).toEqual(refused);
    expect(
      await importAccount(
        importRequest({ verified_identities: [workos(own)], sso_authority: tie(own) })
      )
    ).toEqual({ outcome: 'imported' });
  });

  it('never moves a connection that is active in another organization', async () => {
    const connection = `conn_${randomUUID()}`;
    const [first, second] = [randomUUID(), randomUUID()];
    expect((await syncSso(first, 'org_x', [connection], 1)).outcome).toBe('applied');
    expect(await syncSso(second, 'org_y', [connection], 1)).toEqual({
      outcome: 'retry_later',
      error: 'connection_conflict',
    });
    expect((await syncSso(first, 'org_x', [], 2)).outcome).toBe('applied');
    expect((await syncSso(second, 'org_y', [connection], 2)).outcome).toBe('applied');
    const row = await owner.query(
      'SELECT org_id FROM uts.sso_connections WHERE workos_connection_id = $1',
      [connection]
    );
    expect(row.rows).toEqual([{ org_id: second }]);
  });

  it('answers retry_later and writes nothing when another organization takes a connection during the sync', async () => {
    const connection = `conn_${randomUUID()}`;
    const [taker, syncing] = [randomUUID(), randomUUID()];
    const appPid = (await app.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    // The other organization's write is not committed yet, so the sync's first check misses it
    // and its upsert waits on the connection's unique key.
    await owner.query('BEGIN');
    await owner.query(
      `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       VALUES ($1, $2, 'org_taker')`,
      [taker, connection]
    );
    const pending = syncSso(syncing, 'org_syncing', [connection], 1);
    const deadline = Date.now() + 5_000;
    for (;;) {
      const waiting = await db.connect().then(async probe => {
        const result = await probe.query<{ waiting: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting',
          [appPid]
        );
        await probe.end();
        return result.rows[0].waiting;
      });
      if (waiting) break;
      if (Date.now() > deadline) throw new Error('the sync never waited on the connection');
    }
    await owner.query('COMMIT');
    expect(await pending).toEqual({ outcome: 'retry_later', error: 'connection_conflict' });
    const left = await owner.query<{ policies: number; org_id: string }>(
      `SELECT (SELECT count(*)::int FROM uts.org_sso_policies WHERE org_id = $1) AS policies,
              (SELECT org_id FROM uts.sso_connections WHERE workos_connection_id = $2) AS org_id`,
      [syncing, connection]
    );
    expect(left.rows).toEqual([{ policies: 0, org_id: taker }]);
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

describe('SSO domain sync (migration 0015)', () => {
  it('refuses a stale non-SSO snapshot after a domain requires company sign-in', async () => {
    const domain = `required-${randomUUID()}.example.com`;
    const snapshot = importRequest({ primary_email: `user@${domain}` });
    const org = randomUUID();
    const workosOrg = `org_${randomUUID()}`;
    const conn = `conn_${randomUUID()}`;
    expect(await syncSso(org, workosOrg, [conn], 2, [domain])).toMatchObject({
      outcome: 'applied',
    });
    expect(await importAccount(importRequest({ primary_email: `canary@${domain}` }))).toEqual({
      outcome: 'imported',
    });
    expect(await importAccount(snapshot, true)).toEqual({
      outcome: 'refused',
      error: 'sso_authority_mismatch',
    });
    expect(await accountRow(snapshot.app_user_id)).toBeNull();
    expect(
      await importAccount(
        {
          ...snapshot,
          verified_identities: [
            {
              provider: 'workos',
              provider_subject: randomUUID(),
              verified_email: snapshot.primary_email,
              workos_connection_id: conn,
              linked_at: '2025-01-02T03:04:05Z',
            },
          ],
          sso_authority: {
            app_organization_id: org,
            workos_organization_id: workosOrg,
            workos_connection_id: conn,
            role: 'member',
          },
        },
        true
      )
    ).toEqual({ outcome: 'imported' });
  });

  const newDomain = () => `${randomBytes(4).toString('hex')}.example.org`;

  /** `POST /signin/sso/start` through the Worker's own start statement, as the app login. */
  async function ssoStart(domain: string) {
    const provider = identityStoreProviderSignIn(new IdentityStore(app));
    return await provider.startFlow({
      environment,
      stateHash: createHash('sha256').update(randomUUID()).digest(),
      binderHash: createHash('sha256').update(randomUUID()).digest(),
      provider: 'workos',
      intent: { kind: 'sign_in' },
      ssoDomain: domain,
      ssoConnectionId: null,
      ssoConfirmed: null,
      returnTo: '/authorize?client_id=kilo-cli',
    });
  }

  async function domainsOf(orgId: string) {
    const result = await owner.query<{ domain: string; status: string }>(
      'SELECT domain, status::text FROM uts.sso_domains WHERE org_id = $1 ORDER BY domain',
      [orgId]
    );
    return result.rows;
  }

  async function syncAudits(orgId: string) {
    const result = await owner.query<{ event: unknown; text: string }>(
      `SELECT event, event::text AS text FROM uts.audit_events
       WHERE event_type = 'ai.kilo.uts.sso_organization.synced'
         AND event #>> '{data,attributes,org}' = $1
       ORDER BY id`,
      [orgId]
    );
    return result.rows;
  }

  it('lets SSO start find a synced domain and refuses an unsynced one', async () => {
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const [kept, dropped, unsynced] = [newDomain(), newDomain(), newDomain()];
    const started = { outcome: 'started', workosConnectionId: connection };
    const refused = { outcome: 'no_sso_connection' };
    expect(await ssoStart(kept)).toEqual(refused);

    const operationId = randomUUID();
    expect(
      (await syncSso(orgId, 'org_d', [connection], 1, [kept, dropped], operationId)).outcome
    ).toBe('applied');
    expect(await ssoStart(kept)).toEqual(started);
    expect(await ssoStart(dropped)).toEqual(started);
    expect(await ssoStart(unsynced)).toEqual(refused);
    expect(await domainsOf(orgId)).toEqual(
      [kept, dropped].sort().map(domain => ({ domain, status: 'verified' }))
    );

    // The same operation id, and the same set under a new one, change nothing.
    expect(
      (await syncSso(orgId, 'org_d', [connection], 1, [kept, dropped], operationId)).outcome
    ).toBe('already_applied');
    expect((await syncSso(orgId, 'org_d', [connection], 1, [dropped, kept])).outcome).toBe(
      'already_applied'
    );

    // A newer version replaces the set; an older one arriving late changes nothing.
    expect((await syncSso(orgId, 'org_d', [connection], 3, [kept])).outcome).toBe('applied');
    expect((await syncSso(orgId, 'org_d', [connection], 2, [kept, dropped])).outcome).toBe(
      'already_applied'
    );
    expect(await ssoStart(kept)).toEqual(started);
    expect(await ssoStart(dropped)).toEqual(refused);
    expect(await domainsOf(orgId)).toEqual([{ domain: kept, status: 'verified' }]);

    // An empty set leaves the organization no domain to start from.
    expect((await syncSso(orgId, 'org_d', [connection], 4, [])).outcome).toBe('applied');
    expect(await ssoStart(kept)).toEqual(refused);
    expect(await domainsOf(orgId)).toEqual([]);
  });

  it('writes one audit row per applied sync that counts the domains and names none', async () => {
    const orgId = randomUUID();
    const domains = [newDomain(), newDomain()];
    await syncSso(orgId, 'org_a', [`conn_${randomUUID()}`], 1, domains);
    await syncSso(orgId, 'org_a', [], 2, domains);
    await syncSso(orgId, 'org_a', [], 2, domains);
    const rows = await syncAudits(orgId);
    expect(rows).toHaveLength(2);
    expect(rows[0].event).toMatchObject({
      data: { attributes: { org: orgId, connections: 1, domains: 2, sourceVersion: 1 } },
    });
    for (const row of rows) {
      for (const domain of domains) expect(row.text).not.toContain(domain);
    }
  });

  it('never moves a domain verified by another organization, and writes nothing then', async () => {
    const domain = newDomain();
    const [first, second] = [randomUUID(), randomUUID()];
    expect((await syncSso(first, 'org_x', [], 1, [domain])).outcome).toBe('applied');
    const conflict = { outcome: 'retry_later', error: 'domain_conflict' };
    expect(await syncSso(second, 'org_y', [`conn_${randomUUID()}`], 1, [domain])).toEqual(conflict);
    const left = await owner.query<{ policies: number; connections: number }>(
      `SELECT (SELECT count(*)::int FROM uts.org_sso_policies WHERE org_id = $1) AS policies,
              (SELECT count(*)::int FROM uts.sso_connections WHERE org_id = $1) AS connections`,
      [second]
    );
    expect(left.rows).toEqual([{ policies: 0, connections: 0 }]);
    expect(await syncAudits(second)).toEqual([]);

    expect((await syncSso(first, 'org_x', [], 2, [])).outcome).toBe('applied');
    expect((await syncSso(second, 'org_y', [], 1, [domain])).outcome).toBe('applied');
    expect(await domainsOf(second)).toEqual([{ domain, status: 'verified' }]);
    expect(await domainsOf(first)).toEqual([]);
  });

  it('answers a late older sync already_applied, even when it names a domain or connection held elsewhere', async () => {
    const domain = newDomain();
    const connection = `conn_${randomUUID()}`;
    const [first, second] = [randomUUID(), randomUUID()];
    expect((await syncSso(first, 'org_x', [connection], 1, [domain])).outcome).toBe('applied');
    expect((await syncSso(first, 'org_x', [], 3, [])).outcome).toBe('applied');
    expect((await syncSso(second, 'org_y', [connection], 1, [domain])).outcome).toBe('applied');
    // Version 2 of the first organization arrives after version 3; the second holds both now.
    expect(await syncSso(first, 'org_x', [connection], 2, [domain])).toEqual({
      outcome: 'already_applied',
      feedEntries: [],
    });
    expect(await domainsOf(second)).toEqual([{ domain, status: 'verified' }]);
  });

  it('replaces a pending row of a domain sent, keeps another organization pending, and needs a challenge only while pending', async () => {
    const [own, other] = [randomUUID(), randomUUID()];
    const [pendingOwn, pendingOther] = [newDomain(), newDomain()];
    for (const [org, domain] of [
      [own, pendingOwn],
      [other, pendingOther],
    ]) {
      await owner.query(
        `INSERT INTO uts.sso_domains (org_id, domain, dns_challenge_hash) VALUES ($1, $2, $3)`,
        [org, domain, randomBytes(32)]
      );
    }
    expect((await syncSso(own, 'org_p', [], 1, [pendingOwn, pendingOther])).outcome).toBe(
      'applied'
    );
    expect(await domainsOf(own)).toEqual(
      [pendingOwn, pendingOther].sort().map(domain => ({ domain, status: 'verified' }))
    );
    expect(await domainsOf(other)).toEqual([{ domain: pendingOther, status: 'pending' }]);
    expect(
      await sqlStateOf(() =>
        owner.query('INSERT INTO uts.sso_domains (org_id, domain) VALUES ($1, $2)', [
          other,
          newDomain(),
        ])
      )
    ).toBe('23514');
  });

  it('stores a punycode domain and refuses a label that starts or ends with a hyphen (migration 0016)', async () => {
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const punycode = `${randomBytes(4).toString('hex')}.xn--p1ai`;
    expect((await syncSso(orgId, 'org_i', [connection], 1, [punycode])).outcome).toBe('applied');
    expect(await ssoStart(punycode)).toEqual({
      outcome: 'started',
      workosConnectionId: connection,
    });
    for (const domain of [`-${newDomain()}`, `${randomBytes(4).toString('hex')}-.example.org`]) {
      expect(
        await sqlStateOf(() =>
          owner.query(
            `INSERT INTO uts.sso_domains (org_id, domain, status, verified_at)
             VALUES ($1, $2, 'verified', now())`,
            [randomUUID(), domain]
          )
        )
      ).toBe('23514');
    }
  });

  it('answers retry_later and writes nothing when another organization takes a domain during the sync', async () => {
    const domain = newDomain();
    const [taker, syncing] = [randomUUID(), randomUUID()];
    const appPid = (await app.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    // The other organization's write is not committed yet, so the sync's first check misses it
    // and its insert waits on the verified domain's unique key.
    await owner.query('BEGIN');
    await owner.query(
      `INSERT INTO uts.sso_domains (org_id, domain, status, verified_at)
       VALUES ($1, $2, 'verified', now())`,
      [taker, domain]
    );
    const pending = syncSso(syncing, 'org_syncing', [`conn_${randomUUID()}`], 1, [domain]);
    const deadline = Date.now() + 5_000;
    for (;;) {
      const waiting = await db.connect().then(async probe => {
        const result = await probe.query<{ waiting: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting',
          [appPid]
        );
        await probe.end();
        return result.rows[0].waiting;
      });
      if (waiting) break;
      if (Date.now() > deadline) throw new Error('the sync never waited on the domain');
    }
    await owner.query('COMMIT');
    expect(await pending).toEqual({ outcome: 'retry_later', error: 'domain_conflict' });
    const left = await owner.query<{ policies: number; connections: number; org_id: string }>(
      `SELECT (SELECT count(*)::int FROM uts.org_sso_policies WHERE org_id = $1) AS policies,
              (SELECT count(*)::int FROM uts.sso_connections WHERE org_id = $1) AS connections,
              (SELECT org_id FROM uts.sso_domains WHERE domain = $2) AS org_id`,
      [syncing, domain]
    );
    expect(left.rows).toEqual([{ policies: 0, connections: 0, org_id: taker }]);
  });
});

describe('the user-created event', () => {
  it('is written with every uts_ account, read oldest first, and leaves on acknowledgement', async () => {
    const id = `uts_${Array.from(randomBytes(26), byte => 'abcdefghijklmnopqrstuvwxyz234567'[byte % 32]).join('')}`;
    await owner.query(
      "INSERT INTO uts.accounts (id, primary_email) VALUES ($1, 'new@example.com')",
      [id]
    );
    const events = await subjects.readAppEvents(100);
    const event = events.find(item => item.account.id === id);
    expect(event).toMatchObject({
      type: 'user.created',
      account: { id, primary_email: 'new@example.com' },
    });
    expect(await subjects.ackAppEvents([event?.event_id ?? randomUUID(), randomUUID()])).toBe(1);
    expect((await subjects.readAppEvents(100)).some(item => item.account.id === id)).toBe(false);
    expect(await sqlStateOf(() => app.query('SELECT event_type FROM uts.app_account_events'))).toBe(
      '42501'
    );
  });

  it('leaves with an account deleted before the app read it', async () => {
    const id = `uts_${'b'.repeat(26)}`;
    await owner.query(
      "INSERT INTO uts.accounts (id, primary_email) VALUES ($1, 'gone@example.com')",
      [id]
    );
    await operation('revoke', id, 'account_deleted', 0);
    expect((await subjects.readAppEvents(100)).some(item => item.account.id === id)).toBe(false);
  });

  it('rejects an oversized acknowledgement without losing any queued events', async () => {
    await owner.query(`INSERT INTO uts.accounts (id, primary_email)
      SELECT 'uts_' || repeat('c', 22) || chr(97 + n / 26) || chr(97 + n % 26) || 'zz',
        'event-batch-' || n || '@example.test' FROM generate_series(1, 101) AS n`);
    const { rows } = await owner.query<{ event_id: string }>(
      `SELECT event_id FROM uts.app_account_events WHERE primary_email LIKE 'event-batch-%@example.test'`
    );
    expect(rows).toHaveLength(101);
    await expect(subjects.ackAppEvents(rows.map(row => row.event_id))).rejects.toMatchObject({
      sqlState: '22023',
    });
    expect(
      await sqlStateOf(() =>
        app.query(
          `DELETE FROM uts.app_account_events WHERE primary_email LIKE 'event-batch-%@example.test'`
        )
      )
    ).toBe('22023');
    expect(await subjects.ackAppEvents(rows.slice(0, 100).map(row => row.event_id))).toBe(100);
    expect(await subjects.ackAppEvents([rows[100].event_id])).toBe(1);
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
      network: {
        userAgent: 'test browser',
        clientIp: `10.${randomBytes(3).join('.')}`,
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    })
  ).toMatchObject({ outcome: 'created' });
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
    clientClass: 'desktop',
    proof: { jkt: randomBytes(32), jti: randomUUID() },
    grantId: randomUUID(),
    refreshTokenHash: sha256(token()),
    device,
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
        proof: { jkt, jti: randomUUID() },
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
      await owner.query(
        `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
         VALUES ($1, $2, 'member', 1), ($1, $3, 'admin', 1)`,
        [orgId, accountId, adminId]
      );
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
        await identityStoreThirdParty(new IdentityStore(app)).findConsent({
          accountId,
          clientId,
          orgId: null,
          scopes: ['uts:probe.read'],
        })
      ).toBeNull();
      // The organization's key stays the organization's: flagged, with a notice to its admins.
      const keys = await owner.query<{ status: string }>(
        'SELECT status::text FROM uts.org_bot_keys WHERE created_by = $1',
        [accountId]
      );
      expect(keys.rows).toEqual([{ status: 'flagged' }]);
      const notices = await owner.query(
        "SELECT 1 FROM uts.notices WHERE account_id = $1 AND kind = 'bot_key_flagged'",
        [adminId]
      );
      expect(notices.rowCount).toBe(1);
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

  it('raises the membership version on a sync that changes nothing, so an older event cannot win', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const sync = (role: 'member' | 'admin', version: number) =>
      subjects.syncMembership({
        environment,
        workload,
        operationId: randomUUID(),
        actor: 'admin:owner-1',
        sourceVersion: version,
        subject: accountId,
        orgId,
        role,
      });
    expect((await sync('member', 5)).outcome).toBe('applied');
    // The demotion of version 11 arrives before the promotion of version 9.
    expect((await sync('member', 11)).outcome).toBe('already_applied');
    expect((await sync('admin', 9)).outcome).toBe('already_applied');
    const membership = await owner.query(
      `SELECT role::text, event_version FROM uts.org_memberships
       WHERE org_id = $1 AND account_id = $2`,
      [orgId, accountId]
    );
    expect(membership.rows).toEqual([{ role: 'member', event_version: 11n }]);
  });
});
