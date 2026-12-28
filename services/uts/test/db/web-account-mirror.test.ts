import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { WebMirrorImportRequestSchema, type WebMirrorImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore, createUtsDb } from '../../src/db/client';
import { openBrowserSession } from '../../src/signin/identity-settlement';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';
import { registerPasskey } from '../../src/signin/passkey/store';
import { identityStoreSubjects, type SubjectStore } from '../../src/subjects/store';
import { runWebMirrorImport } from '../../src/subjects/operations';
import {
  insertAccount,
  insertBotKey,
  insertBrowserSession,
  insertGatePass,
  sqlStateOf,
  TestDatabase,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

type Snapshot = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;
const linkedAt = '2024-01-01T00:00:00.000Z';
const rpId = 'example.test';
const caller = { environment: 'development', workload: 'web' } as const;
let db: TestDatabase;
let owner: pg.Client;
let app: SubjectStore;
let authority: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  authority = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
});
afterAll(() => db?.drop());

function account(): Snapshot & { sso_authority: null } {
  const id = randomUUID();
  const email = `${id}@example.test`;
  return {
    mode: 'web_mirror',
    app_user_id: id,
    primary_email: email,
    rp_id: rpId,
    status: 'active',
    source_version: 100,
    passkeys: [],
    sso_authority: null,
    verified_identities: [
      {
        provider: 'google',
        provider_subject: id,
        linked_at: linkedAt,
        verified_email: email,
        workos_connection_id: null,
      },
      {
        provider: 'email',
        provider_subject: email,
        linked_at: linkedAt,
        verified_email: email,
        workos_connection_id: null,
      },
    ],
  };
}

const write = (request: WebMirrorImportRequest) =>
  app.reconcileWebAccount(request, 'development', rpId);

it('adds and removes exact keys, without treating an older or changed equal receipt as success', async () => {
  const first = account();
  const { app_user_id: id } = first;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(
    await write({ ...first, verified_identities: first.verified_identities.toReversed() })
  ).toMatchObject({ outcome: 'already_imported' });
  const next = {
    ...first,
    source_version: 101,
    verified_identities: [
      first.verified_identities[1],
      {
        provider: 'github' as const,
        provider_subject: 'github-new',
        linked_at: linkedAt,
        verified_email: null,
        workos_connection_id: null,
      },
    ],
  };
  expect(await write({ ...next, source_version: 100 })).toEqual({
    outcome: 'refused',
    error: 'mirror_conflict',
  });
  const sessionId = await insertBrowserSession(owner, id);
  expect(await write(next)).toMatchObject({ outcome: 'imported' });
  expect(await write(first)).toEqual({ outcome: 'refused', error: 'stale' });
  expect(
    await authority.applyOperation({
      ...caller,
      operationId: randomUUID(),
      subject: id,
      operation: 'revoke',
      reason: 'access_block',
      actor: 'system:web',
      sourceVersion: first.source_version,
    })
  ).toMatchObject({ outcome: 'already_applied', feedEntries: [] });
  expect((await owner.query('select status from uts.accounts where id=$1', [id])).rows).toEqual([
    { status: 'active' },
  ]);
  expect(
    (
      await owner.query(
        'select provider, provider_subject from uts.sign_in_methods where account_id=$1 order by provider::text',
        [id]
      )
    ).rows
  ).toEqual([
    { provider: 'email', provider_subject: first.primary_email },
    { provider: 'github', provider_subject: 'github-new' },
  ]);
  expect(
    (await owner.query('select status from uts.browser_sessions where id=$1', [sessionId])).rows
  ).toEqual([{ status: 'revoked' }]);
});

it('flags the bot keys of a subject whose mirrored method loses its verified email', async () => {
  const initial = account();
  const subject = initial.app_user_id;
  expect(await write(initial)).toMatchObject({ outcome: 'imported' });
  const key = await insertBotKey(owner, subject);

  expect(
    await write({
      ...initial,
      source_version: 101,
      verified_identities: initial.verified_identities.map(method =>
        method.provider === 'google' ? { ...method, verified_email: null } : method
      ),
    })
  ).toMatchObject({ outcome: 'imported' });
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
  ).toEqual([{ reason: 'account_recovery' }]);
});

it('does not let a delayed mailbox move replace a newer unchanged snapshot', async () => {
  const first = account();
  const subject = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...first, source_version: 102 })).toMatchObject({ outcome: 'imported' });
  expect(
    await authority.syncPrimaryEmail({
      ...caller,
      subject,
      operationId: randomUUID(),
      actor: 'system:web',
      sourceVersion: 101,
      primaryEmail: `older-${first.primary_email}`,
      move: 'unconfirmed',
    })
  ).toMatchObject({ outcome: 'already_applied' });
  expect(await write({ ...first, source_version: 102 })).toMatchObject({
    outcome: 'already_imported',
  });
});

it('reconciles an unchanged mailbox after a committed hold and a changed mailbox after its planned effect settles', async () => {
  const first = account();
  const subject = first.app_user_id;
  const prepareMailbox = async (predecessor: number, primaryEmail: string) => {
    const effect = {
      ...caller,
      subject,
      operationId: randomUUID(),
      actor: 'system:web',
      sourceVersion: predecessor + 1,
      primaryEmail,
    };
    const prepared = await authority.authorityHold({
      ...caller,
      action: 'prepare',
      request: {
        subject,
        intent_id: randomUUID(),
        predecessor_version: predecessor,
        mutation_digest: 'a'.repeat(64),
        effects: [
          {
            kind: 'email',
            body: {
              subject,
              operation_id: effect.operationId,
              actor: effect.actor,
              source_version: effect.sourceVersion,
              primary_email: primaryEmail,
            },
          },
        ],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(JSON.stringify(prepared));
    return {
      deliver: () => authority.syncPrimaryEmail(effect),
      commit: () =>
        authority.authorityHold({
          ...caller,
          action: 'commit',
          request: { subject, intent_id: prepared.intent_id, batch_digest: prepared.batch_digest },
        }),
    };
  };
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const firstHold = await prepareMailbox(100, first.primary_email);
  expect(await firstHold.deliver()).toMatchObject({ outcome: 'already_applied' });
  expect(await firstHold.commit()).toMatchObject({ outcome: 'committed' });
  const unchanged = { ...first, source_version: 102 };
  expect(await write(unchanged)).toMatchObject({ outcome: 'imported' });
  const primary_email = `moved-${first.primary_email}`;
  const changed: Snapshot = {
    ...unchanged,
    primary_email,
    source_version: 104,
    verified_identities: [
      { ...first.verified_identities[0], verified_email: primary_email },
      {
        ...first.verified_identities[1],
        provider_subject: primary_email,
        verified_email: primary_email,
      },
    ],
  };
  const reconcile = () =>
    runWebMirrorImport(
      {
        environment: caller.environment,
        rpId,
        subjects: work => work(app),
        publish: async () => 'published',
      },
      changed
    );
  expect(await reconcile()).toMatchObject({ outcome: 'unavailable' });
  const nextHold = await prepareMailbox(102, primary_email);
  expect(await reconcile()).toMatchObject({ outcome: 'unavailable' });
  expect(
    (
      await owner.query(
        'select primary_email, credential_import_version from uts.accounts where id=$1',
        [subject]
      )
    ).rows
  ).toEqual([{ primary_email: first.primary_email, credential_import_version: 102n }]);
  expect(await nextHold.deliver()).toMatchObject({ outcome: 'applied' });
  expect(await reconcile()).toMatchObject({ outcome: 'unavailable' });
  expect(await nextHold.commit()).toMatchObject({ outcome: 'committed' });
  expect(await write(changed)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        'select primary_email, credential_import_version from uts.accounts where id=$1',
        [subject]
      )
    ).rows
  ).toEqual([{ primary_email, credential_import_version: 104n }]);
  expect(await write(changed)).toMatchObject({ outcome: 'already_imported' });
  // FIX-03: with the committed hold settled and no new hold prepared, subsequent mirror
  // sub-operations (status block / credential removal) still reconcile cleanly: the historical
  // committed hold must not keep refusing mirror reconciliation as retryable.
  const blockedAfterHold: Snapshot = {
    ...changed,
    status: 'blocked',
    source_version: 106,
  };
  expect(await write(blockedAfterHold)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query('select status, credential_import_version from uts.accounts where id=$1', [
        subject,
      ])
    ).rows
  ).toEqual([{ status: 'blocked', credential_import_version: 106n }]);
});

