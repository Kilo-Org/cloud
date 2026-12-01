import { randomBytes, randomUUID } from 'node:crypto';
import type { AccountImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let subjects: SubjectStore;
const caller = { environment: 'development', workload: 'web' } as const;
const actor = 'system:scim';

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  subjects = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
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
  subjects.importAccount({ ...caller, request, rpId: 'localhost' });

async function signIn(email: string, provider: 'google' | 'email', methodSubject: string) {
  const result = await owner.query<{ outcome: string; session_account: string | null }>(
    `SELECT outcome, session_account FROM uts.sign_in_with_method('development', $1, $2, $3, true, NULL,
      CASE WHEN $1 = 'email' THEN 'email_code' ELSE 'oauth' END::uts.auth_method,
      $4, NULL, NULL, NULL, NULL, NULL, $5)`,
    [provider, methodSubject, email, randomBytes(32), `uts_${'y'.repeat(26)}`]
  );
  return result.rows[0];
}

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
  const move = {
    ...caller,
    actor,
    operationId: randomUUID(),
    subject,
    sourceVersion: 5,
    primaryEmail: email,
    revokeEmailAccess: true,
  };
  expect(await subjects.syncPrimaryEmail(move)).toMatchObject({
    outcome: 'applied',
    mailboxAction: 'confirm_with_existing_method',
  });
  expect(await subjects.syncPrimaryEmail({ ...move, revokeEmailAccess: false })).toMatchObject({
    outcome: 'already_applied',
    mailboxAction: 'confirm_with_existing_method',
  });
  expect(await signIn(email, 'email', email)).toEqual({
    outcome: 'link_required',
    session_account: null,
  });
  expect(await signIn(email, 'google', randomUUID())).toEqual({
    outcome: 'link_required',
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
});

it('fences a pending mailbox before import without permitting a duplicate or an older address', async () => {
  const original = snapshot();
  const email = `${randomUUID()}@example.test`;
  const base = { ...caller, actor, subject: original.app_user_id, revokeEmailAccess: true };
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 5,
      primaryEmail: email,
    })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.syncPrimaryEmail({
      ...base,
      operationId: randomUUID(),
      sourceVersion: 4,
      primaryEmail: original.primary_email,
    })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(await signIn(email, 'email', email)).toMatchObject({ outcome: 'link_required' });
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

it('preserves absence on membership replay even after import consumes its version fence', async () => {
  const original = snapshot();
  const input = {
    ...caller,
    actor,
    subject: original.app_user_id,
    operationId: randomUUID(),
    sourceVersion: 5,
    orgId: randomUUID(),
    role: 'member',
  } as const;
  expect(await subjects.syncMembership(input)).toMatchObject({ outcome: 'no_subject' });
  expect(await subjects.syncMembership(input)).toMatchObject({ outcome: 'no_subject' });
  expect(await receive({ ...original, source_version: 5 })).toEqual({ outcome: 'imported' });
  expect(await subjects.syncMembership(input)).toMatchObject({ outcome: 'no_subject' });
  await expect(subjects.syncMembership({ ...input, role: 'owner' })).rejects.toMatchObject({
    sqlState: '22023',
  });
  expect(
    (await owner.query('SELECT 1 FROM uts.org_memberships WHERE account_id = $1', [input.subject]))
      .rowCount
  ).toBe(0);
  const reconcile = { ...input, operationId: randomUUID(), sourceVersion: 6 };
  expect(await subjects.syncMembership(reconcile)).toMatchObject({ outcome: 'applied' });
  expect(await subjects.syncMembership(reconcile)).toMatchObject({ outcome: 'already_applied' });
});
