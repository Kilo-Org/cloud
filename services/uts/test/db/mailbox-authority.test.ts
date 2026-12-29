import { randomBytes, randomUUID } from 'node:crypto';
import type { AccountImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { identityStoreWebSessions } from '../../src/bff/store';
import { IdentityStore, createUtsDb } from '../../src/db/client';
import { openBrowserSession, signInWithMethod } from '../../src/signin/identity-settlement';
import { remainingMethods } from '../../src/subjects/credential-authority';
import { maintainSubjectOperationRows } from '../../src/subjects/maintenance-store';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { TestDatabase, insertBotKey, insertBrowserSession, insertGatePass } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let subjects: SubjectStore;
let importer: SubjectStore;
const caller = { environment: 'development', workload: 'web' } as const;
const actor = 'system:scim';

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  subjects = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  importer = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
});
afterAll(() => db.drop());

function snapshot(): AccountImportRequest {
  return {
    app_user_id: `web:${randomUUID()}`,
    primary_email: `${randomUUID()}@example.test`,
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
    source_version: 1,
  };
}
const receive = (request: AccountImportRequest) =>
  importer.importAccount({ ...caller, request, rpId: 'localhost' });

async function signIn(email: string, provider: 'google' | 'email', methodSubject: string) {
  const [method] = (
    await owner.query<{ account_id: string }>(
      `select account_id from uts.sign_in_methods where provider = $1 and provider_subject = $2`,
      [provider, methodSubject]
    )
  ).rows;
  const result = await signInWithMethod(
    createUtsDb(owner),
    {
      environment: 'development',
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
      sessionTokenHash: randomBytes(32),
    },
    {
      provider,
      subject: methodSubject,
      email,
      connectionId: null,
      workosOrganizationId: null,
    },
    provider === 'email' ? 'email_code' : 'oauth',
    undefined,
    {
      checkedAccountId: method?.account_id ?? null,
      checkedDomain: email.slice(email.lastIndexOf('@') + 1).toLowerCase(),
      required: false,
      liveAuthority: async () => ({ outcome: 'not_found' as const }),
    },
    null,
    null
  );
  return result.outcome === 'signed_in'
    ? { outcome: result.outcome, session_account: result.signedIn.accountId }
    : { outcome: result.outcome, session_account: null };
}

it('does not adopt a legacy receipt for an unconfirmed move', async () => {
  const original = snapshot();
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const legacy = {
    ...caller,
    actor,
    operationId: randomUUID(),
    subject: original.app_user_id,
    sourceVersion: 5,
    primaryEmail: `new-${original.primary_email}`,
  };
  expect(await subjects.syncPrimaryEmail(legacy)).toEqual({ outcome: 'applied', feedEntries: [] });
  await expect(subjects.syncPrimaryEmail({ ...legacy, move: 'unconfirmed' })).rejects.toMatchObject(
    { sqlState: '22023' }
  );
  const sameAddress = {
    ...legacy,
    operationId: randomUUID(),
    sourceVersion: 6,
    move: 'unconfirmed',
  } as const;
  expect(await subjects.syncPrimaryEmail(sameAddress)).toEqual({
    outcome: 'already_applied',
    feedEntries: [],
    mailboxMove: 'unconfirmed',
    mailboxAction: 'confirm_with_existing_method',
  });
  expect(await signIn(sameAddress.primaryEmail, 'email', sameAddress.primaryEmail)).toEqual({
    outcome: 'account_missing',
    session_account: null,
  });
  expect(await subjects.syncPrimaryEmail(sameAddress)).toMatchObject({
    outcome: 'already_applied',
    mailboxMove: 'unconfirmed',
  });
  await expect(
    subjects.syncPrimaryEmail({ ...sameAddress, actor: 'system:other' })
  ).rejects.toMatchObject({ sqlState: '22023' });
});

it('leaves ordinary email sync outside pending mailbox policy', async () => {
  const original = snapshot();
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const primaryEmail = `new-${original.primary_email}`;
  const subject = original.app_user_id;
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      operationId: randomUUID(),
      subject,
      sourceVersion: 5,
      primaryEmail,
    })
  ).toEqual({ outcome: 'applied', feedEntries: [] });
  expect(
    (await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [subject])).rows
  ).toEqual([{ primary_email: primaryEmail }]);
  expect(
    (await owner.query('SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = $1', [subject]))
      .rowCount
  ).toBe(0);
});