it('refuses another owner and keeps a non-Web method intact', async () => {
  const first = account();
  const second = account();
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const wrongOwner = {
    ...second,
    verified_identities: [second.verified_identities[1], first.verified_identities[0]],
  };
  expect(await write(wrongOwner)).toEqual({ outcome: 'refused', error: 'identity_taken' });
  expect(
    (await owner.query('select id from uts.accounts where id=$1', [second.app_user_id])).rowCount
  ).toBe(0);
  await owner.query(
    `insert into uts.sign_in_methods (account_id, provider, provider_subject) values ($1, 'discord', $2)`,
    [first.app_user_id, first.app_user_id]
  );
  expect(await write({ ...first, source_version: 101 })).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select account_id from uts.sign_in_methods where provider='discord' and provider_subject=$1`,
        [first.app_user_id]
      )
    ).rows
  ).toEqual([{ account_id: first.app_user_id }]);
});

it('copies all eighteen same-RP passkeys and never lowers a live counter', async () => {
  const passkeys: Snapshot['passkeys'] = Array.from({ length: 18 }, () => ({
    credential_id: randomBytes(32).toString('base64url'),
    public_key: 'AQID',
    sign_count: 7,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Test passkey',
    user_handle: Buffer.alloc(32, 1).toString('base64url'),
    created_at: linkedAt,
  }));
  const snapshot = { ...account(), passkeys };
  expect(
    WebMirrorImportRequestSchema.safeParse({
      ...snapshot,
      passkeys: [
        ...passkeys,
        { ...passkeys[0], credential_id: randomBytes(32).toString('base64url') },
      ],
    }).success
  ).toBe(false);
  expect(await write({ ...snapshot, rp_id: 'another.test' })).toEqual({
    outcome: 'refused',
    error: 'mirror_conflict',
  });
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  const kept = passkeys[0];
  await owner.query('update uts.passkey_credentials set sign_count=19 where credential_id=$1', [
    Buffer.from(kept.credential_id, 'base64url'),
  ]);
  const revised = {
    ...snapshot,
    source_version: 101,
    passkeys: [{ ...kept, name: 'Renamed' }, ...passkeys.slice(2)],
  };
  expect(await write(revised)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        'select name, sign_count::int as count, rp_id from uts.passkey_credentials where account_id=$1',
        [snapshot.app_user_id]
      )
    ).rowCount
  ).toBe(17);
  expect(
    (
      await owner.query(
        'select name, sign_count::int as count, rp_id from uts.passkey_credentials where credential_id=$1',
        [Buffer.from(kept.credential_id, 'base64url')]
      )
    ).rows
  ).toEqual([{ name: 'Renamed', count: 19, rp_id: rpId }]);
});

it('advances a stored passkey counter on a same-revision replay', async () => {
  const key: Snapshot['passkeys'][number] = {
    credential_id: randomBytes(32).toString('base64url'),
    public_key: 'AQID',
    sign_count: 7,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Test passkey',
    user_handle: Buffer.alloc(32, 1).toString('base64url'),
    created_at: linkedAt,
  };
  const snapshot = { ...account(), passkeys: [key] };
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...snapshot, passkeys: [{ ...key, sign_count: 42 }] })).toMatchObject({
    outcome: 'already_imported',
  });
  expect(
    (
      await owner.query(
        'select sign_count::int as count from uts.passkey_credentials where credential_id=$1',
        [Buffer.from(key.credential_id, 'base64url')]
      )
    ).rows
  ).toEqual([{ count: 42 }]);
});

it('fences a credential removed under its legacy alias against a canonical replay', async () => {
  const canonical = randomUUID();
  const legacy = randomUUID();
  const first = account();
  first.source_version = 99;
  first.verified_identities[0] = {
    ...first.verified_identities[0],
    provider_subject: canonical,
    legacy_provider_subject: legacy,
  };
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(
    await authority.syncCredentialRemoval({
      workload: 'web',
      environment: 'development',
      request: {
        operation_id: randomUUID(),
        subject: first.app_user_id,
        actor: 'system:web',
        source_version: 100,
        credential: { kind: 'identity', provider: 'google', provider_subject: legacy },
        assurance: { kind: 'not_attested' },
      },
    })
  ).toMatchObject({ outcome: 'applied' });
  const replay: Snapshot = {
    ...first,
    source_version: 100,
    verified_identities: first.verified_identities.map(identity =>
      identity.provider === 'google'
        ? {
            provider: 'google' as const,
            provider_subject: canonical,
            linked_at: linkedAt,
            verified_email: identity.verified_email,
            workos_connection_id: null,
          }
        : identity
    ),
  };
  expect(await write(replay)).toEqual({ outcome: 'refused', error: 'stale' });
  expect(
    (
      await owner.query(
        `select 1 from uts.sign_in_methods where account_id=$1 and provider='google'`,
        [first.app_user_id]
      )
    ).rowCount
  ).toBe(0);
});

it('refuses an out-of-allowlist provider on the bulk mirror before any continuity read', async () => {
  await owner.query(
    `INSERT INTO uts.web_authority_readiness (environment, fresh_until)
     VALUES ('development', clock_timestamp() + interval '1 hour')
     ON CONFLICT (environment) DO UPDATE SET fresh_until = clock_timestamp() + interval '1 hour'`
  );
  try {
    let continuityReads = 0;
    const bulk = identityStoreSubjects(
      new IdentityStore(await db.connect('uts_import')),
      {
        read: async () => ({}),
        admits: async () => {
          continuityReads += 1;
          return 'admitted' as const;
        },
      },
      [],
      false,
      { sso: authorityFixture.sso }
    );
    const snapshot = account();
    snapshot.verified_identities = [
      {
        provider: 'apple',
        provider_subject: randomUUID(),
        linked_at: linkedAt,
        verified_email: snapshot.primary_email,
        workos_connection_id: null,
      },
    ];
    expect(await bulk.reconcileWebAccount(snapshot, 'development', rpId)).toEqual({
      outcome: 'refused',
      error: 'unsupported_provider',
    });
    expect(continuityReads).toBe(0);
    expect(
      (await owner.query('select 1 from uts.accounts where id=$1', [snapshot.app_user_id])).rowCount
    ).toBe(0);
  } finally {
    await owner.query(`DELETE FROM uts.web_authority_readiness WHERE environment = 'development'`);
  }
});

it('orders block/unblock and does not restore an erased subject', async () => {
  const initial = account();
  const id = initial.app_user_id;
  expect(await write(initial)).toMatchObject({ outcome: 'imported' });
  await insertBrowserSession(owner, id);
  const block = { ...initial, status: 'blocked' as const, source_version: 101 };
  expect(await write(block)).toMatchObject({
    outcome: 'imported',
    feedEntries: expect.arrayContaining([expect.objectContaining({ kind: 'blocked_account' })]),
  });
  expect(await write({ ...initial, source_version: 102 })).toEqual({ outcome: 'unavailable' });
  await owner.query(`update uts.accounts set blocked_at=now()-interval '61 seconds' where id=$1`, [
    id,
  ]);
  expect(await write({ ...initial, source_version: 102 })).toMatchObject({ outcome: 'imported' });
  const deleted = {
    mode: 'web_mirror',
    app_user_id: id,
    status: 'deleted',
    source_version: 103,
  } as const;
  expect(await write(deleted)).toMatchObject({ outcome: 'imported' });
  expect(await write(deleted)).toMatchObject({ outcome: 'already_imported' });
  expect(await write({ ...initial, source_version: 104 })).toEqual({
    outcome: 'refused',
    error: 'deleted',
  });
  expect(
    (await owner.query('select reason from uts.subject_tombstones where subject=$1', [id])).rows
  ).toEqual([{ reason: 'account_deleted' }]);
  expect((await owner.query('select id from uts.accounts where id=$1', [id])).rowCount).toBe(0);
});

it('unblocks and removes the last passkey in one snapshot while other methods remain, without credential recovery', async () => {
  const passkeys: Snapshot['passkeys'] = [
    {
      credential_id: randomBytes(32).toString('base64url'),
      public_key: 'AQID',
      sign_count: 7,
      transports: ['internal'],
      backup_eligible: false,
      backed_up: false,
      aaguid: null,
      name: 'Test passkey',
      user_handle: Buffer.alloc(32, 1).toString('base64url'),
      created_at: linkedAt,
    },
  ];
  const first = { ...account(), passkeys };
  const id = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...first, status: 'blocked', source_version: 101 })).toMatchObject({
    outcome: 'imported',
  });
  await owner.query(`update uts.accounts set blocked_at=now()-interval '61 seconds' where id=$1`, [
    id,
  ]);
  // One snapshot both unblocks (status back to active) and omits the only passkey: the
  // remaining identities keep the account usable, so the unblock applies.
  const added = {
    provider: 'github' as const,
    provider_subject: randomUUID(),
    linked_at: linkedAt,
    verified_email: null,
    workos_connection_id: null,
  };
  const result = await write({
    ...first,
    source_version: 102,
    passkeys: [],
    verified_identities: [...first.verified_identities, added],
  });
  expect(result).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select status, credential_recovery_required from uts.accounts where id=$1`,
        [id]
      )
    ).rows
  ).toEqual([{ status: 'active', credential_recovery_required: false }]);
  expect(
    (await owner.query('SELECT 1 FROM uts.passkey_credentials WHERE account_id = $1', [id]))
      .rowCount
  ).toBe(0);
  expect(
    (
      await owner.query(
        `SELECT id FROM uts.sign_in_methods WHERE account_id = $1 AND provider_subject = $2`,
        [id, added.provider_subject]
      )
    ).rowCount
  ).toBe(1);
  expect(
    (
      await owner.query(
        `SELECT event #> '{data,attributes}' AS attributes FROM uts.audit_events
         WHERE account_id = $1 AND event_type = 'ai.kilo.uts.account.imported'
           AND event #>> '{data,attributes,sourceVersion}' = '102'`,
        [id]
      )
    ).rows
  ).toEqual([
    {
      attributes: {
        status: 'active',
        sourceVersion: 102,
        identities: 3,
        passkeys: 0,
      },
    },
  ]);
});

