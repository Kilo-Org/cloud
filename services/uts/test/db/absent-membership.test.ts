import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { insertAccount, TestDatabase } from './harness';
import { mirrorSsoAuthority } from './sso-stub';

let db: TestDatabase;
let owner: pg.Client;
let subjects: SubjectStore;
let importer: SubjectStore;
const caller = { environment: 'development', workload: 'web' } as const;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  subjects = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    {
      sso: mirrorSsoAuthority(owner),
    }
  );
  importer = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: mirrorSsoAuthority(owner),
    }
  );
});
afterAll(() => db.drop());

it('preserves the initial absence across import and exact replay until account erasure', async () => {
  const subject = `membership:${randomUUID()}`;
  const actor = 'system:test';
  const primaryEmail = `${randomUUID()}@example.test`;
  const missing = {
    ...caller,
    subject,
    actor,
    operationId: randomUUID(),
    orgId: randomUUID(),
    role: 'member',
    sourceVersion: 2,
  } as const;
  const absent = { outcome: 'no_subject', feedEntries: [] };
  expect(await subjects.syncMembership(missing)).toEqual(absent);
  expect(
    await importer.importAccount({
      ...caller,
      rpId: 'localhost',
      request: {
        app_user_id: subject,
        primary_email: primaryEmail,
        source_version: 3,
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
        passkeys: [],
        sso_authority: null,
      },
    })
  ).toEqual({ outcome: 'imported' });

  expect(await subjects.syncMembership(missing)).toEqual(absent);
  await expect(subjects.syncMembership({ ...missing, role: 'owner' })).rejects.toMatchObject({
    sqlState: '22023',
  });
  const intent_id = randomUUID();
  const emailId = randomUUID();
  const held = await subjects.authorityHold({
    ...caller,
    action: 'prepare',
    request: {
      intent_id,
      subject,
      predecessor_version: 3,
      mutation_digest: 'a'.repeat(64),
      effects: [
        {
          kind: 'email',
          body: {
            operation_id: emailId,
            subject,
            actor,
            source_version: 4,
            primary_email: primaryEmail,
          },
        },
      ],
    },
  });
  if (held.outcome !== 'prepared') throw new Error('expected an email hold');
  const ref = { intent_id, subject, batch_digest: held.batch_digest };
  expect(await subjects.syncMembership(missing)).toEqual(absent);
  expect(await subjects.authorityHold({ ...caller, action: 'status', request: ref })).toMatchObject(
    { outcome: 'prepared', applied_count: 0 }
  );
  await expect(subjects.syncMembership({ ...missing, role: 'owner' })).rejects.toMatchObject({
    sqlState: '22023',
  });
  await expect(
    subjects.syncMembership({ ...missing, operationId: randomUUID() })
  ).rejects.toMatchObject({ sqlState: '40001' });
  expect(
    await subjects.syncPrimaryEmail({
      ...caller,
      subject,
      actor,
      operationId: emailId,
      primaryEmail,
      sourceVersion: 4,
    })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(await subjects.authorityHold({ ...caller, action: 'commit', request: ref })).toMatchObject(
    { outcome: 'committed', applied_count: 1 }
  );
  expect(await subjects.syncMembership(missing)).toEqual(absent);
  expect(await subjects.authorityHold({ ...caller, action: 'status', request: ref })).toMatchObject(
    { outcome: 'committed', applied_count: 1 }
  );
  const receipts = () =>
    owner.query('SELECT operation_id FROM uts.absent_membership_receipts WHERE subject = $1', [
      subject,
    ]);
  expect((await receipts()).rows).toEqual([{ operation_id: missing.operationId }]);
  expect(
    (await owner.query('SELECT 1 FROM uts.org_memberships WHERE account_id = $1', [subject]))
      .rowCount
  ).toBe(0);

  const deleteId = randomUUID();
  const deleted = await subjects.authorityHold({
    ...caller,
    action: 'prepare',
    request: {
      intent_id: randomUUID(),
      subject,
      predecessor_version: 4,
      mutation_digest: 'b'.repeat(64),
      effects: [
        {
          kind: 'revoke',
          body: {
            operation_id: deleteId,
            subject,
            actor,
            source_version: 5,
            reason: 'account_deleted',
          },
        },
      ],
    },
  });
  expect(deleted).toMatchObject({ outcome: 'prepared' });

  expect(
    await subjects.applyOperation({
      ...caller,
      subject,
      actor,
      operation: 'revoke',
      reason: 'account_deleted',
      sourceVersion: 5,
      operationId: deleteId,
    })
  ).toMatchObject({ outcome: 'applied' });
  expect((await receipts()).rowCount).toBe(0);
  await expect(subjects.syncMembership(missing)).rejects.toMatchObject({ sqlState: '40001' });
  expect((await receipts()).rowCount).toBe(0);
});

it('distinguishes missing accounts from blocked accounts without projecting their memberships', async () => {
  const orgId = randomUUID();
  const blocked = await insertAccount(owner);
  await subjects.syncMembership({
    ...caller,
    subject: blocked,
    orgId,
    actor: 'system:test',
    role: 'member',
    sourceVersion: 1,
    operationId: randomUUID(),
  });
  await owner.query(
    "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
    [blocked]
  );

  await expect(
    subjects.readMembershipProjection({
      subject: `membership:${randomUUID()}`,
      organization_ids: [orgId],
    })
  ).resolves.toEqual({ outcome: 'absent' });
  await expect(
    subjects.readMembershipProjection({ subject: blocked, organization_ids: [orgId] })
  ).resolves.toEqual({ outcome: 'inactive' });
});

it('repairs an absent membership or the exact active revision but never reactivates a removal', async () => {
  const subject = await insertAccount(owner);
  const orgId = randomUUID();
  const unrelatedOrgId = randomUUID();
  const project = () => subjects.readMembershipProjection({ subject, organization_ids: [orgId] });
  const membership = { ...caller, subject, orgId, actor: 'system:test' };
  const sync = (
    input: Pick<Parameters<SubjectStore['syncMembership']>[0], 'role' | 'sourceVersion' | 'repair'>
  ) => subjects.syncMembership({ ...membership, ...input, operationId: randomUUID() });

  await subjects.syncMembership({
    ...membership,
    orgId: unrelatedOrgId,
    role: 'member',
    sourceVersion: 1,
    operationId: randomUUID(),
  });
  await expect(project()).resolves.toEqual({ outcome: 'active', memberships: [] });
  const first = {
    ...membership,
    operationId: randomUUID(),
    role: 'member',
    sourceVersion: 2,
    repair: { kind: 'missing' },
  } as const;
  await expect(subjects.syncMembership(first)).resolves.toMatchObject({ outcome: 'applied' });
  await expect(subjects.syncMembership(first)).resolves.toMatchObject({
    outcome: 'already_applied',
  });
  await expect(project()).resolves.toEqual({
    outcome: 'active',
    memberships: [{ organization_id: orgId, role: 'member', status: 'active', source_version: 2 }],
  });

  await expect(
    sync({ role: 'admin', sourceVersion: 3, repair: { kind: 'role', source_version: 2 } })
  ).resolves.toMatchObject({ outcome: 'applied' });
  await expect(
    sync({ role: 'owner', sourceVersion: 4, repair: { kind: 'role', source_version: 2 } })
  ).resolves.toMatchObject({ outcome: 'already_applied' });
  await expect(project()).resolves.toEqual({
    outcome: 'active',
    memberships: [{ organization_id: orgId, role: 'admin', status: 'active', source_version: 3 }],
  });

  await expect(sync({ role: null, sourceVersion: 5 })).resolves.toMatchObject({
    outcome: 'applied',
  });
  await expect(
    sync({ role: 'owner', sourceVersion: 6, repair: { kind: 'missing' } })
  ).resolves.toMatchObject({ outcome: 'already_applied' });
  await expect(
    sync({ role: 'owner', sourceVersion: 7, repair: { kind: 'role', source_version: 5 } })
  ).resolves.toMatchObject({ outcome: 'already_applied' });
  await expect(project()).resolves.toEqual({
    outcome: 'active',
    memberships: [{ organization_id: orgId, role: 'admin', status: 'removed', source_version: 5 }],
  });
});