it('ends credentials from the old mailbox without ending OAuth API credentials or server grants', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  original.verified_identities.push({
    provider: 'email',
    provider_subject: original.primary_email,
    verified_email: original.primary_email,
    workos_connection_id: null,
    linked_at: '2025-01-02T03:04:05Z',
  });
  expect(await receive(original)).toMatchObject({ outcome: 'imported' });
  const emailSession = await openBrowserSession(
    createUtsDb(owner),
    {
      environment: caller.environment,
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
      sessionTokenHash: randomBytes(32),
    },
    subject,
    'email_code',
    {}
  );
  const oauthSession = await insertBrowserSession(owner, subject);
  const oauthHandle = randomBytes(32);
  await owner.query(
    `UPDATE uts.browser_sessions SET handle_hash = $2, handle_issued_at = now(),
       handle_auth_time = now(), handle_amr = '{oauth}' WHERE id = $1`,
    [oauthSession, oauthHandle]
  );
  const credentials = async (session: string) => {
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.personal_access_tokens
        (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES ($1, 'pat', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '30 days')
       RETURNING id`,
      [subject, randomBytes(32), await insertGatePass(owner, subject, 'pat_create', session)]
    );
    const policy = await owner.query<{ id: string }>(
      `INSERT INTO uts.ci_trust_policies (account_id, gate_pass_id, repository, repository_id,
         audience, scopes)
       VALUES ($1, $2, 'kilo/e2e', 1, 'uts', '{uts:probe.read}')
       RETURNING id`,
      [subject, await insertGatePass(owner, subject, 'ci_policy_create', session)]
    );
    return {
      pat: rows[0].id,
      botKey: await insertBotKey(owner, subject, session),
      ciTrustPolicy: policy.rows[0].id,
    };
  };
  const email = await credentials(emailSession.id);
  const oauth = await credentials(oauthSession);
  const workflow = randomUUID();
  const migrated = randomUUID();
  await owner.query(
    `INSERT INTO uts.workflow_grants
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, server_migration)
     VALUES
      ($1, $3, 'git-forge', 'web', 'kilo-web', '{uts:probe.read}', false),
      ($2, $3, 'git-forge', 'web', 'kilo-web', '{uts:probe.read}', true)`,
    [workflow, migrated, subject]
  );

  const result = await subjects.syncPrimaryEmail({
    ...caller,
    actor,
    subject,
    operationId: randomUUID(),
    sourceVersion: 2,
    primaryEmail: `new-${original.primary_email}`,
  });
  expect(result).toMatchObject({
    outcome: 'applied',
    feedEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'pat', id: email.pat }),
      expect.objectContaining({ kind: 'workflow_grant', id: workflow }),
    ]),
  });
  const { rows } = await owner.query(
    `SELECT id, status::text FROM uts.personal_access_tokens WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.org_bot_keys WHERE created_by = $1
     UNION ALL SELECT id, status::text FROM uts.ci_trust_policies WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.workflow_grants WHERE account_id = $1`,
    [subject]
  );
  expect(rows).toHaveLength(8);
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: email.pat, status: 'revoked' },
      { id: email.botKey, status: 'flagged' },
      { id: email.ciTrustPolicy, status: 'revoked' },
      { id: oauth.pat, status: 'active' },
      { id: oauth.botKey, status: 'active' },
      { id: oauth.ciTrustPolicy, status: 'active' },
      { id: workflow, status: 'revoked' },
      { id: migrated, status: 'active' },
    ])
  );
  const webSessions = identityStoreWebSessions(
    new IdentityStore(await db.connect('uts_app_a')),
    authorityFixture.ports
  );
  expect(
    await webSessions.read({
      handleHash: oauthHandle,
      assertion: {
        jkt: randomBytes(32),
        jti: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
  ).toMatchObject({ outcome: 'active', session: { sessionId: oauthSession } });
});

it('revokes a consent the old mailbox approved and ends sandbox grants on a mailbox move', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  original.verified_identities.push({
    provider: 'email',
    provider_subject: original.primary_email,
    verified_email: original.primary_email,
    workos_connection_id: null,
    linked_at: '2025-01-02T03:04:05Z',
  });
  expect(await receive(original)).toMatchObject({ outcome: 'imported' });
  const emailSession = await openBrowserSession(
    createUtsDb(owner),
    {
      environment: caller.environment,
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
      sessionTokenHash: randomBytes(32),
    },
    subject,
    'email_code',
    {}
  );
  const oauthSession = await insertBrowserSession(owner, subject);
  const consent = async (session: string) => {
    const clientId = `https://client.example.com/${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
         fetched_at, cache_expires_at)
       VALUES ($1, 'Test client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 day')`,
      [clientId]
    );
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id`,
      [subject, clientId, await insertGatePass(owner, subject, 'third_party_approve', session)]
    );
    return rows[0].id;
  };
  const planted = await consent(emailSession.id);
  const kept = await consent(oauthSession);
  const {
    rows: [sandbox],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.sandbox_grants (account_id, sandbox_session_id, authorization_id,
       allocation_id, allowed_scopes, expires_at)
     VALUES ($1, $2, 'auth', 'alloc', '{kilo-api:profile.read}', now() + interval '1 hour')
     RETURNING id`,
    [subject, `session-${randomUUID()}:0`]
  );

  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail: `new-${original.primary_email}`,
    })
  ).toMatchObject({ outcome: 'applied' });
  const { rows } = await owner.query(
    `SELECT id, status::text FROM uts.third_party_consents WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.sandbox_grants WHERE account_id = $1`,
    [subject]
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: planted, status: 'revoked' },
      { id: kept, status: 'active' },
      { id: sandbox.id, status: 'ended' },
    ])
  );
});

it('revokes non-email credentials, consents, and families on a move into an SSO-required domain', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const domain = `required-${randomUUID()}.example.test`;
  const primaryEmail = `account@${domain}`;
  const orgId = randomUUID();
  const connection = `conn_${randomUUID()}`;
  const workosOrganizationId = `org_${randomUUID()}`;
  authorityFixture.policy(orgId, 'required');
  authorityFixture.connection(orgId, { workosConnectionId: connection, workosOrganizationId });
  authorityFixture.domain(orgId, domain);
  // A WorkOS method of the requiring organization keeps the account usable after the move, so
  // the non-SSO revocation sweep runs instead of credential recovery.
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
     VALUES ($1, 'workos', $2, $3, $4)`,
    [subject, randomUUID(), primaryEmail, connection]
  );

  // None of these credentials carries an email-proven gate pass: they must still be swept.
  const oauthSession = await insertBrowserSession(owner, subject);
  const {
    rows: [pat],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.personal_access_tokens
      (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
     VALUES ($1, 'pat', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '30 days')
     RETURNING id`,
    [subject, randomBytes(32), await insertGatePass(owner, subject, 'pat_create', oauthSession)]
  );
  const {
    rows: [ciPolicy],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.ci_trust_policies (account_id, gate_pass_id, repository, repository_id,
       audience, scopes)
     VALUES ($1, $2, 'kilo/e2e', 1, 'uts', '{uts:probe.read}')
     RETURNING id`,
    [subject, await insertGatePass(owner, subject, 'ci_policy_create', oauthSession)]
  );
  const personalBotKey = await insertBotKey(owner, subject, oauthSession);
  const serviceAccountBotKey = randomUUID();
  await owner.query(
    `INSERT INTO uts.org_bot_keys (id, org_id, created_by, name, token_hash, last_four, audience,
       scope, gate_pass_id, expires_at, bot_user_id)
     VALUES ($1, $2, $3, 'service bot', $4, 'wxyz', 'uts', 'uts:probe.read', $5,
             now() + interval '30 days', $6)`,
    [
      serviceAccountBotKey,
      randomUUID(),
      subject,
      randomBytes(32),
      await insertGatePass(owner, subject, 'bot_key_create', oauthSession),
      `bot-sa-${randomUUID()}`,
    ]
  );
  const clientId = `https://client.example.com/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
       fetched_at, cache_expires_at)
     VALUES ($1, 'Test client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 day')`,
    [clientId]
  );
  const {
    rows: [consent],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id`,
    [subject, clientId, await insertGatePass(owner, subject, 'third_party_approve', oauthSession)]
  );
  const familyId = randomUUID();
  // This family names the requiring organization's SSO proof, so the earlier non-SSO family
  // sweep leaves it active; revoking the consent requires ending it first or the deferred
  // third_party_consents_require_family_revocation trigger aborts the move.
  await owner.query(
    `INSERT INTO uts.third_party_grant_families
       (id, account_id, client_id, consent_id, scopes, auth_time, amr, expires_at,
        sso_organization_id)
     VALUES ($1, $2, $3, $4, '{uts:probe.read}', now(), '{sso}', now() + interval '1 hour', $5)`,
    [familyId, subject, clientId, consent.id, workosOrganizationId]
  );
  // A consent approved through the requiring organization's SSO session, and its SSO family,
  // must survive the move.
  const ssoSession = await insertBrowserSession(owner, subject);
  const ssoHandle = randomBytes(32);
  await owner.query(
    `UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}',
       handle_hash = $2, handle_issued_at = now(), handle_auth_time = now(),
       sso_connection_id = $3, sso_organization_id = $4 WHERE id = $1`,
    [ssoSession, ssoHandle, connection, workosOrganizationId]
  );
  const ssoClientId = `https://client.example.com/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients (client_id, client_name, redirect_uris, document,
       fetched_at, cache_expires_at)
     VALUES ($1, 'Test client', '{https://client.example.com/cb}', '{}', now(), now() + interval '1 day')`,
    [ssoClientId]
  );
  const {
    rows: [ssoConsent],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id`,
    [subject, ssoClientId, await insertGatePass(owner, subject, 'third_party_approve', ssoSession)]
  );
  const ssoFamilyId = randomUUID();
  await owner.query(
    `INSERT INTO uts.third_party_grant_families
       (id, account_id, client_id, consent_id, scopes, auth_time, amr, expires_at,
        sso_organization_id)
     VALUES ($1, $2, $3, $4, '{uts:probe.read}', now(), '{sso}', now() + interval '1 hour', $5)`,
    [ssoFamilyId, subject, ssoClientId, ssoConsent.id, workosOrganizationId]
  );

  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail,
    })
  ).toMatchObject({ outcome: 'applied' });

  const { rows } = await owner.query(
    `SELECT id, status::text FROM uts.personal_access_tokens WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.org_bot_keys WHERE created_by = $1
     UNION ALL SELECT id, status::text FROM uts.ci_trust_policies WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.third_party_consents WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.third_party_grant_families WHERE account_id = $1`,
    [subject]
  );
  expect(rows).toHaveLength(8);
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: pat.id, status: 'revoked' },
      { id: ciPolicy.id, status: 'revoked' },
      { id: personalBotKey, status: 'flagged' },
      { id: serviceAccountBotKey, status: 'active' },
      { id: consent.id, status: 'revoked' },
      { id: familyId, status: 'revoked' },
      { id: ssoConsent.id, status: 'active' },
      { id: ssoFamilyId, status: 'active' },
    ])
  );
  const webSessions = identityStoreWebSessions(
    new IdentityStore(await db.connect('uts_app_a')),
    authorityFixture.ports
  );
  expect(
    await webSessions.read({
      handleHash: ssoHandle,
      assertion: {
        jkt: randomBytes(32),
        jti: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
  ).toMatchObject({ outcome: 'active', session: { sessionId: ssoSession } });
});

it('counts a WorkOS method only for the organization whose policy requires SSO', async () => {
  const subject = `web:${randomUUID()}`;
  const email = `${randomUUID()}@org-a.example.test`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    subject,
    email,
  ]);
  const connection = `conn_${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
     VALUES ($1, 'workos', $2, $3, $4)`,
    [subject, randomUUID(), email, connection]
  );
  // Organization B's connection also verified org A's domain; only org A's policy requires SSO.
  const unmirrored = new Map([
    [
      connection,
      {
        kind: 'ok' as const,
        appOrganizationId: 'org-b',
        workosOrganizationId: 'org_b',
        verifiedDomains: new Set(['org-a.example.test']),
      },
    ],
  ]);
  const tx = createUtsDb(owner);
  expect(
    await remainingMethods(
      tx,
      subject,
      email,
      { kind: 'required', orgId: 'org-a', workosOrganizationId: 'workos-org-a' },
      unmirrored
    )
  ).toMatchObject({ sso: false, usable: false });
  expect(
    await remainingMethods(
      tx,
      subject,
      email,
      { kind: 'required', orgId: 'org-b', workosOrganizationId: 'workos-org-b' },
      unmirrored
    )
  ).toMatchObject({ sso: true, usable: true });
});