it('settles a mailbox move through the subject operation before mirroring the new snapshot', async () => {
  const first = account();
  const subject = first.app_user_id;
  const primary_email = `moved-${first.primary_email}`;
  const changed: Snapshot = {
    ...first,
    source_version: 101,
    status: 'blocked',
    primary_email,
    verified_identities: [
      { ...first.verified_identities[0], verified_email: primary_email },
      {
        ...first.verified_identities[1],
        provider_subject: primary_email,
        verified_email: primary_email,
      },
    ],
  };

  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const session = await openBrowserSession(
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
  const key = await insertBotKey(owner, subject, session.id);
  expect(await write(changed)).toEqual({ outcome: 'unavailable' });
  const before = await owner.query('SELECT status, primary_email FROM uts.accounts WHERE id = $1', [
    subject,
  ]);
  expect(before.rows).toEqual([{ status: 'active', primary_email: first.primary_email }]);
  expect(
    await authority.syncPrimaryEmail({
      ...caller,
      subject,
      primaryEmail: primary_email,
      sourceVersion: changed.source_version,
      operationId: randomUUID(),
      actor: 'system:web',
    })
  ).toMatchObject({ outcome: 'applied' });
  expect(
    (await owner.query('SELECT status FROM uts.org_bot_keys WHERE id = $1', [key])).rows
  ).toEqual([{ status: 'flagged' }]);
  expect(await write(changed)).toMatchObject({ outcome: 'imported' });
  const { rows } = await owner.query('select status, primary_email from uts.accounts where id=$1', [
    subject,
  ]);
  expect(rows).toEqual([{ status: 'blocked', primary_email }]);
  expect(await write(changed)).toMatchObject({ outcome: 'already_imported' });
});

it('ends an aged grant through the restricted mirror role and preserves its feed entry', async () => {
  const first = account();
  const subject = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const clientId = `https://client.example.test/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients
       (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
     VALUES ($1, 'Mirror fixture', '{https://client.example.test/callback}', '{}',
             now(), now() + interval '1 hour')`,
    [clientId]
  );
  const { rows } = await owner.query<{ id: string }>(
    `WITH consent AS (
       INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{uts:probe.read}', $3) RETURNING id
     )
     INSERT INTO uts.third_party_grant_families
       (account_id, client_id, consent_id, scopes, auth_time, amr, created_at, expires_at)
     SELECT $1, $2, id, '{uts:probe.read}', now() - interval '1 day', '{oauth}',
            now() - interval '1 day', now() + interval '89 days'
     FROM consent RETURNING id`,
    [subject, clientId, await insertGatePass(owner, subject, 'third_party_approve')]
  );

  expect(
    await write({
      mode: 'web_mirror',
      app_user_id: subject,
      status: 'deleted',
      source_version: 101,
    })
  ).toMatchObject({
    outcome: 'imported',
    feedEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'third_party_family', id: rows[0].id }),
    ]),
  });
  const remaining = await owner.query(
    'SELECT id FROM uts.third_party_consents WHERE account_id = $1',
    [subject]
  );
  expect(remaining.rows).toEqual([]);
});

it('publishes a fresh subject revocation when a previously blocked account is deleted', async () => {
  const first = account();
  const id = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...first, status: 'blocked', source_version: 101 })).toMatchObject({
    outcome: 'imported',
    feedEntries: expect.arrayContaining([expect.objectContaining({ kind: 'subject', id })]),
  });
  expect(
    await write({ mode: 'web_mirror', app_user_id: id, status: 'deleted', source_version: 102 })
  ).toMatchObject({
    outcome: 'imported',
    feedEntries: expect.arrayContaining([expect.objectContaining({ kind: 'subject', id })]),
  });
  expect((await owner.query('select 1 from uts.accounts where id=$1', [id])).rowCount).toBe(0);
});

it('reserves the mailbox while blocked and releases it only after erasure', async () => {
  const first = account();
  const subject = first.app_user_id;
  expect(await write({ ...first, status: 'blocked' })).toMatchObject({ outcome: 'imported' });
  const second = {
    ...account(),
    primary_email: first.primary_email,
    verified_identities: [first.verified_identities[1]],
  };
  await expect(
    sqlStateOf(() =>
      owner.query('insert into uts.accounts (id, primary_email) values ($1,$2)', [
        second.app_user_id,
        first.primary_email,
      ])
    )
  ).resolves.toBe('23505');
  expect(
    await write({
      mode: 'web_mirror',
      app_user_id: subject,
      status: 'deleted',
      source_version: 101,
    })
  ).toMatchObject({ outcome: 'imported' });
  expect(await write(second)).toMatchObject({ outcome: 'imported' });
  expect(await write({ ...first, source_version: 102 })).toEqual({
    outcome: 'refused',
    error: 'deleted',
  });
  expect(
    (await owner.query('select id from uts.accounts where primary_email=$1', [first.primary_email]))
      .rows
  ).toEqual([{ id: second.app_user_id }]);
});

