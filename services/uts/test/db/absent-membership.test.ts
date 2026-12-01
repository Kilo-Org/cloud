import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let subjects: SubjectStore;
const caller = { environment: 'development', workload: 'web' } as const;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  subjects = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
});
afterAll(() => db.drop());

it('preserves the initial absence across import and exact replay until account erasure', async () => {
  const subject = `membership:${randomUUID()}`;
  const actor = 'system:test';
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
    await subjects.importAccount({
      ...caller,
      rpId: 'localhost',
      request: {
        app_user_id: subject,
        primary_email: `${randomUUID()}@example.test`,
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
  const receipts = () =>
    owner.query('SELECT operation_id FROM uts.absent_membership_receipts WHERE subject = $1', [
      subject,
    ]);
  expect((await receipts()).rows).toEqual([{ operation_id: missing.operationId }]);
  expect(
    (await owner.query('SELECT 1 FROM uts.org_memberships WHERE account_id = $1', [subject]))
      .rowCount
  ).toBe(0);

  expect(
    await subjects.applyOperation({
      ...caller,
      subject,
      actor,
      operation: 'revoke',
      reason: 'account_deleted',
      sourceVersion: 4,
      operationId: randomUUID(),
    })
  ).toMatchObject({ outcome: 'applied' });
  expect((await receipts()).rowCount).toBe(0);
  expect(await subjects.syncMembership({ ...missing, operationId: randomUUID() })).toEqual(absent);
  expect((await receipts()).rowCount).toBe(0);
});