it('settles a confirmed move into an SSO-required domain even with no email method to delete', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const session = await insertBrowserSession(owner, subject);
  const domain = `required-${randomUUID()}.example.test`;
  const orgId = randomUUID();
  authorityFixture.policy(orgId, 'required');
  authorityFixture.connection(orgId, {
    workosConnectionId: `conn_${randomUUID()}`,
    workosOrganizationId: `org_${randomUUID()}`,
  });
  authorityFixture.domain(orgId, domain);
  // The account holds only a Google method, so no email method row is deleted by the move:
  // the settlement (and its quarantine check) must still run.
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail: `account@${domain}`,
    })
  ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
  const { rows } = await owner.query(
    `SELECT status::text FROM uts.browser_sessions WHERE id = $1
     UNION ALL SELECT status::text FROM uts.accounts WHERE id = $2`,
    [session, subject]
  );
  expect(rows).toEqual([{ status: 'revoked' }, { status: 'blocked' }]);
});

it('ends foreign-organization SSO sessions and server-migrated grants on a required-domain move', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const domain = `required-${randomUUID()}.example.test`;
  const primaryEmail = `account@${domain}`;
  const orgId = randomUUID();
  const connection = `conn_${randomUUID()}`;
  const workosOrganizationId = `org_${randomUUID()}`;
  authorityFixture.policy(orgId, 'required');
  authorityFixture.connection(orgId, { workosConnectionId: connection, workosOrganizationId });
  authorityFixture.domain(orgId, domain);
  // A WorkOS method of the requiring organization keeps the account usable after the move.
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
     VALUES ($1, 'workos', $2, $3, $4)`,
    [subject, randomUUID(), primaryEmail, connection]
  );
  const foreign = await insertBrowserSession(owner, subject);
  const own = await insertBrowserSession(owner, subject);
  await owner.query(
    `UPDATE uts.browser_sessions SET amr = '{sso}', sso_connection_id = 'conn_foreign',
       sso_organization_id = 'org_foreign' WHERE id = $1`,
    [foreign]
  );
  await owner.query(
    `UPDATE uts.browser_sessions SET amr = '{sso}', sso_connection_id = $2,
       sso_organization_id = $3 WHERE id = $1`,
    [own, connection, workosOrganizationId]
  );
  const migrated = randomUUID();
  await owner.query(
    `INSERT INTO uts.workflow_grants
      (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, server_migration)
     VALUES ($1, $2, 'git-forge', 'web', 'kilo-web', '{uts:probe.read}', true)`,
    [migrated, subject]
  );
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail,
    })
  ).toMatchObject({ outcome: 'applied' });
  const { rows } = await owner.query(
    `SELECT id, status::text FROM uts.browser_sessions WHERE account_id = $1
     UNION ALL SELECT id, status::text FROM uts.workflow_grants WHERE account_id = $1`,
    [subject]
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: foreign, status: 'revoked' },
      { id: own, status: 'active' },
      { id: migrated, status: 'revoked' },
    ])
  );
});

it('denies an approved device code whose SSO approval names no selected organization on a required-domain move', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const domain = `required-${randomUUID()}.example.test`;
  const primaryEmail = `account@${domain}`;
  const orgId = randomUUID();
  const connection = `conn_${randomUUID()}`;
  const workosOrganizationId = `org_${randomUUID()}`;
  authorityFixture.policy(orgId, 'required');
  authorityFixture.connection(orgId, { workosConnectionId: connection, workosOrganizationId });
  authorityFixture.domain(orgId, domain);
  // A WorkOS method of the requiring organization keeps the account usable after the move, so
  // the non-SSO sweep runs instead of credential recovery.
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
     VALUES ($1, 'workos', $2, $3, $4)`,
    [subject, randomUUID(), primaryEmail, connection]
  );
  // An approved device code whose session carried `sso` in `amr` but whose approval recorded
  // no selected organization (an optional or personal approval): it names no proof of the
  // requiring organization's SSO, so the move must deny it like every non-SSO credential.
  const unboundHash = randomBytes(32);
  const boundHash = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.device_codes
       (device_code_hash, user_code_hash, client_id, scopes, expires_at, status, account_id,
        gate_pass_id, approved_at, auth_time, amr, approval_source)
     VALUES ($1, $2, 'kilo-cli', '{gateway:models.read}', now() + interval '10 minutes',
             'approved', $3, $4, now(), now(), '{sso,device_grant}', 'typed')`,
    [unboundHash, randomBytes(32), subject, await insertGatePass(owner, subject, 'device_approve')]
  );
  await owner.query(
    `INSERT INTO uts.device_codes
       (device_code_hash, user_code_hash, client_id, scopes, expires_at, status, account_id,
        gate_pass_id, approved_at, auth_time, amr, approval_source, org_id, selected_sso_connection,
        selected_sso_organization, selected_sso_activation)
     VALUES ($1, $2, 'kilo-cli', '{gateway:models.read}', now() + interval '10 minutes',
             'approved', $3, $4, now(), now(), '{sso,device_grant}', 'typed', $5, $6, $7, $8)`,
    [
      boundHash,
      randomBytes(32),
      subject,
      await insertGatePass(owner, subject, 'device_approve'),
      orgId,
      connection,
      workosOrganizationId,
      randomUUID(),
    ]
  );
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail,
    })
  ).toMatchObject({ outcome: 'applied' });
  const { rows } = await owner.query<{ device_code_hash: Buffer; status: string }>(
    `SELECT device_code_hash, status::text FROM uts.device_codes
     WHERE device_code_hash = ANY($1) ORDER BY device_code_hash`,
    [[unboundHash, boundHash]]
  );
  const byHash = new Map(rows.map(row => [row.device_code_hash.toString('hex'), row.status]));
  expect(byHash.get(unboundHash.toString('hex'))).toBe('denied');
  expect(byHash.get(boundHash.toString('hex'))).toBe('approved');
});

it('deletes an issued authorization code with SSO amr but no selected organization on a required-domain move', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const domain = `required-${randomUUID()}.example.test`;
  const primaryEmail = `account@${domain}`;
  const orgId = randomUUID();
  const connection = `conn_${randomUUID()}`;
  const workosOrganizationId = `org_${randomUUID()}`;
  authorityFixture.policy(orgId, 'required');
  authorityFixture.connection(orgId, { workosConnectionId: connection, workosOrganizationId });
  authorityFixture.domain(orgId, domain);
  // A WorkOS method of the requiring organization keeps the account usable after the move, so
  // the non-SSO sweep runs instead of credential recovery.
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email,
       workos_connection_id)
     VALUES ($1, 'workos', $2, $3, $4)`,
    [subject, randomUUID(), primaryEmail, connection]
  );
  // Neither code is bound to a browser session: the unbound code carries `sso` in `amr` but no
  // selected organization, so it names no proof of the requiring organization's SSO and the move
  // must delete it; the code bound to the requiring organization survives.
  const unboundHash = randomBytes(32);
  const boundHash = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id, redirect_uri,
       scopes, code_challenge, dpop_jkt, auth_time, amr, expires_at)
     VALUES ($1, 'kilo-cli', 'first_party', $2, 'http://127.0.0.1:4100/callback',
             '{gateway:models.read}', $3, $4, now(), '{sso}', now() + interval '30 seconds')`,
    [unboundHash, subject, randomBytes(32).toString('base64url'), randomBytes(32)]
  );
  await owner.query(
    `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id, redirect_uri,
       scopes, code_challenge, dpop_jkt, auth_time, amr, expires_at, org_id, selected_sso_connection,
       selected_sso_organization, selected_sso_activation)
     VALUES ($1, 'kilo-cli', 'first_party', $2, 'http://127.0.0.1:4100/callback',
             '{gateway:models.read}', $3, $4, now(), '{sso}', now() + interval '30 seconds',
             $5, $6, $7, $8)`,
    [
      boundHash,
      subject,
      randomBytes(32).toString('base64url'),
      randomBytes(32),
      orgId,
      connection,
      workosOrganizationId,
      randomUUID(),
    ]
  );
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail,
    })
  ).toMatchObject({ outcome: 'applied' });
  const { rows } = await owner.query<{ code_hash: Buffer }>(
    `SELECT code_hash FROM uts.authorization_codes WHERE code_hash = ANY($1)`,
    [[unboundHash, boundHash]]
  );
  const surviving = new Set(rows.map(row => row.code_hash.toString('hex')));
  expect(surviving.has(unboundHash.toString('hex'))).toBe(false);
  expect(surviving.has(boundHash.toString('hex'))).toBe(true);
});

it('reserves an unconfirmed moved address for the same account without enrolling it', async () => {
  const original = snapshot();
  const subject = original.app_user_id;
  const email = `${randomUUID()}@example.test`;
  original.verified_identities.push({
    provider: 'email',
    provider_subject: original.primary_email,
    verified_email: original.primary_email,
    workos_connection_id: null,
    linked_at: '2025-01-02T03:04:05Z',
  });
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  const login = await db.connect('uts_app_a');
  await expect(
    login.query(
      'INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version) VALUES ($1, $2, 5)',
      [subject, email]
    )
  ).rejects.toMatchObject({ constraint: 'pending_mailbox_moves_guard_result' });
  await expect(
    login.query("DELETE FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'email'", [
      subject,
    ])
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    login.query('UPDATE uts.accounts SET primary_email = $2, email_version = 5 WHERE id = $1', [
      subject,
      email,
    ])
  ).rejects.toMatchObject({ code: '23514' });
  const emailCode = randomBytes(32);
  const oauthCode = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id, redirect_uri,
       scopes, code_challenge, dpop_jkt, auth_time, amr, expires_at)
     VALUES
       ($1, 'kilo-cli', 'first_party', $3, 'http://127.0.0.1:4100/callback', '{gateway:models.read}',
        $4, $5, now(), '{email_code}', now() + interval '1 minute'),
       ($2, 'kilo-cli', 'first_party', $3, 'http://127.0.0.1:4100/callback', '{gateway:models.read}',
        $4, $5, now(), '{oauth}', now() + interval '1 minute')`,
    [emailCode, oauthCode, subject, randomBytes(32).toString('base64url'), randomBytes(32)]
  );
  await expect(
    login.query('DELETE FROM uts.authorization_codes WHERE code_hash = $1', [emailCode])
  ).rejects.toMatchObject({ code: '23514' });
  const move = {
    ...caller,
    actor,
    operationId: randomUUID(),
    subject,
    sourceVersion: 5,
    primaryEmail: email,
    move: 'unconfirmed' as const,
  };
  expect(await subjects.syncPrimaryEmail(move)).toMatchObject({
    outcome: 'applied',
    mailboxMove: 'unconfirmed',
    mailboxAction: 'confirm_with_existing_method',
  });
  expect(
    (
      await owner.query('SELECT amr::text[] FROM uts.authorization_codes WHERE account_id = $1', [
        subject,
      ])
    ).rows
  ).toEqual([{ amr: ['oauth'] }]);
  for (const version of [4, 5]) {
    await expect(
      login.query(
        'UPDATE uts.pending_mailbox_moves SET primary_email = $2, source_version = $3 WHERE subject = $1',
        [subject, `${randomUUID()}@example.test`, version]
      )
    ).rejects.toMatchObject({ code: '23514' });
  }
  await expect(
    login.query(
      'UPDATE uts.pending_mailbox_moves SET primary_email = $2, source_version = 6 WHERE subject = $1',
      [subject, `${randomUUID()}@example.test`]
    )
  ).rejects.toMatchObject({ constraint: 'pending_mailbox_moves_guard_result' });
  expect(await subjects.syncPrimaryEmail({ ...move })).toMatchObject({
    outcome: 'already_applied',
    mailboxMove: 'unconfirmed',
    mailboxAction: 'confirm_with_existing_method',
  });
  expect(
    (await login.query('DELETE FROM uts.pending_mailbox_moves WHERE subject = $1', [subject]))
      .rowCount
  ).toBe(0);
  expect(await signIn(email, 'email', email)).toEqual({
    outcome: 'account_missing',
    session_account: null,
  });
  expect(await signIn(email, 'google', randomUUID())).toEqual({
    outcome: 'account_missing',
    session_account: null,
  });
  expect(await signIn(email, 'google', original.verified_identities[0].provider_subject)).toEqual({
    outcome: 'signed_in',
    session_account: subject,
  });
  expect(await receive({ ...original, primary_email: email, source_version: 5 })).toEqual({
    outcome: 'refused',
    error: 'credential_recovery_required',
  });
  const recorded = await owner.query(
    'SELECT primary_email, source_version FROM uts.pending_mailbox_moves WHERE subject = $1',
    [subject]
  );
  expect(recorded.rows).toEqual([{ primary_email: email, source_version: 5n }]);
  expect(
    (
      await owner.query(
        "SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'email'",
        [subject]
      )
    ).rowCount
  ).toBe(0);

  const replacement = `${randomUUID()}@example.test`;
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      operationId: randomUUID(),
      subject,
      sourceVersion: 6,
      primaryEmail: replacement,
    })
  ).toMatchObject({ outcome: 'applied' });
  expect(await receive({ ...snapshot(), primary_email: email })).toEqual({ outcome: 'imported' });
});