it('publishes the new block and unblock feed entries across repeated cycles', async () => {
  const first = account();
  const id = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  for (const [status, kind, source_version] of [
    ['blocked', 'blocked_account', 101],
    ['active', 'unblocked_account', 102],
    ['blocked', 'blocked_account', 103],
    ['active', 'unblocked_account', 104],
  ] as const) {
    if (status === 'active')
      await owner.query(
        `update uts.accounts set blocked_at = now() - interval '61 seconds' where id = $1`,
        [id]
      );
    expect(await write({ ...first, status, source_version })).toMatchObject({
      outcome: 'imported',
      feedEntries: expect.arrayContaining([expect.objectContaining({ kind, id })]),
    });
  }
  await expect(
    sqlStateOf(() =>
      owner.query(
        `update uts.revocations set revoked_at = revoked_at - interval '1 second'
    where subject_id = $1 and kind = 'unblocked_account'`,
        [id]
      )
    )
  ).resolves.toBe('40001');
  await owner.query('BEGIN');
  try {
    await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
    await expect(
      owner.query(
        `update uts.revocations
      set revoked_at = now() + interval '1 minute', feed_expires_at = now() + interval '30 minutes'
      where subject_id = $1 and kind = 'unblocked_account'`,
        [id]
      )
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'revocations_not_in_future',
    });
  } finally {
    await owner.query('ROLLBACK');
  }
});

it('replays a historical SSO receipt after promotion in either wire format', async () => {
  const org = randomUUID();
  const domain = `${org}.example.test`;
  const externalOrg = `org_${randomUUID()}`;
  const connection = `conn_${randomUUID()}`;
  authorityFixture.connection(org, {
    workosConnectionId: connection,
    workosOrganizationId: externalOrg,
  });
  authorityFixture.policy(org, 'required');
  authorityFixture.domain(org, domain);

  const ids = {
    app_organization_id: org,
    workos_organization_id: externalOrg,
    workos_connection_id: connection,
  };
  const identity = {
    provider: 'workos',
    provider_subject: randomUUID(),
    verified_email: null,
    workos_connection_id: connection,
    linked_at: linkedAt,
  };
  const roleFree = {
    ...account(),
    primary_email: `member@${domain}`,
    sso_authority: ids,
    verified_identities: [identity],
  };
  const legacy = { ...roleFree, sso_authority: { ...ids, role: 'member' } };
  const promoted = { ...roleFree, sso_authority: { ...ids, role: 'admin' } };
  const parsed = (body: object) => WebMirrorImportRequestSchema.parse(body);

  expect(await write(parsed(legacy))).toMatchObject({ outcome: 'imported' });
  const historicalHash = createHash('sha256')
    .update(
      JSON.stringify([
        legacy.status,
        legacy.primary_email,
        null,
        legacy.sso_authority,
        [JSON.stringify(identity)],
        [],
      ])
    )
    .digest();
  expect(await write(parsed(promoted))).toMatchObject({ outcome: 'already_imported' });
  expect(await write(parsed(roleFree))).toMatchObject({ outcome: 'already_imported' });
  expect(
    (
      await owner.query('select snapshot_hash from uts.web_account_mirrors where subject = $1', [
        legacy.app_user_id,
      ])
    ).rows
  ).toEqual([{ snapshot_hash: historicalHash }]);
  expect(await write(parsed(legacy))).toMatchObject({ outcome: 'already_imported' });
  expect(
    await write(
      parsed({
        ...promoted,
        sso_authority: { ...promoted.sso_authority, workos_organization_id: 'org_changed' },
      })
    )
  ).toEqual({ outcome: 'refused', error: 'mirror_conflict' });

  const nextVersion = roleFree.source_version + 1;
  expect(await write(parsed({ ...roleFree, source_version: nextVersion }))).toMatchObject({
    outcome: 'imported',
  });
  expect(await write(parsed({ ...promoted, source_version: nextVersion }))).toMatchObject({
    outcome: 'already_imported',
  });
  expect(await write(parsed(legacy))).toEqual({ outcome: 'refused', error: 'stale' });
});

it('binds a WorkOS subject to the matching verified domain and connection', async () => {
  const org = randomUUID();
  const externalOrg = `org_${randomUUID()}`;
  const connection = `conn_${randomUUID()}`;
  authorityFixture.connection(org, {
    workosConnectionId: connection,
    workosOrganizationId: externalOrg,
  });
  authorityFixture.policy(org, 'required');
  authorityFixture.domain(org, 'company.example.test');
  const subject = randomUUID();
  const ssoAuthority = {
    app_organization_id: org,
    workos_connection_id: connection,
    workos_organization_id: externalOrg,
    role: 'member',
  } as const;
  const snapshot: Snapshot = {
    ...account(),
    primary_email: 'member@company.example.test',
    sso_authority: ssoAuthority,
    verified_identities: [
      {
        provider: 'workos',
        provider_subject: subject,
        linked_at: linkedAt,
        verified_email: null,
        workos_connection_id: connection,
      },
    ],
  };
  expect(
    await write({
      ...snapshot,
      sso_authority: {
        app_organization_id: org,
        workos_connection_id: connection,
        workos_organization_id: 'org_wrong',
        role: 'member',
      },
    })
  ).toEqual({ outcome: 'refused', error: 'sso_authority_mismatch' });
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select workos_connection_id from uts.sign_in_methods
         where account_id = $1 and provider_subject = $2`,
        [snapshot.app_user_id, subject]
      )
    ).rows
  ).toEqual([{ workos_connection_id: connection }]);
  // Web is the authority the ports answer with; the following flow reads this membership live.
  authorityFixture.member(snapshot.app_user_id, org, 'member');
  const methods = identityStoreProviderSignIn(
    new IdentityStore(await db.connect('uts_app_a')),
    authorityFixture.sso,
    { orgs: authorityFixture.orgs }
  );
  const stateHash = randomBytes(32);
  const binderHash = randomBytes(32);
  const environment = 'development';
  await expect(
    methods.startFlow({
      environment,
      provider: 'workos',
      stateHash,
      binderHash,
      intent: { kind: 'sign_in' },
      ssoDomain: 'company.example.test',
      ssoConnectionId: null,
      ssoConfirmed: null,
      returnTo: '/signin/done',
    })
  ).resolves.toMatchObject({ outcome: 'started' });
  await expect(
    methods.completeFlow({
      environment,
      provider: 'workos',
      stateHash,
      binderHash,
      identity: {
        subject,
        email: snapshot.primary_email,
        emailProven: true,
        workosConnectionId: connection,
        workosOrganizationId: externalOrg,
      },
      sessionTokenHash: randomBytes(32),
      expectedAccount: snapshot.app_user_id,
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
    })
  ).resolves.toMatchObject({
    outcome: 'signed_in',
    signedIn: { accountId: snapshot.app_user_id, accountCreated: false },
  });

  // A later snapshot of the same authority applies; the mirror keeps no membership row to
  // reconcile, and the import path never writes one.
  expect(await write({ ...snapshot, source_version: 102 })).toMatchObject({ outcome: 'imported' });
});

it('settles a required-policy credential removal from the WorkOS answers its pre-read resolved', async () => {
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
  const workos = {
    provider: 'workos' as const,
    provider_subject: subject,
    linked_at: linkedAt,
    verified_email: null,
    workos_connection_id: connection,
  };
  const github = randomUUID();
  const snapshot: Snapshot = {
    ...account(),
    primary_email: `member-${randomUUID().slice(0, 8)}@${domain}`,
    sso_authority: {
      app_organization_id: org,
      workos_connection_id: connection,
      workos_organization_id: externalOrg,
      role: 'member',
    },
    verified_identities: [
      workos,
      {
        provider: 'github',
        provider_subject: github,
        linked_at: linkedAt,
        verified_email: null,
        workos_connection_id: null,
      },
    ],
  };
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  // The removal keeps a valid WorkOS method for the required organization's domain: the mirror
  // settles it from the answers it read before the transaction instead of retrying forever.
  expect(
    await write({ ...snapshot, source_version: 101, verified_identities: [workos] })
  ).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select provider from uts.sign_in_methods where account_id=$1 order by provider::text`,
        [snapshot.app_user_id]
      )
    ).rows
  ).toEqual([{ provider: 'workos' }]);
  expect(
    (await owner.query('select status from uts.accounts where id=$1', [snapshot.app_user_id])).rows
  ).toEqual([{ status: 'active' }]);
});

