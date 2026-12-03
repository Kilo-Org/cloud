import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  ACCOUNT_IMPORT_MAX_PASSKEYS,
  type AccountImportRequest,
  type ImportReplayMode,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, renewWebReadiness } from './harness';

const environment = 'development';
const workload = 'web';
let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

function snapshot(overrides: Partial<AccountImportRequest> = {}): AccountImportRequest {
  return {
    app_user_id: randomUUID(),
    primary_email: `${randomUUID()}@example.test`,
    status: 'active',
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T00:00:00Z',
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 5,
    ...overrides,
  };
}

function ingest(
  request: AccountImportRequest,
  replayMode?: ImportReplayMode,
  bulk?: readonly string[]
) {
  return identityStoreSubjects(new IdentityStore(app), undefined, bulk).importAccount({
    environment,
    workload,
    request,
    rpId: 'localhost',
    enforceSsoPolicy: true,
    replayMode,
  });
}

const stale = { outcome: 'refused', error: 'stale' };
const unproved = { outcome: 'refused', error: 'unverified_primary_email' };
const company = { outcome: 'refused', error: 'sso_authority_mismatch' };
const mailbox = UTS_EXACT_MAILBOX_REPLAY;

async function proofCount(subject: string) {
  return (
    await owner.query('SELECT 1 FROM uts.guided_mailbox_import_proofs WHERE account_id = $1', [
      subject,
    ])
  ).rowCount;
}

function key(): AccountImportRequest['passkeys'][number] {
  return {
    credential_id: randomBytes(32).toString('base64url'),
    public_key: randomBytes(64).toString('base64url'),
    user_handle: randomBytes(32).toString('base64url'),
    sign_count: 0,
    aaguid: null,
    transports: ['internal'],
    backup_eligible: false,
    backed_up: false,
    name: 'Synthetic key',
    created_at: '2025-01-02T00:00:00Z',
  };
}

it('confirms replay only while the same active account still holds the portable proofs', async () => {
  const passkey = key();
  const base = snapshot({ passkeys: [passkey] });
  const identities = base.verified_identities.map(identity => ({
    ...identity,
    verified_email: base.primary_email,
  }));
  const request = { ...base, verified_identities: identities };
  const replay = UTS_EXACT_PORTABLE_REPLAY;
  await expect(ingest(request, replay)).resolves.toMatchObject({ outcome: 'imported' });
  await expect(ingest(request, replay)).resolves.toMatchObject({ outcome: 'replayed_exact' });
  await expect(
    ingest({ ...request, passkeys: [{ ...passkey, public_key: key().public_key }] }, replay)
  ).resolves.toEqual(stale);
  await expect(
    ingest(
      {
        ...request,
        verified_identities: identities.map(identity => ({
          ...identity,
          provider_subject: randomUUID(),
        })),
      },
      replay
    )
  ).resolves.toEqual(stale);
  await owner.query(
    "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
    [base.app_user_id]
  );
  await expect(ingest(request, replay)).resolves.toEqual(stale);
});

/** The advisory locks one session holds or waits for under the hash of `keyText`. */
async function advisoryLocks(pid: number, keyText: string) {
  return (
    await owner.query<{ mode: string; granted: boolean }>(
      `SELECT mode, granted FROM pg_locks
       WHERE locktype = 'advisory' AND pid = $1
         AND classid::bigint = ((hashtextextended($2, 0) >> 32) & 4294967295)
         AND objid::bigint = (hashtextextended($2, 0) & 4294967295)`,
      [pid, keyText]
    )
  ).rows;
}

/** Waits until `condition` holds, so a blocked statement is observed rather than guessed at. */
async function waitFor(condition: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error(`never observed: ${description}`);
}