it.each([true, false])(
  'retires the destination email method on protected acknowledgement (has OAuth: %s)',
  async hasOAuth => {
    const original = snapshot();
    const subject = original.app_user_id;
    const oauth = original.verified_identities[0].provider_subject;
    if (!hasOAuth) {
      original.verified_identities = [
        {
          provider: 'email',
          provider_subject: original.primary_email,
          verified_email: original.primary_email,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ];
    }
    expect(await receive(original)).toEqual({ outcome: 'imported' });
    const primaryEmail = `new-${original.primary_email}`;
    const ordinary = {
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      primaryEmail,
      sourceVersion: 2,
    };
    expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject(
      hasOAuth ? { outcome: 'applied' } : { outcome: 'refused' }
    );

    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2::text, $2::uts.email)`,
      [subject, primaryEmail]
    );
    const openSession = async (method: 'email_code' | 'oauth') =>
      (
        await openBrowserSession(
          createUtsDb(owner),
          {
            environment: 'development',
            network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
            sessionTokenHash: randomBytes(32),
          },
          subject,
          method,
          {}
        )
      ).id;
    const emailSession = await openSession('email_code');
    const oauthSession = hasOAuth ? await openSession('oauth') : null;

    const protectedMove = {
      ...ordinary,
      operationId: randomUUID(),
      move: 'unconfirmed',
    } as const;
    const expected = hasOAuth
      ? { outcome: 'already_applied', mailboxAction: 'confirm_with_existing_method' }
      : {
          outcome: 'refused',
          error: 'credential_recovery_required',
          mailboxAction: 'assisted_recovery',
        };
    const acknowledged = await subjects.syncPrimaryEmail(protectedMove);
    expect(acknowledged).toMatchObject({
      ...expected,
      mailboxMove: 'unconfirmed',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'session', id: emailSession }),
      ]),
    });
    expect(await subjects.syncPrimaryEmail({ ...protectedMove })).toEqual(acknowledged);
    expect(
      (
        await owner.query(
          `SELECT provider FROM uts.sign_in_methods WHERE account_id = $1 ORDER BY provider`,
          [subject]
        )
      ).rows
    ).toEqual(hasOAuth ? [{ provider: 'google' }] : []);
    expect(
      (
        await owner.query('SELECT status, revoke_reason FROM uts.browser_sessions WHERE id = $1', [
          emailSession,
        ])
      ).rows
    ).toEqual([{ status: 'revoked', revoke_reason: 'scim_mailbox_move' }]);
    expect(await signIn(primaryEmail, 'email', primaryEmail)).toEqual({
      outcome: 'account_missing',
      session_account: null,
    });
    if (hasOAuth) {
      expect(
        (await owner.query('SELECT status FROM uts.browser_sessions WHERE id = $1', [oauthSession]))
          .rows
      ).toEqual([{ status: 'active' }]);
      expect(await signIn(primaryEmail, 'google', oauth)).toEqual({
        outcome: 'signed_in',
        session_account: subject,
      });
    } else {
      expect(
        (
          await owner.query(
            'SELECT status, credential_recovery_required FROM uts.accounts WHERE id = $1',
            [subject]
          )
        ).rows
      ).toEqual([{ status: 'blocked', credential_recovery_required: true }]);
      expect(
        (
          await owner.query(
            `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
             WHERE account_id = $1 AND event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
               AND event #>> '{data,attributes,operationId}' = $2`,
            [subject, protectedMove.operationId]
          )
        ).rows
      ).toEqual([
        { attributes: { operationId: protectedMove.operationId, recoveryRequired: true } },
      ]);
    }
  }
);

