import { createHash, randomUUID } from 'node:crypto';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { insertBrowserSession, TestDatabase } from './harness';
import { AuthorityFixture } from './sso-stub';
import {
  active,
  applyStatusOperation,
  auditAttributes,
  caller,
  copyWebAccount,
  cutoffOf as queryCutoffOf,
  floorOf as queryFloorOf,
  google,
  linkedAt,
  mailboxIdentity,
  passkey,
  quarantined,
  rpId,
  signIn as querySignIn,
  type Snapshot,
} from './web-mirror-fixtures';

/**
 * Web's credential reset (`/internal/authority/credential-reset`) as the app login applies it: what
 * each account is left to sign in with, the sessions it ends, and how later copies of the account
 * read it.
 */

const authorityFixture = new AuthorityFixture();
const actor = 'system:account-recovery';
let db: TestDatabase;
let owner: pg.Client;
let copier: SubjectStore;
let app: SubjectStore;
let appWithoutSso: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  const ports = { sso: authorityFixture.sso };
  copier = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    ports
  );
  app = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    ports
  );
  appWithoutSso = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
});
afterAll(() => db?.drop());

/** A Google and mailbox account at version 100; `subject` names an account a test reserved. */
function account(subject: string = randomUUID()): Snapshot & { sso_authority: null } {
  const email = `${subject.slice(0, 8)}-${randomUUID()}@example.test`;
  return {
    mode: 'web_mirror',
    app_user_id: subject,
    primary_email: email,
    rp_id: rpId,
    status: 'active',
    source_version: 100,
    passkeys: [],
    sso_authority: null,
    verified_identities: [google(subject, email), mailboxIdentity(email)],
  };
}

const copy = (request: WebMirrorImportRequest) => copyWebAccount(copier, request);

function reset(
  subject: string,
  primaryEmail: string,
  sourceVersion: number,
  { store = app, operationId = randomUUID() }: { store?: SubjectStore; operationId?: string } = {}
) {
  return store.syncCredentialReset({
    ...caller,
    request: {
      operation_id: operationId,
      subject,
      actor,
      source_version: sourceVersion,
      primary_email: primaryEmail,
    },
  });
}

const statusOperation = (
  subject: string,
  operation: 'revoke' | 'unblock',
  reason: 'access_block' | 'access_unblock',
  sourceVersion: number
) => applyStatusOperation(app, actor, subject, operation, reason, sourceVersion);

/** What the account can sign in with, and which of its sessions still work. */
const signIn = (subject: string) => querySignIn(owner, subject, 'verified_email');

const mailboxOnly = (email: string) => [
  { provider: 'email', provider_subject: email, verified_email: email },
];

function ssoAccount({ withEmail }: { withEmail: boolean }) {
  const org = randomUUID();
  const externalOrg = `org_${randomUUID()}`;
  const connection = `conn_${randomUUID()}`;
  const domain = `${randomUUID().slice(0, 8)}.company.test`;
  authorityFixture.connection(org, {
    workosConnectionId: connection,
    workosOrganizationId: externalOrg,
  });
  authorityFixture.policy(org, 'required');
  authorityFixture.domain(org, domain);
  const subject = randomUUID();
  const email = `member-${subject.slice(0, 8)}@${domain}`;
  const identities: Snapshot['verified_identities'] = [
    {
      provider: 'workos',
      provider_subject: `workos_${subject}`,
      linked_at: linkedAt,
      verified_email: email,
      workos_connection_id: connection,
    },
  ];
  if (withEmail) identities.push(mailboxIdentity(email));
  const snapshot: Snapshot = {
    ...account(subject),
    primary_email: email,
    sso_authority: {
      app_organization_id: org,
      workos_connection_id: connection,
      workos_organization_id: externalOrg,
      role: 'member',
    },
    verified_identities: identities,
  };
  return { subject, email, snapshot };
}

const floorOf = (subject: string) => queryFloorOf(owner, subject);

async function resetAudits(subject: string) {
  return await auditAttributes(owner, subject, 'ai.kilo.uts.credential_reset.synced');
}

const cutoffOf = (subject: string) => queryCutoffOf(owner, subject);