it('reconciles an attached method where ordinary import only acknowledges the existing ID', async () => {
  const { mode: _mode, rp_id: _rp, ...initial } = account();
  const caller = { environment: 'development', workload: 'web', rpId } as const;
  expect(await app.importAccount({ ...caller, request: initial })).toEqual({ outcome: 'imported' });
  const next = {
    ...initial,
    source_version: 101,
    verified_identities: [
      ...initial.verified_identities,
      {
        provider: 'github' as const,
        provider_subject: randomUUID(),
        linked_at: linkedAt,
        verified_email: null,
        workos_connection_id: null,
      },
    ],
  };
  // Ordinary import no longer falsely attests already_imported when a newly attached
  // method in the replay snapshot is not stored on the account yet.
  expect(await app.importAccount({ ...caller, request: next })).toEqual({
    outcome: 'refused',
    error: 'stale',
  });
  const exact = `select provider_subject from uts.sign_in_methods where account_id=$1 and provider='github'`;
  expect((await owner.query(exact, [initial.app_user_id])).rowCount).toBe(0);
  expect(await write({ ...next, mode: 'web_mirror', rp_id: rpId })).toMatchObject({
    outcome: 'imported',
  });
  expect((await owner.query(exact, [initial.app_user_id])).rows).toEqual([
    { provider_subject: next.verified_identities[2].provider_subject },
  ]);
});

it('does not bypass an existing bulk readiness fence in mirror mode', async () => {
  const bulk = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    [],
    false,
    { sso: authorityFixture.sso }
  );
  const snapshot = account();
  expect(await bulk.reconcileWebAccount(snapshot, 'development', rpId)).toEqual({
    outcome: 'not_ready',
  });
  expect(
    (await owner.query('select id from uts.accounts where id=$1', [snapshot.app_user_id])).rowCount
  ).toBe(0);
});

it('denies the ordinary login import proof and mirror write authority', async () => {
  const ordinary = await db.connect('uts_app_a');
  const snapshot = account();
  await expect(
    sqlStateOf(() =>
      ordinary.query(
        `insert into uts.account_import_receipts (account_id, provider, provider_subject, xid)
      values ($1,'google',$1,pg_current_xact_id())`,
        [snapshot.app_user_id]
      )
    )
  ).resolves.toBe('42501');
  await expect(
    sqlStateOf(() => ordinary.query(`update uts.sign_in_methods set verified_email = null`))
  ).resolves.toBe('42501');
  await expect(
    sqlStateOf(() =>
      ordinary.query(
        `insert into uts.web_account_mirrors (subject, source_version, snapshot_hash, deleted)
      values ($1,1,$2,false)`,
        [snapshot.app_user_id, Buffer.alloc(32)]
      )
    )
  ).resolves.toBe('42501');
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select count(*)::int as n from uts.account_import_receipts where account_id=$1`,
        [snapshot.app_user_id]
      )
    ).rows
  ).toEqual([{ n: 2 }]);
  await expect(
    sqlStateOf(() =>
      owner.query(`insert into uts.accounts (id, primary_email) values ($1,$2)`, [
        randomUUID(),
        snapshot.primary_email,
      ])
    )
  ).resolves.toBe('23505');
});

it('revokes a session issued during delivery lag, then refuses the old snapshot', async () => {
  const snapshot = account();
  const subject = snapshot.app_user_id;
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  const sessionId = await insertBrowserSession(owner, subject);
  const ordinary = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
  expect(
    await ordinary.applyOperation({
      environment: 'development',
      workload: 'web',
      operation: 'revoke',
      operationId: randomUUID(),
      subject,
      reason: 'access_block',
      actor: 'system:web',
      sourceVersion: snapshot.source_version + 1,
    })
  ).toMatchObject({ outcome: 'applied' });
  expect(
    (await owner.query(`select status from uts.browser_sessions where id=$1`, [sessionId])).rows
  ).toEqual([{ status: 'revoked' }]);
  expect(await write(snapshot)).toEqual({ outcome: 'refused', error: 'stale' });
});

it('sets the stale snapshot floor when Web ends browser sessions without a block', async () => {
  const first = account();
  const subject = first.app_user_id;
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const sessionId = await insertBrowserSession(owner, subject);
  const ordinary = identityStoreSubjects(new IdentityStore(await db.connect('uts_app_a')));
  const end = {
    environment: 'development',
    workload: 'web',
    operation: 'end-browser-sessions',
    operationId: randomUUID(),
    subject,
    reason: 'staff_signout',
    actor: 'system:web',
    sourceVersion: 101,
  } as const;
  expect(await ordinary.applyOperation(end)).toMatchObject({ outcome: 'applied' });
  expect(
    (await owner.query('select status from uts.browser_sessions where id=$1', [sessionId])).rows
  ).toEqual([{ status: 'revoked' }]);
  expect(await write(first)).toEqual({ outcome: 'refused', error: 'stale' });
  await expect(ordinary.applyOperation({ ...end, sourceVersion: 200 })).rejects.toMatchObject({
    sqlState: '22023',
  });
  expect(await write({ ...first, source_version: 101 })).toMatchObject({ outcome: 'imported' });
  await expect(
    sqlStateOf(() =>
      owner.query(
        `update uts.web_invalidation_floors
    set source_version = 100 where subject = $1`,
        [subject]
      )
    )
  ).resolves.toBe('23514');
  await expect(
    sqlStateOf(() =>
      owner.query(
        `update uts.web_invalidation_floors
    set source_version = 105 where subject = $1`,
        [subject]
      )
    )
  ).resolves.toBe('23514');
});

it('refuses mirror enrollment whenever the confirmed mailbox has a pending reservation in UTS', async () => {
  const first = account();
  await owner.query(
    'insert into uts.pending_mailbox_moves (subject, primary_email, source_version) values ($1,$2,101)',
    [first.app_user_id, first.primary_email]
  );
  expect(await write(first)).toEqual({ outcome: 'refused', error: 'credential_recovery_required' });
  expect(await write({ ...first, app_user_id: randomUUID() })).toEqual({
    outcome: 'refused',
    error: 'email_taken',
  });
});

it("refuses a mailbox another account's email sign-in method answers for", async () => {
  const first = account();
  const holder = await insertAccount(owner);
  await owner.query(
    `insert into uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
     values ($1, 'email', $2::text, $2::uts.email)`,
    [holder, first.primary_email]
  );
  // Without an email identity the snapshot names no known method, only the mailbox.
  const snapshot = {
    ...first,
    verified_identities: first.verified_identities.filter(({ provider }) => provider !== 'email'),
  };
  expect(await write(snapshot)).toEqual({ outcome: 'refused', error: 'email_taken' });
});

it('refuses UTS-native passkey enrollment on an imported account', async () => {
  const first = account();
  expect(await write(first)).toMatchObject({ outcome: 'imported' });
  const sessionId = await insertBrowserSession(owner, first.app_user_id);
  const {
    rows: [session],
  } = await owner.query<{ token_hash: Buffer }>(
    'select token_hash from uts.browser_sessions where id=$1',
    [sessionId]
  );
  const ordinary = new IdentityStore(await db.connect('uts_app_a'));
  expect(
    await ordinary.transaction(tx =>
      registerPasskey(tx, {
        environment: 'development',
        challengeHash: randomBytes(32),
        sessionTokenHash: session.token_hash,
        credentialId: randomBytes(32),
        publicKey: Buffer.from([1, 2, 3]),
        signCount: 0n,
        aaguid: null,
        transports: ['internal'],
        backupEligible: false,
        backedUp: false,
        name: 'New key',
      })
    )
  ).toEqual({ outcome: 'account_managed_by_web' });
});

it.each([
  ['github', null],
  ['openai', 'https://auth.openai.com'],
  ['anthropic', 'https://identity.anthropic.com/users'],
] as const)(
  'removes a native %s overlap after Web unlink even if the link was never copied',
  async (provider, issuer) => {
    const first = account();
    const subject = first.app_user_id;
    const key = randomUUID();
    expect(await write(first)).toMatchObject({ outcome: 'imported' });
    await owner.query(
      `insert into uts.sign_in_methods (account_id, provider, provider_subject)
    values ($1,$2,$3)`,
      [subject, provider, key]
    );
    const appStore = new IdentityStore(await db.connect('uts_app_a'));
    const methods = identityStoreProviderSignIn(appStore, authorityFixture.sso, {
      orgs: authorityFixture.orgs,
    });
    expect(await methods.localSignInOwner(provider, key)).toBe(subject);
    expect(
      await identityStoreSubjects(appStore, undefined, undefined, false, {
        sso: authorityFixture.sso,
      }).syncCredentialRemoval({
        workload: 'web',
        environment: 'development',
        request: {
          operation_id: randomUUID(),
          subject,
          actor: 'system:web',
          source_version: 101,
          credential: {
            kind: 'identity',
            provider,
            provider_subject: issuer ? `${issuer}#${key}` : key,
          },
          assurance: { kind: 'not_attested' },
        },
      })
    ).toMatchObject({
      outcome: 'applied',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'subject', id: subject }),
      ]),
    });
    expect(await methods.localSignInOwner(provider, key)).toBeUndefined();
    const stateHash = randomBytes(32);
    const binderHash = randomBytes(32);
    await expect(
      methods.startFlow({
        environment: 'development',
        provider,
        stateHash,
        binderHash,
        intent: { kind: 'sign_in' },
        ssoDomain: null,
        ssoConnectionId: null,
        ssoConfirmed: null,
        returnTo: '/signin/done',
      })
    ).resolves.toMatchObject({ outcome: 'started' });
    await expect(
      methods.completeFlow({
        environment: 'development',
        provider,
        stateHash,
        binderHash,
        identity: {
          subject: key,
          email: first.primary_email,
          emailProven: true,
          workosConnectionId: null,
          workosOrganizationId: null,
        },
        sessionTokenHash: randomBytes(32),
        network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
      })
    ).resolves.toMatchObject({ outcome: 'account_missing' });
  }
);