it('fences a pending mailbox before import without permitting a duplicate or an older address', async () => {
  const original = snapshot();
  const email = `${randomUUID()}@example.test`;
  const base = {
    ...caller,
    actor,
    subject: original.app_user_id,
    move: 'unconfirmed',
  } as const;
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 5,
      primaryEmail: email,
    })
  ).toMatchObject({ outcome: 'no_subject', mailboxMove: 'unconfirmed' });
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 4,
      primaryEmail: original.primary_email,
    })
  ).toMatchObject({ outcome: 'already_applied', mailboxMove: 'unconfirmed' });
  expect(await signIn(email, 'email', email)).toMatchObject({ outcome: 'account_missing' });
  expect(await receive({ ...snapshot(), primary_email: email, source_version: 8 })).toEqual({
    outcome: 'refused',
    error: 'email_taken',
  });
  expect(await receive({ ...original, source_version: 8 })).toEqual({
    outcome: 'refused',
    error: 'stale',
  });
  expect(await receive({ ...original, primary_email: email, source_version: 5 })).toEqual({
    outcome: 'imported',
  });
  expect(
    await signIn(email, 'google', original.verified_identities[0].provider_subject)
  ).toMatchObject({
    outcome: 'signed_in',
    session_account: original.app_user_id,
  });
});