async function backendPid(client: pg.Client): Promise<number> {
  return (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
}

describe('guided primary proof', () => {
  it('first confirms an exact version-bound primary and never installs a mailbox sign-in method', async () => {
    const request = snapshot();
    expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'not_ready' });
    await renewWebReadiness(owner, environment);
    try {
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'imported_mailbox' });
      expect(await proofCount(request.app_user_id)).toBe(1);
      expect(await ingest(request, undefined, [])).toEqual(unproved);
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'replayed_mailbox' });
    } finally {
      await owner.query('DELETE FROM uts.web_authority_readiness WHERE environment = $1', [
        environment,
      ]);
    }
    expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'not_ready' });
    expect(
      (
        await owner.query('SELECT provider FROM uts.sign_in_methods WHERE account_id = $1', [
          request.app_user_id,
        ])
      ).rows
    ).toEqual([{ provider: 'google' }]);
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      request.app_user_id,
      `other-${request.primary_email}`,
    ]);
    await owner.query('UPDATE uts.accounts SET primary_email = $2 WHERE id = $1', [
      request.app_user_id,
      request.primary_email,
    ]);
    expect(await proofCount(request.app_user_id)).toBe(0);
    expect(await ingest(request, mailbox)).toEqual(unproved);
  });

  it('does not mint authority for an existing ordinary import, even when exact account and address match', async () => {
    const request = snapshot();
    expect(await ingest(request)).toEqual({ outcome: 'imported' });
    const [identity] = request.verified_identities;
    expect(
      await ingest(
        {
          ...request,
          verified_identities: [{ ...identity, verified_email: request.primary_email }],
        },
        mailbox
      )
    ).toEqual(unproved);
    expect(await ingest(request, mailbox)).toEqual(unproved);
    expect(await proofCount(request.app_user_id)).toBe(0);
  });

  it('attests only an agreeing active imported winner with stored exact proof', async () => {
    const request = snapshot();
    const [identity] = request.verified_identities;
    expect(
      await ingest({
        ...request,
        verified_identities: [{ ...identity, verified_email: request.primary_email }],
      })
    ).toEqual({ outcome: 'imported' });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'replayed_mailbox' });
    expect(await ingest(request)).toEqual({ outcome: 'already_imported' });
    expect(
      await ingest({ ...request, primary_email: `different-${request.primary_email}` }, mailbox)
    ).toEqual(stale);
    expect(
      await ingest(
        { ...request, verified_identities: [{ ...identity, provider_subject: randomUUID() }] },
        mailbox
      )
    ).toEqual(stale);
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
      [request.app_user_id]
    );
    expect(await ingest(request, mailbox)).toEqual(stale);
    expect(await proofCount(request.app_user_id)).toBe(0);
  });

  it('invalidates the marker on an unconfirmed move even if pending state later clears', async () => {
    const request = snapshot();
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'imported_mailbox' });
    await owner.query(
      'INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version) VALUES ($1, $2, $3)',
      [request.app_user_id, request.primary_email, request.source_version]
    );
    expect(await ingest(request, mailbox)).toEqual(stale);
    await owner.query('DELETE FROM uts.pending_mailbox_moves WHERE subject = $1', [
      request.app_user_id,
    ]);
    expect(await proofCount(request.app_user_id)).toBe(0);
    expect(await ingest(request, mailbox)).toEqual(unproved);
  });

  it('preserves a passkey-only account and rejects an unproved winner or changed credential payload', async () => {
    const credential = key();
    const request = snapshot({ verified_identities: [], passkeys: [credential] });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'imported_mailbox' });
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'replayed_mailbox' });
    expect(
      await ingest(
        {
          ...request,
          passkeys: [{ ...credential, public_key: randomBytes(64).toString('base64url') }],
        },
        mailbox
      )
    ).toEqual(stale);
    const concurrent = snapshot({ verified_identities: [], passkeys: [key()] });
    expect(await ingest(concurrent)).toEqual({ outcome: 'imported' });
    expect(await ingest(concurrent, mailbox)).toEqual(unproved);
  });

  it('preserves provider alias provenance and never substitutes mailbox mode for WorkOS', async () => {
    const domain = `${randomUUID()}.example.test`;
    const appOrg = randomUUID();
    const workosOrg = randomUUID();
    const connection = randomUUID();
    const email = `primary@${domain}`;
    await identityStoreSubjects(new IdentityStore(app)).syncSsoOrganization({
      environment,
      workload,
      operationId: randomUUID(),
      actor: 'system:scim',
      sourceVersion: 1,
      orgId: appOrg,
      workosOrganizationId: workosOrg,
      workosConnectionIds: [connection],
      verifiedDomains: [domain],
      enforcement: 'required',
    });
    expect(await ingest(snapshot({ primary_email: email }), mailbox)).toEqual(company);
    const authority = {
      app_organization_id: appOrg,
      workos_organization_id: workosOrg,
      workos_connection_id: connection,
      role: 'member' as const,
    };
    const request = snapshot({
      primary_email: email,
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: connection,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      sso_authority: authority,
    });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'imported' });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'replayed_exact' });
    expect(
      await ingest(
        { ...request, sso_authority: { ...authority, workos_connection_id: randomUUID() } },
        UTS_EXACT_IMPORT_REPLAY
      )
    ).toEqual(company);
    const [workos] = request.verified_identities;
    expect(
      await ingest(
        { ...request, verified_identities: [{ ...workos, legacy_provider_subject: randomUUID() }] },
        UTS_EXACT_IMPORT_REPLAY
      )
    ).toEqual(stale);

    const portableEmail = `portable@${domain}`;
    const portable = snapshot({
      primary_email: portableEmail,
      sso_authority: authority,
      verified_identities: [
        {
          provider: 'workos',
          provider_subject: randomUUID(),
          verified_email: portableEmail,
          workos_connection_id: connection,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
    });
    const replay = UTS_EXACT_PORTABLE_REPLAY;
    expect(await ingest(portable, replay)).toEqual({ outcome: 'imported' });
    expect(await ingest(portable, replay)).toEqual({ outcome: 'replayed_exact' });
    expect(
      await ingest({ ...portable, sso_authority: { ...authority, role: 'owner' } }, replay)
    ).toEqual(company);
  });

  it('refuses a mailbox snapshot carrying an email identity before importing anything', async () => {
    const emailIdentity = (request: AccountImportRequest) => ({
      provider: 'email' as const,
      provider_subject: request.primary_email,
      verified_email: request.primary_email,
      workos_connection_id: null,
      linked_at: '2025-01-02T00:00:00Z',
    });
    const googleAndEmail = snapshot();
    googleAndEmail.verified_identities.push(emailIdentity(googleAndEmail));
    expect(await ingest(googleAndEmail, mailbox)).toEqual(unproved);
    const passkeyAndEmail = snapshot({ passkeys: [key()] });
    passkeyAndEmail.verified_identities = [emailIdentity(passkeyAndEmail)];
    expect(await ingest(passkeyAndEmail, mailbox)).toEqual(unproved);
    for (const request of [googleAndEmail, passkeyAndEmail]) {
      expect(
        (await owner.query('SELECT 1 FROM uts.accounts WHERE id = $1', [request.app_user_id]))
          .rowCount
      ).toBe(0);
      expect(
        (
          await owner.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [
            request.app_user_id,
          ])
        ).rowCount
      ).toBe(0);
      expect(await proofCount(request.app_user_id)).toBe(0);
    }
    // Without the replay header the same snapshot still imports as before.
    expect(await ingest(googleAndEmail)).toEqual({ outcome: 'imported' });
  });

  it('refuses a mailbox replay older than the current email version and writes no marker', async () => {
    const request = snapshot();
    const [identity] = request.verified_identities;
    expect(
      await ingest({
        ...request,
        verified_identities: [{ ...identity, verified_email: request.primary_email }],
      })
    ).toEqual({ outcome: 'imported' });
    expect(
      (
        await owner.query<{ email_version: string }>(
          'SELECT email_version::text AS email_version FROM uts.accounts WHERE id = $1',
          [request.app_user_id]
        )
      ).rows
    ).toEqual([{ email_version: '5' }]);
    expect(await ingest({ ...request, source_version: 4 }, mailbox)).toEqual(stale);
    expect(await proofCount(request.app_user_id)).toBe(0);
    expect(await ingest(request, mailbox)).toEqual({ outcome: 'replayed_mailbox' });
  });

  it('replays an exact snapshot within the current domain and refuses one across domains', async () => {
    const domain = `${randomUUID()}.example.test`;
    const request = snapshot({
      primary_email: `first@${domain}`,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
    });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'imported' });
    expect(
      await ingest({ ...request, primary_email: `second@${domain}` }, UTS_EXACT_IMPORT_REPLAY)
    ).toEqual({ outcome: 'replayed_exact' });
    expect(
      await ingest({ ...request, primary_email: `second@other.${domain}` }, UTS_EXACT_IMPORT_REPLAY)
    ).toEqual(stale);
  });

  it('imports the measured maximum of passkeys through both attested importers and refuses one more', async () => {
    const domain = `${randomUUID()}.example.test`;
    const attestedId = randomUUID();
    const attested = snapshot({
      app_user_id: attestedId,
      primary_email: `cap-attested@${domain}`,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      passkeys: Array.from({ length: ACCOUNT_IMPORT_MAX_PASSKEYS }, () => key()),
    });
    await expect(ingest(attested, UTS_EXACT_IMPORT_REPLAY)).resolves.toEqual({
      outcome: 'imported',
    });
    const count = async (id: string) =>
      (
        await owner.query<{ passkeys: number }>(
          'SELECT count(*)::int AS passkeys FROM uts.passkey_credentials WHERE account_id = $1',
          [id]
        )
      ).rows[0]?.passkeys;

    expect(await count(attestedId)).toBe(ACCOUNT_IMPORT_MAX_PASSKEYS);

    const attestedEmail = `cap-attested-over@${domain}`;
    const attestedOver = snapshot({
      primary_email: attestedEmail,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      passkeys: Array.from({ length: ACCOUNT_IMPORT_MAX_PASSKEYS + 1 }, () => key()),
    });
    await expect(ingest(attestedOver, UTS_EXACT_IMPORT_REPLAY)).rejects.toMatchObject({
      sqlState: '22004',
    });
    expect(
      (await owner.query('SELECT 1 FROM uts.accounts WHERE id = $1', [attestedOver.app_user_id]))
        .rowCount
    ).toBe(0);
    expect(await count(attestedOver.app_user_id)).toBe(0);

    const portableId = randomUUID();
    const portable = snapshot({
      app_user_id: portableId,
      primary_email: `cap-portable@${domain}`,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          verified_email: `cap-portable@${domain}`,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      passkeys: Array.from({ length: ACCOUNT_IMPORT_MAX_PASSKEYS }, () => key()),
    });
    await expect(ingest(portable, UTS_EXACT_PORTABLE_REPLAY)).resolves.toEqual({
      outcome: 'imported',
    });
    expect(await count(portableId)).toBe(ACCOUNT_IMPORT_MAX_PASSKEYS);

    const portableOver = snapshot({
      primary_email: `cap-portable-over@${domain}`,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          verified_email: `cap-portable-over@${domain}`,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
      passkeys: Array.from({ length: ACCOUNT_IMPORT_MAX_PASSKEYS + 1 }, () => key()),
    });
    await expect(ingest(portableOver, UTS_EXACT_PORTABLE_REPLAY)).rejects.toMatchObject({
      sqlState: '22004',
    });
    expect(
      (await owner.query('SELECT 1 FROM uts.accounts WHERE id = $1', [portableOver.app_user_id]))
        .rowCount
    ).toBe(0);
    expect(await count(portableOver.app_user_id)).toBe(0);
  });

  it('never takes a second domain lock for a cross-domain exact replay racing an SSO policy sync', async () => {
    const suffix = randomUUID();
    const currentDomain = `a-${suffix}.example.test`;
    const requestedDomain = `z-${suffix}.example.test`;
    const requestedEmail = `user@${requestedDomain}`;
    const request = snapshot({
      primary_email: `user@${currentDomain}`,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          legacy_provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T00:00:00Z',
        },
      ],
    });
    expect(await ingest(request, UTS_EXACT_IMPORT_REPLAY)).toEqual({ outcome: 'imported' });

    const replayPid = await backendPid(app);
    const syncClient = await db.connect('uts_app_b');
    const syncPid = await backendPid(syncClient);
    const currentDomainHolder = await db.connectAsOwner();
    const requestedAddressHolder = await db.connectAsOwner();
    const track = <Value>(promise: Promise<Value>) => {
      let settled = false;
      const outcome = promise.then(
        value => ({ status: 'fulfilled' as const, value }),
        (reason: unknown) => ({ status: 'rejected' as const, reason })
      );
      void outcome.then(() => {
        settled = true;
      });
      return { outcome, settled: () => settled };
    };
    const pending: Promise<unknown>[] = [];
    try {
      // Hold the current domain the way a policy sync that sorted it first would, then park
      // the real sync behind it and the replay behind the requested address lock.
      await currentDomainHolder.query('BEGIN');
      await currentDomainHolder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.sso_domain:' || $1, 0))`,
        [currentDomain]
      );
      const sync = track(
        identityStoreSubjects(new IdentityStore(syncClient)).syncSsoOrganization({
          environment,
          workload,
          operationId: randomUUID(),
          actor: 'system:scim',
          sourceVersion: 1,
          orgId: randomUUID(),
          workosOrganizationId: randomUUID(),
          workosConnectionIds: [randomUUID()],
          verifiedDomains: [requestedDomain, currentDomain],
          enforcement: 'required',
        })
      );
      pending.push(sync.outcome);
      await waitFor(
        async () =>
          (await advisoryLocks(syncPid, `uts.sso_domain:${currentDomain}`)).some(
            lock => !lock.granted
          ),
        'the policy sync waiting for the current domain'
      );
      await requestedAddressHolder.query('BEGIN');
      await requestedAddressHolder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || $1, 0))`,
        [requestedEmail]
      );
      const replay = track(
        ingest({ ...request, primary_email: requestedEmail }, UTS_EXACT_IMPORT_REPLAY)
      );
      pending.push(replay.outcome);
      await waitFor(
        async () =>
          (await advisoryLocks(replayPid, `uts.primary_email:${requestedEmail}`)).some(
            lock => !lock.granted
          ),
        'the replay waiting for the requested address'
      );
      // Observed lock order: subject, then the requested domain shared, then its address.
      expect(await advisoryLocks(replayPid, `uts.sso_domain:${requestedDomain}`)).toEqual([
        { mode: 'ShareLock', granted: true },
      ]);
      expect(await advisoryLocks(replayPid, `uts.sso_domain:${currentDomain}`)).toEqual([]);
      await requestedAddressHolder.query('COMMIT');
      // The replay must now finish while the current domain is still exclusively held: it
      // attests nothing rather than queueing for a second domain behind the waiting sync.
      let waitedForCurrentDomain = false;
      await waitFor(async () => {
        if (replay.settled()) return true;
        waitedForCurrentDomain = (
          await advisoryLocks(replayPid, `uts.sso_domain:${currentDomain}`)
        ).some(lock => !lock.granted);
        return waitedForCurrentDomain;
      }, 'the replay settling or waiting for the current domain');
      await currentDomainHolder.query('COMMIT');
      const replayOutcome = await replay.outcome;
      const syncOutcome = await sync.outcome;
      expect(waitedForCurrentDomain).toBe(false);
      expect(replayOutcome).toEqual({ status: 'fulfilled', value: stale });
      expect(syncOutcome.status).toBe('fulfilled');
      if (syncOutcome.status === 'fulfilled') {
        expect(syncOutcome.value).toMatchObject({ outcome: 'applied' });
      }
    } finally {
      await requestedAddressHolder.query('ROLLBACK').catch(() => {});
      await currentDomainHolder.query('ROLLBACK').catch(() => {});
      await Promise.allSettled(pending);
    }
  });

  it('rechecks bulk freshness after waiting for the account row lock before attesting', async () => {
    const request = snapshot();
    await renewWebReadiness(owner, environment);
    const rowHolder = await db.connectAsOwner();
    const pending: Promise<unknown>[] = [];
    try {
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'imported_mailbox' });
      expect(await proofCount(request.app_user_id)).toBe(1);
      // A known-method sign-in holds the account row without the subject advisory lock;
      // stand in for it with a bare row lock from a second connection.
      await rowHolder.query('BEGIN');
      await rowHolder.query('SELECT 1 FROM uts.accounts WHERE id = $1 FOR UPDATE', [
        request.app_user_id,
      ]);
      const replayPid = await backendPid(app);
      const replay = ingest(request, mailbox, []);
      replay.catch(() => {});
      pending.push(replay);
      await waitFor(async () => {
        const waiting = await owner.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted AND locktype IN ('tuple', 'transactionid')
           ) AS waiting`,
          [replayPid]
        );
        return waiting.rows[0].waiting;
      }, 'the replay waiting for the account row');
      // The Web authority heartbeat lapses while the replay is parked on the row.
      await owner.query(
        `UPDATE uts.web_authority_readiness
         SET fresh_until = clock_timestamp() - interval '1 second' WHERE environment = $1`,
        [environment]
      );
      await rowHolder.query('COMMIT');
      await expect(replay).resolves.toEqual({ outcome: 'not_ready' });
      expect(await proofCount(request.app_user_id)).toBe(1);
      // The same replay attests again once the authority is fresh.
      await renewWebReadiness(owner, environment);
      expect(await ingest(request, mailbox, [])).toEqual({ outcome: 'replayed_mailbox' });
    } finally {
      await rowHolder.query('ROLLBACK').catch(() => {});
      await Promise.allSettled(pending);
      await owner.query('DELETE FROM uts.web_authority_readiness WHERE environment = $1', [
        environment,
      ]);
    }
  });
});
