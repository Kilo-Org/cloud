import { createHash, randomUUID } from 'node:crypto';
import type { WebMirrorImportRequest, WorkosRelinkRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { clearCredentialRecovery } from '../../src/recovery/store';
import type { SsoAuthority } from '../../src/sso-authority/ports';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { insertBrowserSession, TestDatabase, waitForLockWaiters } from './harness';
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
 * Web's WorkOS relink (`/internal/authority/workos-relink`) as UTS applies it: what each account is
 * left to sign in with, the sessions it ends, and how later copies of the account read it.
 */

const authorityFixture = new AuthorityFixture();
const actor = 'system:workos-relink';
let db: TestDatabase;
let owner: pg.Client;
let operatorStore: IdentityStore;
let copier: SubjectStore;
let app: SubjectStore;
let appWithoutSso: SubjectStore;
let appCountingSso: SubjectStore;
let ssoReads = 0;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  operatorStore = new IdentityStore(await db.connect('uts_kid_revoker_a'));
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
  const countingSso: SsoAuthority = async input => {
    ssoReads++;
    return await authorityFixture.sso(input);
  };
  appCountingSso = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    { sso: countingSso }
  );
});
afterAll(() => db?.drop());

/** An organization whose one connection serves its verified domain, as Web answers it. */
function company() {
  const org = randomUUID();
  const workosOrganization = `org_${randomUUID()}`;
  const connection = `conn_${randomUUID()}`;
  const domain = `${randomUUID().slice(0, 8)}.company.test`;
  authorityFixture.connection(org, {
    workosConnectionId: connection,
    workosOrganizationId: workosOrganization,
  });
  authorityFixture.domain(org, domain);
  return { org, workosOrganization, connection, domain };
}

/** A Google, mailbox and passkey account at version 100 whose primary address is in `domain`. */
function account(domain: string): Snapshot & { sso_authority: null } {
  const subject = randomUUID();
  const email = `member-${subject.slice(0, 8)}@${domain}`;
  return {
    mode: 'web_mirror',
    app_user_id: subject,
    primary_email: email,
    rp_id: rpId,
    status: 'active',
    source_version: 100,
    passkeys: [passkey()],
    sso_authority: null,
    verified_identities: [google(subject, email), mailboxIdentity(email)],
  };
}

const copy = (request: WebMirrorImportRequest) => copyWebAccount(copier, request);

function relinkBody(
  subject: string,
  email: string,
  connection: string,
  sourceVersion: number,
  { deletePasskeys = true, operationId = randomUUID(), providerSubject = `workos_${subject}` } = {}
): WorkosRelinkRequest {
  return {
    operation_id: operationId,
    subject,
    actor,
    source_version: sourceVersion,
    provider_subject: providerSubject,
    verified_email: email,
    workos_connection_id: connection,
    delete_passkeys: deletePasskeys,
  };
}

function relink(body: WorkosRelinkRequest, store: SubjectStore = app) {
  return store.syncWorkosRelink({ ...caller, request: body });
}

const statusOperation = (
  subject: string,
  operation: 'revoke' | 'unblock',
  reason: 'access_block' | 'access_unblock',
  sourceVersion: number
) => applyStatusOperation(app, actor, subject, operation, reason, sourceVersion);

/** What the account can sign in with, and which of its sessions still work. */
const signIn = (subject: string) => querySignIn(owner, subject, 'workos_connection_id');

const workosOnly = (providerSubject: string, connection: string) => [
  { provider: 'workos', provider_subject: providerSubject, workos_connection_id: connection },
];

const floorOf = (subject: string) => queryFloorOf(owner, subject);

async function relinkAudits(subject: string) {
  return await auditAttributes(owner, subject, 'ai.kilo.uts.workos_relink.synced');
}

const cutoffOf = (subject: string) => queryCutoffOf(owner, subject);