it('does not treat the subject’s own email sign-in method as a conflict on an unconfirmed move', async () => {
  const original = snapshot();
  original.verified_identities.push({
    provider: 'email',
    provider_subject: original.primary_email,
    verified_email: original.primary_email,
    workos_connection_id: null,
    linked_at: '2025-01-02T03:04:05Z',
  });
  expect(await receive(original)).toEqual({ outcome: 'imported' });
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      operationId: randomUUID(),
      subject: original.app_user_id,
      sourceVersion: 5,
      primaryEmail: original.primary_email,
      move: 'unconfirmed',
    })
  ).toMatchObject({
    outcome: 'already_applied',
    mailboxMove: 'unconfirmed',
    mailboxAction: 'confirm_with_existing_method',
  });
});

it('protects an absent reservation from ordinary moves', async () => {
  const imported = snapshot();
  expect(await receive(imported)).toEqual({ outcome: 'imported' });
  const reserved = `${randomUUID()}@example.test`;
  const ordinary = {
    ...caller,
    actor,
    operationId: randomUUID(),
    subject: imported.app_user_id,
    primaryEmail: reserved,
    sourceVersion: 2,
  };
  expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject({ outcome: 'applied' });
  expect(
    await subjects.syncPrimaryEmail({
      ...ordinary,
      operationId: randomUUID(),
      primaryEmail: imported.primary_email,
      sourceVersion: 3,
    })
  ).toMatchObject({ outcome: 'applied' });
  const absent = snapshot();
  expect(
    await subjects.syncPrimaryEmail({
      ...ordinary,
      operationId: randomUUID(),
      subject: absent.app_user_id,
      move: 'unconfirmed',
    })
  ).toMatchObject({ outcome: 'no_subject', mailboxMove: 'unconfirmed' });

  expect(await subjects.syncPrimaryEmail(ordinary)).toEqual({
    outcome: 'already_applied',
    feedEntries: [],
  });
  const takeId = randomUUID();
  expect(
    await subjects.syncPrimaryEmail({ ...ordinary, operationId: takeId, sourceVersion: 4 })
  ).toEqual({ outcome: 'retry_later', error: 'email_taken' });
  expect(
    (await owner.query('SELECT 1 FROM uts.subject_operations WHERE operation_id = $1', [takeId]))
      .rowCount
  ).toBe(0);
  expect(
    (
      await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [
        imported.app_user_id,
      ])
    ).rows
  ).toEqual([{ primary_email: imported.primary_email }]);
  expect(await receive({ ...absent, primary_email: reserved, source_version: 2 })).toEqual({
    outcome: 'imported',
  });
});