it('adopts an exact overlapping method and republishes subject revocation for each Web removal', async () => {
  const first = account();
  const subject = first.app_user_id;
  const github = randomUUID();
  expect(
    await write({
      ...first,
      verified_identities: [
        first.verified_identities[1],
        {
          ...first.verified_identities[0],
          provider: 'github',
          provider_subject: github,
        },
      ],
    })
  ).toMatchObject({ outcome: 'imported' });
  await owner.query(
    `insert into uts.sign_in_methods (account_id, provider, provider_subject)
    values ($1, 'google', $2), ($1, 'discord', $2)`,
    [subject, subject]
  );
  expect(
    await write({
      ...first,
      source_version: 101,
      verified_identities: [
        ...first.verified_identities,
        {
          ...first.verified_identities[0],
          provider: 'github',
          provider_subject: github,
        },
      ],
    })
  ).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `select provider, legacy_credential_ref is not null as mirrored
    from uts.sign_in_methods where account_id=$1 and provider in ('google','discord') order by provider::text`,
        [subject]
      )
    ).rows
  ).toEqual([
    { provider: 'discord', mirrored: false },
    { provider: 'google', mirrored: true },
  ]);
  const ordinary = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  const remove = (provider: 'google' | 'github', providerSubject: string, version: number) =>
    ordinary.syncCredentialRemoval({
      workload: 'web',
      environment: 'development',
      request: {
        operation_id: randomUUID(),
        subject,
        actor: 'system:web',
        source_version: version,
        credential: { kind: 'identity', provider, provider_subject: providerSubject },
        assurance: { kind: 'not_attested' },
      },
    });
  const publication = {
    outcome: 'applied',
    feedEntries: expect.arrayContaining([
      expect.objectContaining({ kind: 'subject', id: subject }),
    ]),
  };
  expect(await remove('github', github, 102)).toMatchObject(publication);
  const session = await insertBrowserSession(owner, subject);
  expect(await remove('google', subject, 103)).toMatchObject(publication);
  expect(
    (await owner.query('select status from uts.browser_sessions where id=$1', [session])).rows
  ).toEqual([{ status: 'revoked' }]);
  expect(
    (
      await owner.query(
        `select provider from uts.sign_in_methods where account_id=$1 order by provider::text`,
        [subject]
      )
    ).rows
  ).toEqual([{ provider: 'discord' }, { provider: 'email' }]);
});

function webPasskey(): Snapshot['passkeys'][number] {
  return {
    credential_id: randomBytes(32).toString('base64url'),
    public_key: 'AQID',
    sign_count: 7,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    aaguid: null,
    name: 'Test passkey',
    user_handle: Buffer.alloc(32, 1).toString('base64url'),
    created_at: linkedAt,
  };
}

async function revokedCredentialState(subject: string, session: string) {
  const { rows } = await owner.query(
    `select a.status, a.credential_recovery_required as recovery,
       (select array_agg(m.provider::text order by m.provider::text)
         from uts.sign_in_methods m where m.account_id = a.id) as methods,
       (select count(*)::int from uts.passkey_credentials k where k.account_id = a.id) as passkeys,
       s.status as session,
       a.revoked_before = r.revoked_before as fenced,
       a.revoked_before >= s.auth_time as cut
     from uts.accounts a
     join uts.revocations r on r.kind = 'subject' and r.subject_id = a.id
     join uts.browser_sessions s on s.id = $2
     where a.id = $1`,
    [subject, session]
  );
  return rows;
}

it.each([
  { label: 'google and github', providers: ['google', 'github'], passkeys: 0 },
  { label: 'google and a passkey', providers: ['google'], passkeys: 1 },
  { label: 'google, email and a passkey', providers: ['google', 'email'], passkeys: 1 },
] as const)(
  'removes every credential but email from $label under one subject revocation cutoff',
  async ({ providers, passkeys }) => {
    const first = account();
    const subject = first.app_user_id;
    const [google, email] = first.verified_identities;
    const identities = {
      google,
      email,
      github: {
        ...google,
        provider: 'github' as const,
        provider_subject: randomUUID(),
        verified_email: null,
      },
    };
    expect(
      await write({
        ...first,
        verified_identities: providers.map(provider => identities[provider]),
        passkeys: Array.from({ length: passkeys }, webPasskey),
      })
    ).toMatchObject({ outcome: 'imported' });
    const session = await insertBrowserSession(owner, subject);
    expect(
      await write({ ...first, source_version: 101, verified_identities: [email], passkeys: [] })
    ).toMatchObject({ outcome: 'imported' });
    expect(await revokedCredentialState(subject, session)).toEqual([
      {
        status: 'active',
        recovery: false,
        methods: ['email'],
        passkeys: 0,
        session: 'revoked',
        fenced: true,
        cut: true,
      },
    ]);
  }
);

it.each([
  { label: 'a block', status: 'blocked', narrowed: false },
  { label: 'a narrowed verified email', status: 'active', narrowed: true },
] as const)(
  'removes a credential beside $label in one snapshot under one subject revocation cutoff',
  async ({ status, narrowed }) => {
    const first = account();
    const subject = first.app_user_id;
    const [google, email] = first.verified_identities;
    const github = { ...google, provider: 'github' as const, provider_subject: randomUUID() };
    expect(await write({ ...first, verified_identities: [google, github, email] })).toMatchObject({
      outcome: 'imported',
    });
    const session = await insertBrowserSession(owner, subject);
    expect(
      await write({
        ...first,
        status,
        source_version: 101,
        verified_identities: [
          { ...github, verified_email: narrowed ? null : email.verified_email },
          email,
        ],
      })
    ).toMatchObject({ outcome: 'imported' });
    expect(await revokedCredentialState(subject, session)).toEqual([
      {
        status,
        recovery: false,
        methods: ['email', 'github'],
        passkeys: 0,
        session: 'revoked',
        fenced: true,
        cut: true,
      },
    ]);
  }
);