describe('a credential reset of an imported account', () => {
  it('leaves only the mailbox method, ends every session, and answers a replay the same way', async () => {
    const first = { ...account(), passkeys: [passkey()] };
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    expect(await signIn(subject)).toMatchObject({ passkeys: 1, sessions: 1, account: active });
    const operationId = randomUUID();

    expect(await reset(subject, email, 101, { operationId })).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'subject', id: subject }),
      ]),
    });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await floorOf(subject)).toBe(101);
    expect(await resetAudits(subject)).toEqual([
      {
        operationId,
        requestedBy: actor,
        sourceVersion: 101,
        removedMethods: 1,
        removedPasskeys: 1,
        mailboxKept: true,
        mailboxAdded: false,
        recoveryRequired: false,
      },
    ]);

    const cutoff = await cutoffOf(subject);
    expect(await reset(subject, email, 101, { operationId })).toMatchObject({
      outcome: 'already_applied',
    });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await resetAudits(subject)).toHaveLength(1);
    await expect(reset(subject, `other-${email}`, 101, { operationId })).rejects.toMatchObject({
      sqlState: '22023',
    });

    expect(await copy(first)).toEqual({ outcome: 'refused', error: 'stale' });
    expect(await signIn(subject)).toMatchObject({ methods: mailboxOnly(email), passkeys: 0 });
  });

  it('adds the mailbox method to a Google-only account, and the next copy adopts that row', async () => {
    const base = account();
    const { app_user_id: subject, primary_email: email } = base;
    const googleOnly = { ...base, verified_identities: [google(subject, email)] };
    expect(await copy(googleOnly)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);

    expect(await reset(subject, email, 101)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({ removedMethods: 1, mailboxAdded: true, recoveryRequired: false }),
    ]);
    const method = async () =>
      (
        await owner.query<{ id: string; ref: string | null }>(
          `SELECT id, encode(legacy_credential_ref, 'hex') AS ref FROM uts.sign_in_methods
           WHERE account_id = $1`,
          [subject]
        )
      ).rows;
    const [added] = await method();
    expect(added.ref).toBeNull();

    expect(await copy(googleOnly)).toEqual({ outcome: 'refused', error: 'stale' });
    const emailOnly = {
      ...base,
      source_version: 101,
      verified_identities: [mailboxIdentity(email)],
    };
    expect(await copy(emailOnly)).toMatchObject({ outcome: 'imported' });
    expect(await method()).toEqual([
      {
        id: added.id,
        ref: createHash('sha256').update(`identity:email:${email}`).digest('hex'),
      },
    ]);
    expect(await signIn(subject)).toMatchObject({ methods: mailboxOnly(email), account: active });
  });

  it('revokes only, and keeps the methods, when the account is newer than the reset', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    expect(await reset(subject, email, 99)).toMatchObject({ outcome: 'already_applied' });
    expect(await signIn(subject)).toEqual({
      methods: [
        ...mailboxOnly(email),
        { provider: 'google', provider_subject: `google-${subject}`, verified_email: email },
      ],
      passkeys: 0,
      sessions: 0,
      account: active,
    });
  });

  it('removes the methods after a newer block reached UTS first, so the unblock restores only the mailbox', async () => {
    const first = { ...account(), passkeys: [passkey()] };
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    // Web's drain sends an access block ahead of every older effect of the subject, a pending
    // reset included.
    expect(await statusOperation(subject, 'revoke', 'access_block', 102)).toMatchObject({
      outcome: 'applied',
    });

    expect(await reset(subject, email, 101)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: { status: 'blocked', recovery: false },
    });
    await owner.query(
      "UPDATE uts.accounts SET blocked_at = now() - interval '61 seconds' WHERE id = $1",
      [subject]
    );
    expect(await statusOperation(subject, 'unblock', 'access_unblock', 103)).toMatchObject({
      outcome: 'applied',
    });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
  });

  it('removes the methods when only the account email version is newer than the reset', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    expect(
      await app.syncPrimaryEmail({
        ...caller,
        actor,
        operationId: randomUUID(),
        subject,
        primaryEmail: email,
        sourceVersion: 102,
      })
    ).toMatchObject({ outcome: 'already_applied' });

    expect(await reset(subject, email, 101)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
  });
});