it.each([false, true])(
  'keeps the exact held mailbox action after ordinary receipt cleanup (%s)',
  async requiresSso => {
    const request = snapshot();
    expect(await receive(request)).toEqual({ outcome: 'imported' });
    const subject = request.app_user_id;
    const domain = `company-${randomUUID()}.example.test`;
    if (requiresSso) {
      const orgId = randomUUID();
      const connection = `conn_${randomUUID()}`;
      authorityFixture.policy(orgId, 'required');
      authorityFixture.connection(orgId, {
        workosConnectionId: connection,
        workosOrganizationId: `org_${randomUUID()}`,
      });
      authorityFixture.domain(orgId, domain);
    }
    const primaryEmail = `account@${domain}`;
    const operationId = randomUUID();
    const move = {
      ...caller,
      actor,
      subject,
      operationId,
      primaryEmail,
      sourceVersion: 2,
      move: 'unconfirmed',
    } as const;
    const intent_id = randomUUID();
    const prepared = await subjects.authorityHold({
      ...caller,
      action: 'prepare',
      request: {
        intent_id,
        subject,
        predecessor_version: 1,
        mutation_digest: 'a'.repeat(64),
        effects: [
          {
            kind: 'email',
            body: {
              operation_id: operationId,
              subject,
              actor,
              source_version: 2,
              primary_email: primaryEmail,
              move: { kind: 'unconfirmed' },
            },
          },
        ],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error('expected the mailbox hold to prepare');
    const mailboxAction = requiresSso ? 'assisted_recovery' : 'confirm_with_existing_method';
    const expected = requiresSso
      ? { outcome: 'refused', error: 'credential_recovery_required' }
      : { outcome: 'applied' };
    expect(await subjects.syncPrimaryEmail(move)).toMatchObject({
      ...expected,
      mailboxAction,
      mailboxMove: 'unconfirmed',
    });
    expect(
      await subjects.authorityHold({
        ...caller,
        action: 'commit',
        request: {
          intent_id,
          subject,
          batch_digest: prepared.batch_digest,
        },
      })
    ).toMatchObject({ outcome: 'committed', applied_count: 1 });
    expect(
      (
        await owner.query(
          `SELECT primary_email, status::text, credential_recovery_required FROM uts.accounts WHERE id = $1`,
          [subject]
        )
      ).rows
    ).toEqual([
      {
        primary_email: primaryEmail,
        status: requiresSso ? 'blocked' : 'active',
        credential_recovery_required: requiresSso,
      },
    ]);
    await owner.query(
      `UPDATE uts.subject_operations SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE operation_id = $1`,
      [operationId]
    );
    await maintainSubjectOperationRows(createUtsDb(owner));
    expect(
      (
        await owner.query('SELECT 1 FROM uts.subject_operations WHERE operation_id = $1', [
          operationId,
        ])
      ).rowCount
    ).toBe(0);
    expect(await subjects.syncPrimaryEmail({ ...move })).toEqual({
      ...(requiresSso ? expected : { outcome: 'already_applied' }),
      mailboxAction,
      mailboxMove: 'unconfirmed',
      feedEntries: [],
    });
  }
);

it('expires and erases standalone mailbox receipts without recreating an erased receipt', async () => {
  const makeAbsent = async () => {
    const fixture = snapshot();
    const move = {
      ...caller,
      actor,
      subject: fixture.app_user_id,
      operationId: randomUUID(),
      primaryEmail: fixture.primary_email,
      sourceVersion: 2,
      move: 'unconfirmed',
    } as const;
    expect(await subjects.syncPrimaryEmail(move)).toMatchObject({
      outcome: 'no_subject',
      mailboxMove: 'unconfirmed',
    });
    return move;
  };
  const expired = await makeAbsent();
  const erased = await makeAbsent();
  const exists = async (subject: string) =>
    (
      await owner.query('SELECT 1 FROM uts.unconfirmed_mailbox_receipts WHERE subject = $1', [
        subject,
      ])
    ).rowCount;
  await owner.query(
    `UPDATE uts.unconfirmed_mailbox_receipts SET expires_at = now() - interval '1 minute' WHERE operation_id = $1`,
    [expired.operationId]
  );
  const cleaned = { rows: await maintainSubjectOperationRows(createUtsDb(owner)) };
  expect(cleaned.rows).toContainEqual({ kind: 'unconfirmed_mailbox_receipts', deleted: 1 });
  expect(await exists(expired.subject)).toBe(0);
  expect(await exists(erased.subject)).toBe(1);
  expect(await subjects.syncPrimaryEmail({ ...erased })).toMatchObject({
    outcome: 'no_subject',
    mailboxMove: 'unconfirmed',
  });
  await subjects.applyOperation({
    ...caller,
    actor,
    subject: erased.subject,
    sourceVersion: 3,
    operationId: randomUUID(),
    operation: 'revoke',
    reason: 'account_deleted',
  });
  expect(await exists(erased.subject)).toBe(0);
  expect(await subjects.syncPrimaryEmail({ ...erased, operationId: randomUUID() })).toMatchObject({
    outcome: 'no_subject',
  });
  expect(await exists(erased.subject)).toBe(0);
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      operationId: randomUUID(),
      subject: erased.subject,
      primaryEmail: `different-${erased.primaryEmail}`,
      sourceVersion: 4,
    })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    (
      await owner.query('SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = $1', [
        erased.subject,
      ])
    ).rowCount
  ).toBe(0);
});

it('does not attach a stale or mismatched protected receipt to the current mailbox', async () => {
  const fixture = snapshot();
  expect(await receive(fixture)).toEqual({ outcome: 'imported' });
  const subject = fixture.app_user_id;
  const current = `new-${fixture.primary_email}`;
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      actor,
      subject,
      operationId: randomUUID(),
      primaryEmail: current,
      sourceVersion: 5,
    })
  ).toMatchObject({ outcome: 'applied' });
  for (const primaryEmail of [current, fixture.primary_email]) {
    expect(
      await subjects.syncPrimaryEmail({
        ...caller,
        actor,
        subject,
        operationId: randomUUID(),
        primaryEmail,
        sourceVersion: 4,
        move: 'unconfirmed',
      })
    ).toEqual({
      outcome: 'already_applied',
      mailboxMove: 'unconfirmed',
      feedEntries: [],
    });
  }
  expect(
    (await owner.query('SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = $1', [subject]))
      .rowCount
  ).toBe(0);
  expect(
    (await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [subject])).rows
  ).toEqual([{ primary_email: current }]);
});