it('keeps a native passkey through an exact lazy replay', async () => {
  const snapshot = account();
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  const key = randomBytes(32);
  await owner.query(
    `insert into uts.passkey_credentials
    (account_id,credential_id,public_key,backup_eligible,backed_up,rp_id,name,user_handle,gate_pass_id)
    values ($1,$2,$3,false,false,$4,'Native key',$5,$6)`,
    [
      snapshot.app_user_id,
      key,
      Buffer.from([1, 2, 3]),
      rpId,
      Buffer.alloc(32, 1),
      await insertGatePass(owner, snapshot.app_user_id, 'passkey_add'),
    ]
  );
  expect(await write(snapshot)).toMatchObject({ outcome: 'already_imported' });
  expect(
    (
      await owner.query(
        `select name, imported_at from uts.passkey_credentials where credential_id=$1`,
        [key]
      )
    ).rows
  ).toEqual([{ name: 'Native key', imported_at: null }]);
  const methods = identityStoreProviderSignIn(
    new IdentityStore(await db.connect('uts_app_a')),
    authorityFixture.sso,
    { orgs: authorityFixture.orgs }
  );
  const stateHash = randomBytes(32);
  const binderHash = randomBytes(32);
  const environment = 'development';
  await expect(
    methods.startFlow({
      environment,
      provider: 'google',
      stateHash,
      binderHash,
      intent: { kind: 'sign_in' },
      ssoDomain: null,
      ssoConnectionId: null,
      ssoConfirmed: null,
      returnTo: '/signin/done',
    })
  ).resolves.toMatchObject({ outcome: 'started' });
  await expect(
    methods.completeFlow({
      environment,
      provider: 'google',
      stateHash,
      binderHash,
      identity: {
        subject: snapshot.verified_identities[0].provider_subject,
        email: snapshot.primary_email,
        emailProven: true,
        workosConnectionId: null,
        workosOrganizationId: null,
      },
      sessionTokenHash: randomBytes(32),
      expectedAccount: snapshot.app_user_id,
      network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
    })
  ).resolves.toMatchObject({
    outcome: 'signed_in',
    signedIn: { accountId: snapshot.app_user_id, accountCreated: false },
  });
});

it('republishes the same recovery feed when its first publication fails', async () => {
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
  const base = account();
  const email = `member-${randomUUID().slice(0, 8)}@${domain}`;
  const workos = (verifiedEmail: string | null) => ({
    provider: 'workos' as const,
    provider_subject: randomUUID(),
    linked_at: linkedAt,
    verified_email: verifiedEmail,
    workos_connection_id: connection,
  });
  const kept = base.verified_identities.map(identity =>
    identity.provider === 'email'
      ? { ...identity, provider_subject: email, verified_email: email }
      : { ...identity, verified_email: email }
  );
  const snapshot: Snapshot = {
    ...base,
    primary_email: email,
    sso_authority: {
      app_organization_id: org,
      workos_connection_id: connection,
      workos_organization_id: externalOrg,
      role: 'member',
    },
    verified_identities: [...kept, workos(null)],
  };
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  // The domain requires SSO: replacing the only qualifying WorkOS method with one whose address
  // names an unverified domain loses that strength although Google and email remain.
  const next = {
    ...snapshot,
    verified_identities: [...kept, workos('member@unverified.example')],
    source_version: snapshot.source_version + 1,
  };
  const published: unknown[] = [];
  const call = () =>
    runWebMirrorImport(
      {
        environment: 'development',
        rpId,
        subjects: work => work(app),
        publish: async entries => {
          published.push(entries);
          return published.length === 1 ? 'unpublished' : 'published';
        },
      },
      next
    );
  expect(await call()).toMatchObject({ outcome: 'unavailable' });
  expect(await call()).toEqual({ outcome: 'refused', error: 'credential_recovery_required' });
  expect(published).toHaveLength(2);
  expect(published[0]).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'subject' })])
  );
  expect(published[1]).toEqual(published[0]);
});