describe('a credential reset that cannot leave a usable mailbox', () => {
  it('quarantines an account whose Web mailbox another account holds as its primary address', async () => {
    const holder = account();
    const target = account();
    expect(await copy(holder)).toMatchObject({ outcome: 'imported' });
    expect(await copy(target)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, target.app_user_id);

    expect(await reset(target.app_user_id, holder.primary_email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(target.app_user_id)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await signIn(holder.app_user_id)).toMatchObject({
      methods: expect.arrayContaining(mailboxOnly(holder.primary_email)),
      account: active,
    });
  });

  it('removes the method of a Web mailbox that is not the account primary address, leaving none', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: primary } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    const mailbox = `web-${primary}`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [subject, mailbox, mailbox]
    );
    await insertBrowserSession(owner, subject);

    expect(await reset(subject, mailbox, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({ removedMethods: 3, mailboxKept: false, recoveryRequired: true }),
    ]);
  });

  it('quarantines an account whose mailbox method another account owns', async () => {
    const base = account();
    const { app_user_id: subject, primary_email: email } = base;
    expect(await copy({ ...base, verified_identities: [google(subject, email)] })).toMatchObject({
      outcome: 'imported',
    });
    const other = account();
    expect(
      await copy({
        ...other,
        verified_identities: [google(other.app_user_id, other.primary_email)],
      })
    ).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'email', $2, $3)`,
      [other.app_user_id, email, email]
    );

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await signIn(other.app_user_id)).toMatchObject({
      methods: expect.arrayContaining(mailboxOnly(email)),
      account: active,
    });
  });

  it('quarantines an account with a pending mailbox move, leaving it no method', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    await owner.query(
      `INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version)
       VALUES ($1, $2, 100)`,
      [subject, `moved-${email}`]
    );

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
  });

  it('keeps an account already in recovery quarantined, adding its mailbox method when the domain allows it', async () => {
    const base = account();
    const { app_user_id: subject, primary_email: email } = base;
    expect(await copy({ ...base, verified_identities: [google(subject, email)] })).toMatchObject({
      outcome: 'imported',
    });
    await insertBrowserSession(owner, subject);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({ mailboxKept: true, mailboxAdded: true, recoveryRequired: true }),
    ]);
  });

  it('retries without writing anything when the policy read fails for an account already in recovery', async () => {
    const base = account();
    const { app_user_id: subject, primary_email: email } = base;
    expect(await copy({ ...base, verified_identities: [google(subject, email)] })).toMatchObject({
      outcome: 'imported',
    });
    await insertBrowserSession(owner, subject);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);

    await expect(reset(subject, email, 101, { store: appWithoutSso })).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ sessions: 1, account: quarantined });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await resetAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'credential_reset_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });

  it('removes the mailbox method from an account already in recovery whose domain requires SSO', async () => {
    const { subject, email, snapshot } = ssoAccount({ withEmail: true });
    expect(await copy(snapshot)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({ mailboxKept: false, mailboxAdded: false, recoveryRequired: true }),
    ]);
  });

  it('never adds a mailbox method for an account already in recovery whose domain requires SSO', async () => {
    const { subject, email, snapshot } = ssoAccount({ withEmail: false });
    expect(await copy(snapshot)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({ mailboxKept: false, mailboxAdded: false, recoveryRequired: true }),
    ]);
  });

  it('quarantines an account that was never copied from Web without deleting its methods', async () => {
    const subject = `oauth/reset-${randomUUID()}`;
    const email = `${randomUUID()}@example.test`;
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      subject,
      email,
    ]);
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES ($1, 'google', $2, $3)`,
      [subject, `google-${subject}`, email]
    );
    await insertBrowserSession(owner, subject);

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [
        { provider: 'google', provider_subject: `google-${subject}`, verified_email: email },
      ],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
  });

  it('quarantines an account whose domain requires SSO, removing every sign-in method', async () => {
    const { subject, email, snapshot } = ssoAccount({ withEmail: true });
    expect(await copy(snapshot)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);

    expect(await reset(subject, email, 101)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await resetAudits(subject)).toEqual([
      expect.objectContaining({
        removedMethods: 2,
        mailboxKept: false,
        mailboxAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('retries without writing anything when the policy read fails and decides the outcome', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);

    await expect(reset(subject, email, 101, { store: appWithoutSso })).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ sessions: 1, account: active });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await floorOf(subject)).toBeNull();
    expect(await resetAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'credential_reset_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });
});

describe('a credential reset of an account UTS does not hold', () => {
  it('tombstones the subject: an older copy is stale and the newer mailbox-only copy imports', async () => {
    const older = account();
    const { app_user_id: subject, primary_email: email } = older;
    expect(await reset(subject, email, 100)).toMatchObject({ outcome: 'no_subject' });
    const {
      rows: [tombstone],
    } = await owner.query<{ operation: string; reason: string; created_at: string }>(
      `SELECT operation::text AS operation, reason, created_at::text AS created_at
       FROM uts.subject_tombstones WHERE subject = $1`,
      [subject]
    );
    expect(tombstone).toMatchObject({
      operation: 'credential_reset_sync',
      reason: 'account_recovery',
    });
    expect(await floorOf(subject)).toBe(100);

    expect(await copy({ ...older, source_version: 99 })).toEqual({
      outcome: 'refused',
      error: 'stale',
    });
    expect(
      await copy({ ...older, source_version: 101, verified_identities: [mailboxIdentity(email)] })
    ).toMatchObject({ outcome: 'imported' });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    const {
      rows: [revoked],
    } = await owner.query<{ kept: boolean }>(
      'SELECT revoked_before = $2::timestamptz AS kept FROM uts.accounts WHERE id = $1',
      [subject, tombstone.created_at]
    );
    expect(revoked).toEqual({ kept: true });
  });
});

describe('the credential delete guard under reset evidence', () => {
  it('refuses to delete the kept primary mailbox method when the reset receipt names no mailbox', async () => {
    const first = account();
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    const forger = await db.connect('uts_app_a');
    const operationId = randomUUID();
    const eventId = randomUUID();
    const envelope = {
      specversion: '1.0',
      id: eventId,
      source: 'kilo:uts:development',
      type: 'ai.kilo.uts.credential_reset.synced',
      datacontenttype: 'application/json',
      data: {
        classUid: 3001,
        activityId: 99,
        outcome: 'success',
        actor: { kind: 'workload', id: 'web' },
        attributes: { operationId, mailboxKept: true },
      },
    };
    await forger.query('BEGIN');
    await forger.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, clock_timestamp(), now() + interval '70 minutes')
       ON CONFLICT (kind, subject_id) DO UPDATE SET revoked_at = now()`,
      [subject]
    );
    await forger.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, 'ai.kilo.uts.credential_reset.synced', $2, $3::jsonb || jsonb_build_object(
         'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
      [eventId, subject, JSON.stringify(envelope)]
    );
    await forger.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
         feed_entries, expires_at, credential_target_ref, credential_recovery_required)
       VALUES ($1, 'credential_reset_sync', $2, 101, '[]'::jsonb, now() + interval '7 days', NULL, false)`,
      [operationId, subject]
    );
    const deleted = await forger.query(
      `DELETE FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'email'`,
      [subject]
    );
    expect(deleted.rowCount).toBe(1);
    await expect(forger.query('COMMIT')).rejects.toMatchObject({
      code: '23514',
      message: 'credential deletion requires the matching authority operation',
    });
    expect(await signIn(subject)).toMatchObject({
      methods: expect.arrayContaining(mailboxOnly(email)),
    });
  });
});

