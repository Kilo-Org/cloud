import { randomBytes, randomUUID } from 'node:crypto';
import { WebMirrorImportRequestSchema, type WebMirrorImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { insertBrowserSession, TestDatabase } from './harness';

type Snapshot = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;
const linkedAt = '2024-01-01T00:00:00.000Z';
const rpId = 'example.test';
let db: TestDatabase;
let owner: pg.Client;
let app: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
});
afterAll(() => db?.drop());

function account(): Snapshot {
  const id = randomUUID();
  const email = `${id}@example.test`;
  return { mode: 'web_mirror', app_user_id: id, primary_email: email, rp_id: rpId,
    status: 'active', source_version: 100, passkeys: [], sso_authority: null,
    verified_identities: [
      { provider: 'google', provider_subject: id, linked_at: linkedAt, verified_email: email, workos_connection_id: null },
      { provider: 'email', provider_subject: email, linked_at: linkedAt, verified_email: email, workos_connection_id: null },
    ],
  };
}

const write = (request: WebMirrorImportRequest) => app.reconcileWebAccount(request, 'development', rpId);

it('adds and removes exact keys, without treating an older or changed equal receipt as success', async () => {
  const first = account();
  const { app_user_id: id } = first;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...first, verified_identities: first.verified_identities.toReversed() }))
    .toMatchObject({ outcome: 'already_imported' });
  const next = { ...first, source_version: 101, verified_identities: [first.verified_identities[1],
    { provider: 'github' as const, provider_subject: 'github-new', linked_at: linkedAt,
      verified_email: null, workos_connection_id: null }] };
  expect(await write({ ...next, source_version: 100 })).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  const sessionId = await insertBrowserSession(owner, id);
  expect(await write(next)).toMatchObject({ outcome: 'imported' });
  expect(await write(first)).toEqual({ outcome: 'refused', error: 'stale' });
  expect((await owner.query('select provider, provider_subject from uts.sign_in_methods where account_id=$1 order by provider::text', [id])).rows)
    .toEqual([{ provider: 'email', provider_subject: first.primary_email }, { provider: 'github', provider_subject: 'github-new' }]);
  expect((await owner.query('select status from uts.browser_sessions where id=$1', [sessionId])).rows)
    .toEqual([{ status: 'revoked' }]);
});

it('refuses another owner and keeps a non-Web method intact', async () => {
  const first = account();
  const second = account();
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const wrongOwner = { ...second, verified_identities: [second.verified_identities[1], first.verified_identities[0]] };
  expect(await write(wrongOwner)).toEqual({ outcome: 'refused', error: 'identity_taken' });
  expect((await owner.query('select id from uts.accounts where id=$1', [second.app_user_id])).rowCount).toBe(0);
  await owner.query(`insert into uts.sign_in_methods (account_id, provider, provider_subject) values ($1, 'discord', $2)`,
    [first.app_user_id, first.app_user_id]);
  expect(await write({ ...first, source_version: 101 })).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  expect((await owner.query(`select account_id from uts.sign_in_methods where provider='discord' and provider_subject=$1`,
    [first.app_user_id])).rows).toEqual([{ account_id: first.app_user_id }]);
});

it('copies all eighteen same-RP passkeys and never lowers a live counter', async () => {
  const passkeys: Snapshot['passkeys'] = Array.from({ length: 18 }, () => ({
    credential_id: randomBytes(32).toString('base64url'), public_key: 'AQID', sign_count: 7,
    transports: ['internal'], backup_eligible: false, backed_up: false, aaguid: null,
    name: 'Test passkey', user_handle: Buffer.alloc(32, 1).toString('base64url'), created_at: linkedAt,
  }));
  const snapshot = { ...account(), passkeys };
  expect(WebMirrorImportRequestSchema.safeParse({ ...snapshot, passkeys: [...passkeys, { ...passkeys[0], credential_id: randomBytes(32).toString('base64url') }] }).success).toBe(false);
  expect(await write({ ...snapshot, rp_id: 'another.test' })).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  const kept = passkeys[0];
  await owner.query('update uts.passkey_credentials set sign_count=19 where credential_id=$1', [Buffer.from(kept.credential_id, 'base64url')]);
  const revised = { ...snapshot, source_version: 101, passkeys: [{ ...kept, name: 'Renamed' }, ...passkeys.slice(2)] };
  expect(await write(revised)).toMatchObject({ outcome: 'imported' });
  expect((await owner.query('select name, sign_count::int as count, rp_id from uts.passkey_credentials where account_id=$1', [snapshot.app_user_id])).rowCount).toBe(17);
  expect((await owner.query('select name, sign_count::int as count, rp_id from uts.passkey_credentials where credential_id=$1', [Buffer.from(kept.credential_id, 'base64url')])).rows)
    .toEqual([{ name: 'Renamed', count: 19, rp_id: rpId }]);
});

it('orders block/unblock and does not restore an erased subject', async () => {
  const initial = account();
  const id = initial.app_user_id;
  expect(await write(initial)).toMatchObject({ outcome: 'imported' });
  await insertBrowserSession(owner, id);
  const block = { ...initial, status: 'blocked' as const, source_version: 101 };
  expect(await write(block)).toMatchObject({ outcome: 'imported', feedEntries: expect.arrayContaining([expect.objectContaining({ kind: 'blocked_account' })]) });
  expect(await write({ ...initial, source_version: 102 })).toEqual({ outcome: 'unavailable' });
  await owner.query(`update uts.accounts set blocked_at=now()-interval '61 seconds' where id=$1`, [id]);
  expect(await write({ ...initial, source_version: 102 })).toMatchObject({ outcome: 'imported' });
  const deleted = { mode: 'web_mirror', app_user_id: id, status: 'deleted', source_version: 103 } as const;
  expect(await write(deleted)).toMatchObject({ outcome: 'imported' });
  expect(await write(deleted)).toMatchObject({ outcome: 'already_imported' });
  expect(await write({ ...initial, source_version: 104 })).toEqual({ outcome: 'refused', error: 'deleted' });
  expect((await owner.query('select reason from uts.subject_tombstones where subject=$1', [id])).rows)
    .toEqual([{ reason: 'account_deleted' }]);
  expect((await owner.query('select id from uts.accounts where id=$1', [id])).rowCount).toBe(0);
});