it('keeps the latest revoking tombstone as the cutoff, even when it carries the lower version', async () => {
  const subject = randomUUID();
  expect(
    await authority.applyOperation({
      ...caller,
      operationId: randomUUID(),
      subject,
      operation: 'revoke',
      reason: 'account_recovery',
      actor: 'system:web',
      sourceVersion: 95,
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const {
    rows: [{ issued }],
  } = await owner.query<{ issued: string }>('SELECT clock_timestamp()::text AS issued');
  const snapshot = { ...account(), app_user_id: subject, source_version: 96 };
  expect(
    await authority.syncCredentialReset({
      ...caller,
      request: {
        operation_id: randomUUID(),
        subject,
        actor: 'system:account-recovery',
        source_version: 90,
        primary_email: snapshot.primary_email,
      },
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const {
    rows: [reset],
  } = await owner.query<{ created_at: string }>(
    `SELECT created_at::text AS created_at FROM uts.subject_tombstones
     WHERE subject = $1 AND operation = 'credential_reset_sync'`,
    [subject]
  );

  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        `SELECT revoked_before > $2::timestamptz AS issued_credential_revoked,
           revoked_before = $3::timestamptz AS latest_cutoff
         FROM uts.accounts WHERE id = $1`,
        [subject, issued, reset.created_at]
      )
    ).rows
  ).toEqual([{ issued_credential_revoked: true, latest_cutoff: true }]);
});

it('admits a first enrollment that drops the passkey a removal fence recorded but keeps other methods', async () => {
  const subject = randomUUID();
  expect(
    await authority.syncCredentialRemoval({
      workload: 'web',
      environment: 'development',
      request: {
        operation_id: randomUUID(),
        subject,
        actor: 'system:web',
        source_version: 90,
        credential: { kind: 'passkey', credential_id: randomBytes(32).toString('base64url') },
        assurance: { kind: 'not_attested' },
      },
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const first = account();
  const emailOnly: Snapshot = { ...first, app_user_id: subject, source_version: 100 };
  expect(await write(emailOnly)).toMatchObject({ outcome: 'imported' });
  expect(
    (
      await owner.query(
        'select status::text, credential_recovery_required from uts.accounts where id = $1',
        [subject]
      )
    ).rows
  ).toEqual([{ status: 'active', credential_recovery_required: false }]);
});

it('demands a qualified SSO replacement for an SSO removal fence only where the domain requires SSO', async () => {
  const fence = async (subject: string) =>
    expect(
      await authority.syncCredentialRemoval({
        workload: 'web',
        environment: 'development',
        request: {
          operation_id: randomUUID(),
          subject,
          actor: 'system:web',
          source_version: 90,
          credential: { kind: 'identity', provider: 'workos', provider_subject: randomUUID() },
          assurance: { kind: 'not_attested' },
        },
      })
    ).toMatchObject({ outcome: 'no_subject' });
  const optional = randomUUID();
  await fence(optional);
  expect(await write({ ...account(), app_user_id: optional, source_version: 100 })).toMatchObject({
    outcome: 'imported',
  });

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
  const required = randomUUID();
  await fence(required);
  const email = `member-${randomUUID().slice(0, 8)}@${domain}`;
  const snapshot = (verifiedEmail: string | null): Snapshot => ({
    ...account(),
    app_user_id: required,
    primary_email: email,
    source_version: 100,
    sso_authority: {
      app_organization_id: org,
      workos_connection_id: connection,
      workos_organization_id: externalOrg,
      role: 'member',
    },
    verified_identities: [
      {
        provider: 'workos',
        provider_subject: `workos_${required}`,
        linked_at: linkedAt,
        verified_email: verifiedEmail,
        workos_connection_id: connection,
      },
    ],
  });
  expect(await write(snapshot('member@unverified.example'))).toEqual({
    outcome: 'refused',
    error: 'credential_recovery_required',
  });
  expect(await write(snapshot(email))).toMatchObject({ outcome: 'imported' });
});

it('reuses validated authority.connection for an absent-account SSO fence without a second lookup', async () => {
  const subject = randomUUID();
  expect(
    await authority.syncCredentialRemoval({
      workload: 'web',
      environment: 'development',
      request: {
        operation_id: randomUUID(),
        subject,
        actor: 'system:web',
        source_version: 90,
        credential: { kind: 'identity', provider: 'workos', provider_subject: randomUUID() },
        assurance: { kind: 'not_attested' },
      },
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const domain = `${subject.slice(0, 8)}.example.test`;
  const email = `user@${domain}`;
  const orgId = randomUUID();
  const workosOrgId = `org_${subject.slice(0, 8)}`;
  const connId = `conn_${subject.slice(0, 8)}`;
  authorityFixture
    .organization(orgId)
    .policy(orgId, 'required')
    .domain(orgId, domain, 'verified')
    .connection(orgId, { workosConnectionId: connId, workosOrganizationId: workosOrgId });
  let connectionCalls = 0;
  const countingStore = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: async input => {
        if (input.kind === 'connection') connectionCalls += 1;
        return await authorityFixture.sso(input);
      },
    }
  );
  const snapshot: Snapshot = {
    ...account(),
    app_user_id: subject,
    primary_email: email,
    source_version: 100,
    sso_authority: {
      app_organization_id: orgId,
      workos_organization_id: workosOrgId,
      workos_connection_id: connId,
      role: 'member',
    },
    verified_identities: [
      {
        provider: 'workos',
        provider_subject: `workos_${subject}`,
        linked_at: linkedAt,
        verified_email: email,
        workos_connection_id: connId,
      },
    ],
  };
  expect(await countingStore.reconcileWebAccount(snapshot, 'development', rpId)).toMatchObject({
    outcome: 'imported',
  });
  expect(connectionCalls).toBe(1);
});

it('migrates an existing non-SSO account to required WorkOS SSO in one snapshot with a single connection lookup', async () => {
  const initial = account();
  const subject = initial.app_user_id;
  const domain = `${subject.slice(0, 8)}.example.test`;
  const email = `user@${domain}`;
  const orgId = randomUUID();
  const workosOrgId = `org_${subject.slice(0, 8)}`;
  const connId = `conn_${subject.slice(0, 8)}`;
  expect(
    await write({
      ...initial,
      primary_email: email,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: subject,
          linked_at: linkedAt,
          verified_email: email,
          workos_connection_id: null,
        },
      ],
    })
  ).toMatchObject({ outcome: 'imported' });
  authorityFixture
    .organization(orgId)
    .policy(orgId, 'required')
    .domain(orgId, domain, 'verified')
    .connection(orgId, { workosConnectionId: connId, workosOrganizationId: workosOrgId });
  let connectionCalls = 0;
  const countingStore = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: async input => {
        if (input.kind === 'connection') connectionCalls += 1;
        return await authorityFixture.sso(input);
      },
    }
  );
  expect(
    await countingStore.reconcileWebAccount(
      {
        ...initial,
        primary_email: email,
        source_version: 101,
        sso_authority: {
          app_organization_id: orgId,
          workos_organization_id: workosOrgId,
          workos_connection_id: connId,
          role: 'member',
        },
        verified_identities: [
          {
            provider: 'workos',
            provider_subject: `workos_${subject}`,
            linked_at: linkedAt,
            verified_email: email,
            workos_connection_id: connId,
          },
        ],
      },
      'development',
      rpId
    )
  ).toMatchObject({ outcome: 'imported' });
  expect(connectionCalls).toBe(1);
});

async function insertMirrorAccount(
  id: string,
  imported: boolean,
  version: number | null
): Promise<void> {
  await owner.query(
    `insert into uts.accounts
       (id, primary_email, imported_at, credential_import_version, status_version, email_version)
     values ($1, $2, $3, $4, $5, $5)`,
    [id, `${randomUUID()}@example.com`, imported ? new Date() : null, version, version ?? 0]
  );
}

async function attemptMirrorVersion(subject: string, version: number): Promise<string> {
  const importer = await db.connect('uts_import');
  try {
    await importer.query('BEGIN');
    await importer.query(
      `insert into uts.web_account_mirrors (subject, source_version, snapshot_hash, deleted)
       values ($1, $2, $3, false)`,
      [subject, version, Buffer.alloc(32)]
    );
    let changed = false;
    try {
      const result = await importer.query(
        'update uts.accounts set credential_import_version = $1 where id = $2',
        [version, subject]
      );
      changed = result.rowCount === 1;
    } catch (error) {
      await importer.query('ROLLBACK');
      if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
        return error.code;
      }
      throw error;
    }
    await importer.query('COMMIT');
    return changed ? 'updated' : 'unchanged';
  } finally {
    await importer.query('ROLLBACK').catch(() => {});
    await importer.end();
  }
}

it('keeps credential import versions unchanged for accounts that are not imported from Web', async () => {
  const cases = [
    { id: `uts_${randomUUID()}`, imported: false, version: null },
    { id: `bot-internal-${randomUUID()}`, imported: false, version: null },
    { id: randomUUID(), imported: false, version: 50 },
    { id: `uts_${randomUUID()}`, imported: true, version: 50 },
    { id: `bot-ci-${randomUUID()}`, imported: true, version: 50 },
    { id: `bot-internal-${randomUUID()}`, imported: true, version: null },
  ];
  for (const testCase of cases) {
    await insertMirrorAccount(testCase.id, testCase.imported, testCase.version);
    const nextVersion = (testCase.version ?? 0) + 100;
    expect(await attemptMirrorVersion(testCase.id, nextVersion)).toBe('unchanged');
    expect(
      (
        await owner.query('select credential_import_version from uts.accounts where id = $1', [
          testCase.id,
        ])
      ).rows
    ).toEqual([
      {
        credential_import_version: testCase.version === null ? null : BigInt(testCase.version),
      },
    ]);
  }
});

it('advances credential import versions for imported Web accounts with a mirror receipt', async () => {
  const id = randomUUID();
  await insertMirrorAccount(id, true, 10);
  expect(await attemptMirrorVersion(id, 11)).toBe('updated');
  expect(
    (await owner.query('select credential_import_version from uts.accounts where id = $1', [id]))
      .rows
  ).toEqual([{ credential_import_version: 11n }]);
});

it('advances credential import versions for legacy imported accounts with a mirror receipt', async () => {
  const id = randomUUID();
  await insertMirrorAccount(id, true, null);
  expect(await attemptMirrorVersion(id, 10)).toBe('updated');
  expect(
    (await owner.query('select credential_import_version from uts.accounts where id = $1', [id]))
      .rows
  ).toEqual([{ credential_import_version: 10n }]);
});

it('reconciles a snapshot for a legacy imported account', async () => {
  const snapshot = account();
  const id = snapshot.app_user_id;
  await owner.query(
    `insert into uts.accounts
       (id, primary_email, imported_at, credential_import_version, status_version, email_version)
     values ($1, $2, now(), null, 0, 0)`,
    [id, snapshot.primary_email]
  );
  expect(await write(snapshot)).toMatchObject({ outcome: 'imported' });
  expect(
    (await owner.query('select credential_import_version from uts.accounts where id = $1', [id]))
      .rows
  ).toEqual([{ credential_import_version: 100n }]);
});

it('refuses snapshots naming an existing unmanaged account without tombstoning it', async () => {
  const snapshot = account();
  const id = snapshot.app_user_id;
  await owner.query('insert into uts.accounts (id, primary_email) values ($1, $2)', [
    id,
    snapshot.primary_email,
  ]);
  expect(await write(snapshot)).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  expect(
    await write({
      mode: 'web_mirror',
      app_user_id: id,
      status: 'deleted',
      source_version: snapshot.source_version + 1,
    })
  ).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  expect((await owner.query('select id from uts.accounts where id = $1', [id])).rows).toEqual([
    { id },
  ]);
  expect(
    (await owner.query('select 1 from uts.subject_tombstones where subject = $1', [id])).rowCount
  ).toBe(0);
});

it('refuses snapshots naming a reserved account and rejects its deletion', async () => {
  const base = account();
  const id = `uts_${base.app_user_id}`;
  const snapshot = { ...base, app_user_id: id };
  await owner.query(
    'insert into uts.accounts (id, primary_email, imported_at) values ($1, $2, now())',
    [id, snapshot.primary_email]
  );
  expect(await write(snapshot)).toEqual({ outcome: 'refused', error: 'mirror_conflict' });
  await expect(
    write({
      mode: 'web_mirror',
      app_user_id: id,
      status: 'deleted',
      source_version: snapshot.source_version + 1,
    })
  ).rejects.toMatchObject({ sqlState: '22023' });
  expect((await owner.query('select id from uts.accounts where id = $1', [id])).rows).toEqual([
    { id },
  ]);
});