describe('a held credential reset', () => {
  it('applies under its prepared hold and commits with only the mailbox method', async () => {
    const first = { ...account(), passkeys: [passkey()] };
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const body = {
      operation_id: randomUUID(),
      subject,
      actor,
      source_version: 101,
      primary_email: email,
    };
    const prepared = await app.authorityHold({
      ...caller,
      action: 'prepare',
      request: {
        subject,
        intent_id: randomUUID(),
        predecessor_version: 100,
        mutation_digest: 'a'.repeat(64),
        effects: [{ kind: 'credential-reset', body }],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(JSON.stringify(prepared));
    expect(await signIn(subject)).toMatchObject({
      account: { status: 'blocked', recovery: false },
    });

    expect(await app.syncCredentialReset({ ...caller, request: body })).toMatchObject({
      outcome: 'applied',
    });
    const reference = {
      subject,
      intent_id: prepared.intent_id,
      batch_digest: prepared.batch_digest,
    };
    expect(
      await app.authorityHold({ ...caller, action: 'commit', request: reference })
    ).toMatchObject({ outcome: 'committed', applied_count: 1 });
    expect(await signIn(subject)).toEqual({
      methods: mailboxOnly(email),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await app.syncCredentialReset({ ...caller, request: body })).toMatchObject({
      outcome: 'already_applied',
    });
    expect(await resetAudits(subject)).toHaveLength(1);
  });
});