it.each(['primary', 'method'])(
  'does not reserve a live account address owned as %s for an absent subject',
  async ownership => {
    const active = snapshot();
    const target = ownership === 'primary' ? active.primary_email : `extra-${active.primary_email}`;
    expect(await receive(active)).toEqual({ outcome: 'imported' });
    if (ownership === 'method') {
      await owner.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, added_at)
         VALUES ($1, 'email', $2, $3, '2025-01-02T03:04:05Z')`,
        [active.app_user_id, target, target]
      );
    }
    const subject = snapshot().app_user_id;
    const operationId = randomUUID();
    expect(
      await subjects.syncPrimaryEmail({
        ...caller,
        actor,
        subject,
        operationId,
        primaryEmail: target,
        sourceVersion: 5,
        move: 'unconfirmed',
      })
    ).toEqual({ outcome: 'retry_later', error: 'email_taken' });
    expect(
      (await owner.query('SELECT 1 FROM uts.pending_mailbox_moves WHERE subject = $1', [subject]))
        .rowCount
    ).toBe(0);
    expect(
      (
        await owner.query('SELECT 1 FROM uts.subject_operations WHERE operation_id = $1', [
          operationId,
        ])
      ).rowCount
    ).toBe(0);
    expect(
      (
        await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [
          active.app_user_id,
        ])
      ).rows
    ).toEqual([{ primary_email: active.primary_email }]);
    const provider = ownership === 'method' ? 'email' : 'google';
    const providerSubject =
      ownership === 'method' ? target : active.verified_identities[0].provider_subject;
    expect(await signIn(target, provider, providerSubject)).toEqual({
      outcome: 'signed_in',
      session_account: active.app_user_id,
    });
  }
);

it('retires only the old reservation after a successful newer ordinary move', async () => {
  const fixture = snapshot();
  const other = snapshot();
  expect(await receive(fixture)).toEqual({ outcome: 'imported' });
  expect(await receive(other)).toEqual({ outcome: 'imported' });
  const subject = fixture.app_user_id;
  const previous = `pending-${fixture.primary_email}`;
  const current = `confirmed-${fixture.primary_email}`;
  const base = { ...caller, actor, subject };
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 3,
      primaryEmail: previous,
      move: 'unconfirmed',
    })
  ).toMatchObject({ outcome: 'applied' });
  const currentReservation = async () =>
    (
      await owner.query('SELECT primary_email FROM uts.pending_mailbox_moves WHERE subject = $1', [
        subject,
      ])
    ).rows;
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 2,
      primaryEmail: current,
    })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 4,
      primaryEmail: other.primary_email,
    })
  ).toEqual({ outcome: 'retry_later', error: 'email_taken' });
  expect(await currentReservation()).toEqual([{ primary_email: previous }]);
  const ordinary = { ...base, operationId: randomUUID(), sourceVersion: 4, primaryEmail: current };
  expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject({ outcome: 'applied' });
  expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject({ outcome: 'already_applied' });
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 3,
      primaryEmail: previous,
      move: 'unconfirmed',
    })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(await currentReservation()).toEqual([]);
  expect(await receive({ ...fixture, primary_email: current, source_version: 4 })).toEqual({
    outcome: 'already_imported',
  });
});

it('retires a strictly older absent reservation on a newer ordinary move', async () => {
  const fixture = snapshot();
  const subject = fixture.app_user_id;
  const reserved = `pending-${fixture.primary_email}`;
  const base = { ...caller, actor, subject };
  const protectedMove = {
    ...base,
    operationId: randomUUID(),
    sourceVersion: 3,
    primaryEmail: reserved,
    move: 'unconfirmed',
  } as const;
  const reservation = async () =>
    (
      await owner.query(
        'SELECT primary_email, source_version FROM uts.pending_mailbox_moves WHERE subject = $1',
        [subject]
      )
    ).rows;
  expect(await subjects.syncPrimaryEmail(protectedMove)).toMatchObject({ outcome: 'no_subject' });
  for (const sourceVersion of [2, 3]) {
    expect(
      await subjects.syncPrimaryEmail({
        ...base,
        operationId: randomUUID(),
        sourceVersion,
        primaryEmail: fixture.primary_email,
      })
    ).toMatchObject({ outcome: 'no_subject' });
    expect(await reservation()).toEqual([{ primary_email: reserved, source_version: 3n }]);
  }
  const ordinary = {
    ...base,
    operationId: randomUUID(),
    sourceVersion: 4,
    primaryEmail: fixture.primary_email,
  };
  expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject({ outcome: 'no_subject' });
  expect(await reservation()).toEqual([]);
  expect(await subjects.syncPrimaryEmail(ordinary)).toMatchObject({ outcome: 'already_applied' });
  expect(await subjects.syncPrimaryEmail(protectedMove)).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.syncPrimaryEmail({ ...protectedMove, operationId: randomUUID() })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(await receive({ ...fixture, source_version: 4 })).toEqual({ outcome: 'imported' });
});

it('keeps an absent reservation when a newer ordinary sync keeps its address', async () => {
  const fixture = snapshot();
  const base = {
    ...caller,
    actor,
    subject: fixture.app_user_id,
    primaryEmail: fixture.primary_email,
  };
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 3,
      move: 'unconfirmed',
    })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.syncPrimaryEmail({ ...base, operationId: randomUUID(), sourceVersion: 5 })
  ).toMatchObject({ outcome: 'no_subject' });
  for (const sourceVersion of [4, 5]) {
    expect(
      await subjects.syncPrimaryEmail({
        ...base,
        operationId: randomUUID(),
        primaryEmail: `different-${fixture.primary_email}`,
        sourceVersion,
      })
    ).toMatchObject({ outcome: 'no_subject' });
  }
  expect(
    (
      await owner.query(
        'SELECT primary_email, source_version FROM uts.pending_mailbox_moves WHERE subject = $1',
        [fixture.app_user_id]
      )
    ).rows
  ).toEqual([{ primary_email: fixture.primary_email, source_version: 3n }]);
  expect(await receive({ ...fixture, source_version: 5 })).toEqual({ outcome: 'imported' });
});

it('quarantines an unconfirmed changed mailbox move when only old and destination email methods exist', async () => {
  const oldEmail = `old-${randomUUID()}@example.test`;
  const newEmail = `new-${randomUUID()}@example.test`;
  const fixture = snapshot();
  fixture.primary_email = oldEmail;
  fixture.verified_identities = [
    {
      provider: 'email',
      provider_subject: oldEmail,
      verified_email: oldEmail,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ];
  expect(await receive(fixture)).toEqual({ outcome: 'imported' });
  await owner.query(
    `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, added_at)
     VALUES ($1, 'email', $2, $3, '2025-01-02T03:04:05Z')`,
    [fixture.app_user_id, newEmail, newEmail]
  );

  const result = await subjects.syncPrimaryEmail({
    ...caller,
    actor,
    subject: fixture.app_user_id,
    operationId: randomUUID(),
    sourceVersion: 2,
    primaryEmail: newEmail,
    move: 'unconfirmed',
  });
  expect(result).toMatchObject({
    outcome: 'refused',
    error: 'credential_recovery_required',
    mailboxMove: 'unconfirmed',
    mailboxAction: 'assisted_recovery',
  });
  expect(
    (
      await owner.query<{ status: string; credential_recovery_required: boolean }>(
        'SELECT status::text, credential_recovery_required FROM uts.accounts WHERE id = $1',
        [fixture.app_user_id]
      )
    ).rows
  ).toEqual([{ status: 'blocked', credential_recovery_required: true }]);
  expect(
    (
      await owner.query(
        `SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'email'`,
        [fixture.app_user_id]
      )
    ).rowCount
  ).toBe(0);
});