describe('a WorkOS relink onto a connection that serves the address', () => {
  it('leaves only the WorkOS method, ends every session, and answers a replay the same way', async () => {
    const { org, workosOrganization, connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    expect(await signIn(subject)).toMatchObject({ passkeys: 1, sessions: 1, account: active });
    const body = relinkBody(subject, email, connection, 101);

    expect(await relink(body)).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'subject', id: subject }),
      ]),
    });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await floorOf(subject)).toBe(101);
    const audits = await relinkAudits(subject);
    expect(audits).toEqual([
      {
        operationId: body.operation_id,
        requestedBy: actor,
        sourceVersion: 101,
        removedMethods: 2,
        removedPasskeys: 1,
        deletePasskeys: true,
        workosKept: true,
        workosAdded: true,
        workosEmailSha256: createHash('sha256').update(email, 'utf8').digest('hex'),
        workosConnectionId: connection,
        recoveryRequired: false,
      },
    ]);
    expect(audits[0]).not.toHaveProperty('workosEmail');

    const cutoff = await cutoffOf(subject);
    expect(await relink(body)).toMatchObject({ outcome: 'already_applied' });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await relinkAudits(subject)).toHaveLength(1);
    for (const changed of [
      { provider_subject: `other-${body.provider_subject}` },
      { verified_email: `other-${email}` },
      { workos_connection_id: `other-${connection}` },
      { workos_connection_id: null },
      { delete_passkeys: false },
    ]) {
      await expect(relink({ ...body, ...changed })).rejects.toMatchObject({ sqlState: '22023' });
    }

    expect(await copy(first)).toEqual({ outcome: 'refused', error: 'stale' });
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
    // The session the relinked sign-in issued, which the next copy must leave alone.
    await insertBrowserSession(owner, subject);
    // Web mirrors every WorkOS method with no verified email: WorkOS proves the SSO tie, not a
    // mailbox (account-import-provider-continuity.ts, account-snapshot.ts).
    const relinked: Snapshot = {
      ...first,
      source_version: 102,
      passkeys: [],
      sso_authority: {
        app_organization_id: org,
        workos_connection_id: connection,
        workos_organization_id: workosOrganization,
        role: 'member',
      },
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: body.provider_subject,
          linked_at: linkedAt,
          verified_email: null,
          workos_connection_id: connection,
        },
      ],
    };
    expect(await copy(relinked)).toMatchObject({ outcome: 'imported' });
    expect(await method()).toEqual([
      {
        id: added.id,
        ref: createHash('sha256').update(`identity:workos:${body.provider_subject}`).digest('hex'),
      },
    ]);
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 1,
      account: active,
    });
  });

  it('keeps the passkeys Web kept, and keeps a WorkOS method UTS already holds', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    const providerSubject = `workos_${subject}`;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, workos_connection_id)
       VALUES ($1, 'workos', $2, $3, $4)`,
      [subject, providerSubject, email, connection]
    );
    await insertBrowserSession(owner, subject);

    expect(
      await relink(relinkBody(subject, email, connection, 101, { deletePasskeys: false }))
    ).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(providerSubject, connection),
      passkeys: 1,
      sessions: 0,
      account: active,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        removedMethods: 2,
        removedPasskeys: 0,
        workosKept: true,
        workosAdded: false,
      }),
    ]);
  });

  it('ends nothing when the account already holds only that method', async () => {
    const { org, workosOrganization, connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    const providerSubject = `workos_${subject}`;
    expect(
      await copy({
        ...first,
        passkeys: [],
        sso_authority: {
          app_organization_id: org,
          workos_connection_id: connection,
          workos_organization_id: workosOrganization,
          role: 'member',
        },
        verified_identities: [
          {
            provider: 'workos',
            provider_subject: providerSubject,
            linked_at: linkedAt,
            verified_email: email,
            workos_connection_id: connection,
          },
        ],
      })
    ).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const cutoff = await cutoffOf(subject);

    expect(await relink(relinkBody(subject, email, connection, 101))).toMatchObject({
      outcome: 'applied',
      feedEntries: [],
    });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(providerSubject, connection),
      passkeys: 0,
      sessions: 1,
      account: active,
    });
    expect(await cutoffOf(subject)).toBe(cutoff);
  });

  it('removes the methods after a newer block reached UTS first, so the unblock restores only the WorkOS method', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    // Web's drain sends an access block ahead of every older effect of the subject, a pending
    // relink included.
    expect(await statusOperation(subject, 'revoke', 'access_block', 102)).toMatchObject({
      outcome: 'applied',
    });
    const body = relinkBody(subject, email, connection, 101);

    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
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
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
  });

  it('removes the methods when only the account email version is newer than the relink', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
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
    const body = relinkBody(subject, email, connection, 101);

    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
  });

  it('changes nothing when the account is newer than the relink', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const before = await signIn(subject);

    expect(await relink(relinkBody(subject, email, connection, 99))).toMatchObject({
      outcome: 'already_applied',
    });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 1, sessions: 1, account: active });
  });
});

describe('a WorkOS connection rollover', () => {
  async function seedConnection() {
    const { org, workosOrganization, connection, domain } = company();
    const first = account(domain);
    const subject = first.app_user_id;
    const providerSubject = `workos_${subject}`;
    const snapshot: Snapshot = {
      ...first,
      passkeys: [],
      sso_authority: {
        app_organization_id: org,
        workos_connection_id: connection,
        workos_organization_id: workosOrganization,
        role: 'member',
      },
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: providerSubject,
          linked_at: linkedAt,
          verified_email: null,
          workos_connection_id: connection,
        },
      ],
    };
    expect(await copy(snapshot)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    expect(await signIn(subject)).toMatchObject({
      methods: workosOnly(providerSubject, connection),
      sessions: 1,
      account: active,
    });
    return { org, workosOrganization, connection, snapshot, subject, providerSubject };
  }

  it('replaces the proven connection, revokes old sessions and preserves the new session on copy', async () => {
    const {
      org,
      workosOrganization,
      connection: oldConnection,
      snapshot,
      subject,
      providerSubject,
    } = await seedConnection();
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
       VALUES ($1, 'workos', $2, $3)`,
      [subject, `other-${providerSubject}`, oldConnection]
    );
    const connection = `conn_${randomUUID()}`;
    authorityFixture.replaceConnection(org, connection);
    const body = relinkBody(subject, snapshot.primary_email, connection, 101, {
      providerSubject,
    });

    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(providerSubject, connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    await insertBrowserSession(owner, subject);
    expect(
      await copy({
        ...snapshot,
        source_version: 102,
        sso_authority: {
          app_organization_id: org,
          workos_connection_id: connection,
          workos_organization_id: workosOrganization,
          role: 'member',
        },
        verified_identities: [
          {
            provider: 'workos',
            provider_subject: providerSubject,
            linked_at: linkedAt,
            verified_email: null,
            workos_connection_id: connection,
          },
        ],
      })
    ).toMatchObject({ outcome: 'imported' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(providerSubject, connection),
      passkeys: 0,
      sessions: 1,
      account: active,
    });
  });

  it('quarantines the account rather than replacing its connection with an unproven one', async () => {
    const { snapshot, subject, providerSubject } = await seedConnection();
    const body = relinkBody(subject, snapshot.primary_email, `conn_${randomUUID()}`, 101, {
      providerSubject,
    });

    expect(await relink(body)).toMatchObject({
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
});

describe('a WorkOS relink that cannot keep its method', () => {
  it('quarantines an account whose connection does not serve the address domain', async () => {
    const { connection } = company();
    const first = account(`${randomUUID().slice(0, 8)}.elsewhere.test`);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);

    expect(await relink(relinkBody(subject, email, connection, 101))).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        removedMethods: 2,
        removedPasskeys: 1,
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('quarantines an account relinked to a connection the authority does not know', async () => {
    const { domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);

    expect(
      await relink(
        relinkBody(subject, email, `conn_${randomUUID()}`, 101, { deletePasskeys: false })
      )
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 1,
      sessions: 0,
      account: quarantined,
    });
  });

  it('quarantines an account relinked with no proven connection, without asking the authority', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const body = { ...relinkBody(subject, email, connection, 101), workos_connection_id: null };
    const reads = ssoReads;

    expect(await relink(body, appCountingSso)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(ssoReads).toBe(reads);
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    const audits = await relinkAudits(subject);
    expect(audits).toEqual([
      expect.objectContaining({
        removedMethods: 2,
        removedPasskeys: 1,
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
    // The audit omits a null attribute, so no relink guard can match a connection it never named.
    expect(audits[0]).not.toHaveProperty('workosConnectionId');
    expect(await relink(body, appCountingSso)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    await expect(
      relink({ ...body, workos_connection_id: connection }, appCountingSso)
    ).rejects.toMatchObject({ sqlState: '22023' });
  });

  it('quarantines an account whose WorkOS identity another account holds', async () => {
    const { connection, domain } = company();
    const target = account(domain);
    const holder = account(domain);
    expect(await copy(target)).toMatchObject({ outcome: 'imported' });
    expect(await copy(holder)).toMatchObject({ outcome: 'imported' });
    const providerSubject = `workos_${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, workos_connection_id)
       VALUES ($1, 'workos', $2, $3, $4)`,
      [holder.app_user_id, providerSubject, holder.primary_email, connection]
    );
    await insertBrowserSession(owner, target.app_user_id);

    expect(
      await relink(
        relinkBody(target.app_user_id, target.primary_email, connection, 101, { providerSubject })
      )
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await signIn(target.app_user_id)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await signIn(holder.app_user_id)).toMatchObject({
      methods: expect.arrayContaining(workosOnly(providerSubject, connection)),
      account: active,
    });
  });

  it('retries when another account takes the identity mid-relink, then quarantines', async () => {
    const { connection, domain } = company();
    const target = account(domain);
    const holder = account(domain);
    expect(await copy(target)).toMatchObject({ outcome: 'imported' });
    expect(await copy(holder)).toMatchObject({ outcome: 'imported' });
    const providerSubject = `workos_${randomUUID()}`;
    const rival = await db.connectAsOwner();
    const observer = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await rival.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await rival.query('BEGIN');
    await rival.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
       VALUES ($1, 'workos', $2, $3)`,
      [holder.app_user_id, providerSubject, connection]
    );
    const body = relinkBody(target.app_user_id, target.primary_email, connection, 101, {
      providerSubject,
    });
    const racing = relink(body);
    await waitForLockWaiters(observer, pid, 1);
    await rival.query('COMMIT');

    await expect(racing).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(await signIn(target.app_user_id)).toMatchObject({ account: active });
    expect(await relink(body)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(target.app_user_id)).toMatchObject({ methods: [], account: quarantined });
    expect(await signIn(holder.app_user_id)).toMatchObject({
      methods: expect.arrayContaining(workosOnly(providerSubject, connection)),
      account: active,
    });
  });

  it('quarantines an account whose verified address is not its primary address', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });

    expect(
      await relink(relinkBody(subject, `other-${randomUUID()}@${domain}`, connection, 101))
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await signIn(subject)).toMatchObject({ methods: [], account: quarantined });
  });

  it('keeps an account already in recovery quarantined, adding its WorkOS method', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );
    const body = relinkBody(subject, email, connection, 101);

    expect(await relink(body)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({ workosAdded: true, recoveryRequired: true }),
    ]);
  });

  it('retries without writing anything when the connection read fails for an account in recovery', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);

    await expect(
      relink(relinkBody(subject, email, connection, 101), appWithoutSso)
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 1, account: quarantined });
    expect(before.methods).toHaveLength(2);
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await relinkAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'workos_relink_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });

  it('retries without writing anything when the connection read fails and decides the outcome', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);

    await expect(
      relink(relinkBody(subject, email, connection, 101), appWithoutSso)
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 1, sessions: 1, account: active });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await floorOf(subject)).toBeNull();
    expect(await relinkAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'workos_relink_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });
});

describe('a WorkOS relink on a domain whose policy requires SSO', () => {
  async function storeWhereConnectionServes(
    connection: string,
    domain: string
  ): Promise<SubjectStore> {
    const sso: SsoAuthority = async input => {
      const answer = await authorityFixture.sso(input);
      if (
        input.kind === 'connection' &&
        input.workosConnectionId === connection &&
        answer.outcome === 'ok'
      )
        return { ...answer, verifiedDomains: [...answer.verifiedDomains, domain] };
      return answer;
    };
    return identityStoreSubjects(
      new IdentityStore(await db.connect('uts_app_a')),
      undefined,
      undefined,
      false,
      { sso }
    );
  }

  async function storeWithFailingDomainPolicy(): Promise<SubjectStore> {
    const sso: SsoAuthority = async input =>
      input.kind === 'domain' ? { outcome: 'retry' } : await authorityFixture.sso(input);
    return identityStoreSubjects(
      new IdentityStore(await db.connect('uts_app_a')),
      undefined,
      undefined,
      false,
      { sso }
    );
  }

  it('quarantines a relink onto another organization connection when the domain requires SSO', async () => {
    const ownerOrg = company();
    const otherOrg = company();
    const first = account(ownerOrg.domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    authorityFixture.policy(ownerOrg.org, 'required');
    await insertBrowserSession(owner, subject);
    const store = await storeWhereConnectionServes(otherOrg.connection, ownerOrg.domain);
    const body = relinkBody(subject, email, otherOrg.connection, 101);

    expect(await relink(body, store)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('removes an existing WorkOS method bound to another organization when the domain requires SSO', async () => {
    const ownerOrg = company();
    const otherOrg = company();
    const first = account(ownerOrg.domain);
    const { app_user_id: subject, primary_email: email } = first;
    const providerSubject = `workos_${subject}`;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    authorityFixture.policy(ownerOrg.org, 'required');
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, workos_connection_id)
       VALUES ($1, 'workos', $2, $3, $4)`,
      [subject, providerSubject, email, otherOrg.connection]
    );
    await insertBrowserSession(owner, subject);
    const store = await storeWhereConnectionServes(otherOrg.connection, ownerOrg.domain);
    const body = relinkBody(subject, email, otherOrg.connection, 101, { providerSubject });

    expect(await relink(body, store)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        removedMethods: 3,
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('does not add another organization WorkOS method to an account already in recovery', async () => {
    const ownerOrg = company();
    const otherOrg = company();
    const first = account(ownerOrg.domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    authorityFixture.policy(ownerOrg.org, 'required');
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );
    const store = await storeWhereConnectionServes(otherOrg.connection, ownerOrg.domain);
    const body = relinkBody(subject, email, otherOrg.connection, 101);

    expect(await relink(body, store)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('keeps a WorkOS method on a connection of the organization requiring SSO', async () => {
    const ownerOrg = company();
    const first = account(ownerOrg.domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    authorityFixture.policy(ownerOrg.org, 'required');
    await insertBrowserSession(owner, subject);
    const body = relinkBody(subject, email, ownerOrg.connection, 101);

    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, ownerOrg.connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        workosKept: true,
        workosAdded: true,
        recoveryRequired: false,
      }),
    ]);
  });

  it('fails closed when the required SSO policy is misconfigured', async () => {
    const ownerOrg = company();
    const first = account(ownerOrg.domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    const otherOrg = company();
    authorityFixture.domain(otherOrg.org, ownerOrg.domain);
    authorityFixture.policy(ownerOrg.org, 'required');
    await insertBrowserSession(owner, subject);
    const body = relinkBody(subject, email, otherOrg.connection, 101);

    expect(await relink(body)).toMatchObject({
      outcome: 'refused',
      error: 'credential_recovery_required',
    });
    expect(await signIn(subject)).toEqual({
      methods: [],
      passkeys: 0,
      sessions: 0,
      account: quarantined,
    });
    expect(await relinkAudits(subject)).toEqual([
      expect.objectContaining({
        workosKept: false,
        workosAdded: false,
        recoveryRequired: true,
      }),
    ]);
  });

  it('retries without writing anything when the domain policy read fails', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);
    const store = await storeWithFailingDomainPolicy();

    await expect(relink(relinkBody(subject, email, connection, 101), store)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 1, sessions: 1, account: active });
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await floorOf(subject)).toBeNull();
    expect(await relinkAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'workos_relink_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });

  it('retries without writing anything when the domain policy read fails for an account in recovery', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now(),
         credential_recovery_required = true WHERE id = $1`,
      [subject]
    );
    const before = await signIn(subject);
    const cutoff = await cutoffOf(subject);
    const store = await storeWithFailingDomainPolicy();

    await expect(relink(relinkBody(subject, email, connection, 101), store)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(await signIn(subject)).toEqual(before);
    expect(before).toMatchObject({ passkeys: 1, account: quarantined });
    expect(before.methods).toHaveLength(2);
    expect(await cutoffOf(subject)).toBe(cutoff);
    expect(await relinkAudits(subject)).toEqual([]);
    const { rows } = await owner.query(
      `SELECT 1 FROM uts.subject_operations WHERE target = $1 AND operation = 'workos_relink_sync'`,
      [subject]
    );
    expect(rows).toEqual([]);
  });
});

describe('a WorkOS relink of an account UTS does not hold', () => {
  it('tombstones the subject: an older copy is stale and the newer copy imports', async () => {
    const { connection, domain } = company();
    const older = account(domain);
    const { app_user_id: subject, primary_email: email } = older;
    expect(await relink(relinkBody(subject, email, connection, 100))).toMatchObject({
      outcome: 'no_subject',
    });
    const {
      rows: [tombstone],
    } = await owner.query<{ operation: string; reason: string; created_at: string }>(
      `SELECT operation::text AS operation, reason, created_at::text AS created_at
       FROM uts.subject_tombstones WHERE subject = $1`,
      [subject]
    );
    expect(tombstone).toMatchObject({ operation: 'workos_relink_sync', reason: 'workos_relink' });
    expect(await floorOf(subject)).toBe(100);

    expect(await copy({ ...older, source_version: 99 })).toEqual({
      outcome: 'refused',
      error: 'stale',
    });
    expect(
      await copy({
        ...older,
        source_version: 101,
        passkeys: [],
        verified_identities: [mailboxIdentity(email)],
      })
    ).toMatchObject({ outcome: 'imported' });
    const {
      rows: [revoked],
    } = await owner.query<{ kept: boolean }>(
      'SELECT revoked_before = $2::timestamptz AS kept FROM uts.accounts WHERE id = $1',
      [subject, tombstone.created_at]
    );
    expect(revoked).toEqual({ kept: true });
  });
});

describe('the credential delete guard under relink evidence', () => {
  async function writeRelinkEvidence(
    forger: pg.Client,
    subject: string,
    attributes: Record<string, unknown>,
    ref: Buffer | null
  ) {
    const operationId = randomUUID();
    const eventId = randomUUID();
    const envelope = {
      specversion: '1.0',
      id: eventId,
      source: 'kilo:uts:development',
      type: 'ai.kilo.uts.workos_relink.synced',
      datacontenttype: 'application/json',
      data: {
        classUid: 3001,
        activityId: 99,
        outcome: 'success',
        actor: { kind: 'workload', id: 'web' },
        attributes: { operationId, ...attributes },
      },
    };
    await forger.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, 'ai.kilo.uts.workos_relink.synced', $2, $3::jsonb || jsonb_build_object(
         'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
      [eventId, subject, JSON.stringify(envelope)]
    );
    await forger.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
         feed_entries, expires_at, credential_target_ref, credential_recovery_required)
       VALUES ($1, 'workos_relink_sync', $2, 101, '[]'::jsonb, now() + interval '7 days', $3, false)`,
      [operationId, subject, ref]
    );
  }

  async function forge(subject: string, attributes: Record<string, unknown>, ref: Buffer | null) {
    const forger = await db.connect('uts_app_a');
    await forger.query('BEGIN');
    await forger.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, clock_timestamp(), now() + interval '70 minutes')
       ON CONFLICT (kind, subject_id) DO UPDATE SET revoked_at = now()`,
      [subject]
    );
    await writeRelinkEvidence(forger, subject, attributes, ref);
    return forger;
  }

  it.each([
    { mismatch: 'the audited old connection differs', wrongOldConnection: true },
    { mismatch: 'no replacement is inserted', omitReplacement: true },
    { mismatch: 'the replacement belongs to another account', otherAccount: true },
    { mismatch: 'the replacement reuses the old connection', sameConnection: true },
    { mismatch: 'the audit does not confirm adding the replacement', workosAdded: false },
    { mismatch: 'the audit does not confirm keeping the identity', workosKept: false },
    {
      mismatch: 'the audit omits the replaced connection while claiming an add',
      workosKept: false,
      omitReplacedConnection: true,
      omitReplacement: true,
    },
    { mismatch: 'deletion and addition come from separate receipts', splitEvidence: true },
  ])('refuses a connection rollover when $mismatch', async test => {
    const { connection: oldConnection, domain } = company();
    const accountBefore = account(domain);
    const { app_user_id: subject, primary_email: email } = accountBefore;
    const providerSubject = `workos_${subject}`;
    expect(await copy(accountBefore)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
       VALUES ($1, 'workos', $2, $3)`,
      [subject, providerSubject, oldConnection]
    );

    const replacementAccount = test.otherAccount ? account(domain) : accountBefore;
    if (test.otherAccount)
      expect(await copy(replacementAccount)).toMatchObject({ outcome: 'imported' });
    const connection = test.sameConnection ? oldConnection : `conn_${randomUUID()}`;
    const ref = createHash('sha256').update(`identity:workos:${providerSubject}`).digest();
    const insertEvidence = {
      workosAdded: true,
      workosKept: true,
      workosEmail: email,
      workosConnectionId: connection,
    };
    const audit = {
      ...insertEvidence,
      workosAdded: test.splitEvidence ? false : (test.workosAdded ?? true),
      workosKept: test.splitEvidence ? false : (test.workosKept ?? true),
      ...(test.omitReplacedConnection || test.splitEvidence
        ? {}
        : {
            workosReplacedConnectionId: test.wrongOldConnection
              ? `conn_${randomUUID()}`
              : oldConnection,
          }),
    };
    const forger = await forge(subject, audit, ref);
    const deleted = await forger.query(
      `DELETE FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'workos'`,
      [subject]
    );
    expect(deleted.rowCount).toBe(1);

    if (!test.omitReplacement) {
      // Satisfy the insert guard independently when testing the delete guard's stricter evidence.
      if (test.otherAccount || test.workosAdded === false || test.splitEvidence)
        await writeRelinkEvidence(
          forger,
          replacementAccount.app_user_id,
          { ...insertEvidence, workosEmail: replacementAccount.primary_email },
          ref
        );
      await forger.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id)
         VALUES ($1, 'workos', $2, $3)`,
        [replacementAccount.app_user_id, providerSubject, connection]
      );
    }
    await expect(forger.query('COMMIT')).rejects.toMatchObject({
      code: '23514',
      message: 'credential deletion requires the matching authority operation',
    });
    expect(await signIn(subject)).toMatchObject({
      methods: expect.arrayContaining(workosOnly(providerSubject, oldConnection)),
    });
  });

  it('refuses to delete the kept WorkOS method when the relink receipt names no identity', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    const providerSubject = `workos_${subject}`;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email, workos_connection_id)
       VALUES ($1, 'workos', $2, $3, $4)`,
      [subject, providerSubject, email, connection]
    );
    const forger = await forge(subject, { workosKept: true, deletePasskeys: true }, null);
    const deleted = await forger.query(
      `DELETE FROM uts.sign_in_methods WHERE account_id = $1 AND provider = 'workos'`,
      [subject]
    );
    expect(deleted.rowCount).toBe(1);
    await expect(forger.query('COMMIT')).rejects.toMatchObject({
      code: '23514',
      message: 'credential deletion requires the matching authority operation',
    });
    expect(await signIn(subject)).toMatchObject({
      methods: expect.arrayContaining(workosOnly(providerSubject, connection)),
    });
  });

  it('refuses to delete a passkey when the relink audit does not say Web deleted them', async () => {
    const { domain } = company();
    const first = account(domain);
    const { app_user_id: subject } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    const forger = await forge(
      subject,
      { workosKept: false },
      createHash('sha256').update(`identity:workos:workos_${subject}`).digest()
    );
    const deleted = await forger.query(
      'DELETE FROM uts.passkey_credentials WHERE account_id = $1',
      [subject]
    );
    expect(deleted.rowCount).toBe(1);
    await expect(forger.query('COMMIT')).rejects.toMatchObject({
      code: '23514',
      message: 'credential deletion requires the matching authority operation',
    });
    expect(await signIn(subject)).toMatchObject({ passkeys: 1 });
  });

  it.each([
    ['a different address', (email: string) => `other-${email}`],
    ['no address', () => undefined],
  ])(
    'refuses to insert a WorkOS method when the relink audit names %s',
    async (_label, emailFor) => {
      const { connection, domain } = company();
      const first = account(domain);
      const { app_user_id: subject, primary_email: email } = first;
      const providerSubject = `workos_${randomUUID()}`;
      expect(await copy(first)).toMatchObject({ outcome: 'imported' });
      const workosEmail = emailFor(email);
      const forger = await forge(
        subject,
        {
          workosAdded: true,
          workosConnectionId: connection,
          ...(workosEmail === undefined ? {} : { workosEmail }),
        },
        createHash('sha256').update(`identity:workos:${providerSubject}`).digest()
      );
      const {
        rows: [allowed],
      } = await forger.query<{ ok: boolean }>('SELECT uts.is_current_workos_relink($1, $2) AS ok', [
        subject,
        connection,
      ]);
      expect(allowed).toEqual({ ok: false });
      await expect(
        forger.query(
          `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id, added_at)
           VALUES ($1, 'workos', $2, $3, now())`,
          [subject, providerSubject, connection]
        )
      ).rejects.toMatchObject({ code: '42501' });
      await forger.query('ROLLBACK');

      // Also exercise the deferred proof trigger directly as uts_import (which is not subject to
      // uts_app's restrictive insert policy, while still subject to sign_in_method_proof).
      const triggerForger = await db.connect('uts_import');
      const opId = randomUUID();
      const evId = randomUUID();
      await triggerForger.query('BEGIN');
      await triggerForger.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
         VALUES ($1, 'ai.kilo.uts.workos_relink.synced', $2, $3::jsonb || jsonb_build_object(
           'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
        [
          evId,
          subject,
          JSON.stringify({
            specversion: '1.0',
            id: evId,
            source: 'kilo:uts:development',
            type: 'ai.kilo.uts.workos_relink.synced',
            datacontenttype: 'application/json',
            data: {
              classUid: 3001,
              activityId: 99,
              outcome: 'success',
              actor: { kind: 'workload', id: 'web' },
              attributes: {
                operationId: opId,
                workosAdded: true,
                workosConnectionId: connection,
                ...(workosEmail === undefined ? {} : { workosEmail }),
              },
            },
          }),
        ]
      );
      await triggerForger.query(
        `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
           feed_entries, expires_at, credential_target_ref, credential_recovery_required)
         VALUES ($1, 'workos_relink_sync', $2, 101, '[]'::jsonb, now() + interval '7 days', $3, false)`,
        [opId, subject, createHash('sha256').update(`identity:workos:${providerSubject}`).digest()]
      );
      await triggerForger.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id, added_at)
         VALUES ($1, 'workos', $2, $3, now())`,
        [subject, providerSubject, connection]
      );
      await expect(triggerForger.query('COMMIT')).rejects.toMatchObject({
        code: '23514',
        constraint: 'sign_in_method_proof',
      });
    }
  );

  it.each([
    ['legacy plaintext workosEmail', (email: string) => ({ workosEmail: email })],
    [
      'hashed workosEmailSha256',
      (email: string) => ({
        workosEmailSha256: createHash('sha256').update(email, 'utf8').digest('hex'),
      }),
    ],
  ])(
    'accepts %s in both is_current_workos_relink and check_sign_in_method_proof',
    async (_label, emailAttr) => {
      const { connection, domain } = company();
      const first = account(domain);
      const { app_user_id: subject, primary_email: email } = first;
      const providerSubject = `workos_${randomUUID()}`;
      expect(await copy(first)).toMatchObject({ outcome: 'imported' });
      const attr = emailAttr(email);
      const ref = createHash('sha256').update(`identity:workos:${providerSubject}`).digest();

      const appClient = await forge(
        subject,
        {
          workosAdded: true,
          workosConnectionId: connection,
          ...attr,
        },
        ref
      );
      const {
        rows: [allowed],
      } = await appClient.query<{ ok: boolean }>(
        'SELECT uts.is_current_workos_relink($1, $2) AS ok',
        [subject, connection]
      );
      expect(allowed).toEqual({ ok: true });
      await appClient.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id, added_at)
         VALUES ($1, 'workos', $2, $3, now())`,
        [subject, providerSubject, connection]
      );
      await appClient.query('COMMIT');

      // Also verify the deferred proof trigger directly as uts_import on a fresh account.
      const second = account(domain);
      const { app_user_id: importSubject, primary_email: importEmail } = second;
      const importProviderSubject = `workos_${randomUUID()}`;
      expect(await copy(second)).toMatchObject({ outcome: 'imported' });
      const importClient = await db.connect('uts_import');
      const opId = randomUUID();
      const evId = randomUUID();
      await importClient.query('BEGIN');
      await importClient.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
         VALUES ($1, 'ai.kilo.uts.workos_relink.synced', $2, $3::jsonb || jsonb_build_object(
           'time', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
        [
          evId,
          importSubject,
          JSON.stringify({
            specversion: '1.0',
            id: evId,
            source: 'kilo:uts:development',
            type: 'ai.kilo.uts.workos_relink.synced',
            datacontenttype: 'application/json',
            data: {
              classUid: 3001,
              activityId: 99,
              outcome: 'success',
              actor: { kind: 'workload', id: 'web' },
              attributes: {
                operationId: opId,
                workosAdded: true,
                workosConnectionId: connection,
                ...emailAttr(importEmail),
              },
            },
          }),
        ]
      );
      await importClient.query(
        `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version,
           feed_entries, expires_at, credential_target_ref, credential_recovery_required)
         VALUES ($1, 'workos_relink_sync', $2, 101, '[]'::jsonb, now() + interval '7 days', $3, false)`,
        [
          opId,
          importSubject,
          createHash('sha256').update(`identity:workos:${importProviderSubject}`).digest(),
        ]
      );
      await importClient.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, workos_connection_id, added_at)
         VALUES ($1, 'workos', $2, $3, now())`,
        [importSubject, importProviderSubject, connection]
      );
      await importClient.query('COMMIT');
    }
  );
});

describe('a held WorkOS relink', () => {
  it('applies under its prepared hold and commits with only the WorkOS method', async () => {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    await insertBrowserSession(owner, subject);
    const body = relinkBody(subject, email, connection, 101);
    const prepared = await app.authorityHold({
      ...caller,
      action: 'prepare',
      request: {
        subject,
        intent_id: randomUUID(),
        predecessor_version: 100,
        mutation_digest: 'a'.repeat(64),
        effects: [{ kind: 'workos-relink', body }],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(JSON.stringify(prepared));
    expect(await signIn(subject)).toMatchObject({
      account: { status: 'blocked', recovery: false },
    });

    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    const reference = {
      subject,
      intent_id: prepared.intent_id,
      batch_digest: prepared.batch_digest,
    };
    expect(
      await app.authorityHold({ ...caller, action: 'commit', request: reference })
    ).toMatchObject({ outcome: 'committed', applied_count: 1 });
    expect(await signIn(subject)).toEqual({
      methods: workosOnly(body.provider_subject, connection),
      passkeys: 0,
      sessions: 0,
      account: active,
    });
    expect(await relink(body)).toMatchObject({ outcome: 'already_applied' });
    expect(await relinkAudits(subject)).toHaveLength(1);
  });

  async function heldRelinkLeftEmpty() {
    const { connection, domain } = company();
    const first = account(domain);
    const { app_user_id: subject, primary_email: email } = first;
    expect(await copy(first)).toMatchObject({ outcome: 'imported' });
    const body = relinkBody(subject, email, connection, 101);
    const prepared = await app.authorityHold({
      ...caller,
      action: 'prepare',
      request: {
        subject,
        intent_id: randomUUID(),
        predecessor_version: 100,
        mutation_digest: 'a'.repeat(64),
        effects: [{ kind: 'workos-relink', body }],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(JSON.stringify(prepared));
    expect(await relink(body)).toMatchObject({ outcome: 'applied' });
    await owner.query('DELETE FROM uts.sign_in_methods WHERE account_id = $1', [subject]);
    expect(await signIn(subject)).toMatchObject({ methods: [], passkeys: 0 });
    return { subject, prepared };
  }

  it('quarantines and commits a hold whose relink left the account no way in, and clears it', async () => {
    const { subject, prepared } = await heldRelinkLeftEmpty();
    const reference = {
      subject,
      intent_id: prepared.intent_id,
      batch_digest: prepared.batch_digest,
    };
    expect(
      await app.authorityHold({ ...caller, action: 'commit', request: reference })
    ).toMatchObject({ outcome: 'refused', error: 'credential_recovery_required' });
    expect(await signIn(subject)).toMatchObject({
      methods: [],
      passkeys: 0,
      account: quarantined,
    });
    const {
      rows: [hold],
    } = await owner.query<{
      state: string;
      resolved_at: Date | null;
      recovery_required: boolean;
    }>(
      'SELECT state, resolved_at, recovery_required FROM uts.authority_holds WHERE intent_id = $1',
      [prepared.intent_id]
    );
    expect(hold?.state).toBe('committed');
    expect(hold?.resolved_at).toBeInstanceOf(Date);
    expect(hold?.recovery_required).toBe(true);
    expect(
      await auditAttributes(owner, subject, 'ai.kilo.uts.authority_hold.committed')
    ).toContainEqual(
      expect.objectContaining({ intentId: prepared.intent_id, recoveryRequired: true })
    );
    const { rows: revocations } = await owner.query<{ kind: string }>(
      `SELECT kind::text AS kind FROM uts.revocations
       WHERE subject_id = $1 AND kind IN ('subject', 'blocked_account')
       ORDER BY kind`,
      [subject]
    );
    expect(revocations).toEqual([{ kind: 'blocked_account' }, { kind: 'subject' }]);
    for (const action of ['status', 'commit'] as const) {
      expect(await app.authorityHold({ ...caller, action, request: reference })).toMatchObject({
        outcome: 'refused',
        error: 'credential_recovery_required',
      });
    }

    await owner.query(
      `UPDATE uts.accounts SET blocked_at = now() - interval '2 minutes' WHERE id = $1`,
      [subject]
    );
    expect(
      await clearCredentialRecovery(operatorStore, {
        environment: 'development',
        subject,
        operationId: randomUUID(),
        sourceVersion: 101,
        accountId: 'staff-operator-1',
        sessionId: 'staff-session-1',
      })
    ).toMatchObject({ status: 'cleared' });
    expect(await signIn(subject)).toMatchObject({
      account: { status: 'active', recovery: false },
    });
  });

  it('refuses a direct commit of that hold at the database', async () => {
    const { subject, prepared } = await heldRelinkLeftEmpty();
    const forger = await db.connect('uts_app_a');
    await forger.query('BEGIN');
    const commit = async () => {
      await forger.query(
        `UPDATE uts.accounts SET status = 'active', blocked_at = NULL, updated_at = now()
         WHERE id = $1`,
        [subject]
      );
      await forger.query(
        `UPDATE uts.authority_holds SET state = 'committed', resolved_at = now(),
           saved_status = NULL, saved_blocked_at = NULL WHERE intent_id = $1`,
        [prepared.intent_id]
      );
      await forger.query('COMMIT');
    };
    await expect(commit()).rejects.toMatchObject({
      code: '23514',
      message: 'invalid authority hold transition',
    });
    await forger.query('ROLLBACK');
    expect(await signIn(subject)).toMatchObject({
      account: { status: 'blocked', recovery: false },
    });
  });
});
