import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { UTS_KEYS_REVOKE_KID_SCOPE } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  completeSignIn,
  completeStepUp,
  liveBrowserSession,
  readAssertion,
  readPasskeySignal,
  registerPasskey,
  spendStepUpAssertion,
} from '../../src/signin/passkey/store';
import type { NetworkContext } from '../../src/signin/store';
import type { OrgAuthority } from '../../src/sso-authority/ports';
import { TestDatabase, insertAccount, insertGatePass, waitForLockWaiters } from './harness';

/**
 * Real-PostgreSQL verification of the passkey store round-trip optimizations, locking order,
 * SSO authority parity, concurrent registration ordering, and the partial index on
 * `uts.gate_passes`. Every store statement executes as `uts_app_a` through the migrated schema's
 * triggers, RLS policies, and constraints.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

const ENVIRONMENT = 'development' as const;
const RP_ID = 'localhost';
const NETWORK: NetworkContext = {
  userAgent: 'test browser',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};

const sha256 = (value: string) => createHash('sha256').update(value).digest();

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db?.drop());

/** Counts SQL statements sent over `client` while `work` runs, excluding transaction delimiters. */
async function countStatements<T>(client: pg.Client, work: () => Promise<T>): Promise<[T, number]> {
  const original = client.query.bind(client);
  let count = 0;
  const wrapped = ((...args: unknown[]) => {
    const first = args[0];
    const text =
      typeof first === 'string'
        ? first
        : typeof first === 'object' && first !== null && 'text' in first
          ? String((first as { text: unknown }).text)
          : '';
    if (!/^\s*(begin|commit|rollback)\b/i.test(text)) count += 1;
    return (original as (...callArgs: unknown[]) => unknown)(...args);
  }) as typeof client.query;
  client.query = wrapped;
  try {
    const result = await work();
    return [result, count];
  } finally {
    client.query = original;
  }
}

async function seedSession(
  accountId: string,
  options: {
    handle?: boolean;
    staleMinutes?: number;
    ssoConnectionId?: string | null;
    ssoOrganizationId?: string | null;
  } = {}
) {
  const tokenHash = sha256(randomBytes(32).toString('base64url'));
  const stale = options.staleMinutes ?? 0;
  const amr = options.ssoConnectionId ? '{sso}' : '{passkey}';
  const { rows } = options.handle
    ? await owner.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, last_seen_at, idle_expires_at, expires_at,
            sso_connection_id, sso_organization_id,
            handle_hash, handle_issued_at, handle_auth_time, handle_amr)
         VALUES ($1, $2, now(), $7::uts.auth_method[], now() - make_interval(mins => $3),
                 now() + interval '13 days', now() + interval '30 days',
                 $4, $5,
                 $6, now(), now() - interval '30 minutes', '{sso}'::uts.auth_method[])
         RETURNING id`,
        [
          accountId,
          tokenHash,
          stale,
          options.ssoConnectionId ?? null,
          options.ssoOrganizationId ?? null,
          sha256(randomBytes(32).toString('base64url')),
          amr,
        ]
      )
    : await owner.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, last_seen_at, idle_expires_at, expires_at,
            sso_connection_id, sso_organization_id)
         VALUES ($1, $2, now(), $6::uts.auth_method[], now() - make_interval(mins => $3),
                 now() + interval '13 days', now() + interval '30 days',
                 $4, $5)
         RETURNING id`,
        [
          accountId,
          tokenHash,
          stale,
          options.ssoConnectionId ?? null,
          options.ssoOrganizationId ?? null,
          amr,
        ]
      );
  return { id: rows[0].id, tokenHash };
}

async function seedPasskey(
  accountId: string,
  options: { signCount?: number; rpId?: string; userHandle?: Buffer; sessionId?: string } = {}
) {
  const credentialId = randomBytes(32);
  const userHandle = options.userHandle ?? randomBytes(32);
  const gatePassId = await insertGatePass(owner, accountId, 'passkey_add', options.sessionId);
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials
       (account_id, credential_id, public_key, sign_count, transports, backup_eligible, backed_up,
        rp_id, name, user_handle, gate_pass_id)
     VALUES ($1, $2, $3, $4, '{internal}', true, false, $5, 'Key', $6, $7)
     RETURNING id`,
    [
      accountId,
      credentialId,
      randomBytes(65),
      options.signCount ?? 1,
      options.rpId ?? RP_ID,
      userHandle,
      gatePassId,
    ]
  );
  return { id: rows[0].id, credentialId, userHandle };
}

async function seedChallenge(
  ceremony: 'sign_in' | 'step_up' | 'registration',
  options: { accountId?: string; sessionId?: string; userHandle?: Buffer; rpId?: string } = {}
) {
  const challengeHash = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.webauthn_challenges
       (challenge_hash, ceremony, rp_id, account_id, browser_session_id, user_handle, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '5 minutes')`,
    [
      challengeHash,
      ceremony,
      options.rpId ?? RP_ID,
      ceremony === 'sign_in' ? null : (options.accountId ?? null),
      ceremony === 'sign_in' ? null : (options.sessionId ?? null),
      ceremony === 'registration' ? (options.userHandle ?? randomBytes(32)) : null,
    ]
  );
  return challengeHash;
}

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};

function collectScans(node: PlanNode): { node: string; relation?: string; index?: string }[] {
  const own =
    node['Relation Name'] === undefined
      ? []
      : [{ node: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'] }];
  return [...own, ...(node.Plans ?? []).flatMap(collectScans)];
}

describe('readAssertion against PostgreSQL', () => {
  it('reads sign_in and step_up assertions in 1 query and matches liveBrowserSession SSO rules', async () => {
    const store = new IdentityStore(app);
    const accountId = await insertAccount(owner);
    const connId = `conn_${randomUUID()}`;
    const orgId = `org_${randomUUID()}`;
    const freshSession = await seedSession(accountId, {
      staleMinutes: 0,
      ssoConnectionId: connId,
      ssoOrganizationId: orgId,
    });
    const staleSession = await seedSession(accountId, { staleMinutes: 10 });
    const passkey = await seedPasskey(accountId, { signCount: 4, sessionId: freshSession.id });

    const signInHash = await seedChallenge('sign_in');
    const [signInRead, signInQueries] = await countStatements(app, () =>
      store.drizzle(db =>
        readAssertion(db, {
          ceremony: 'sign_in',
          challengeHash: signInHash,
          credentialId: passkey.credentialId,
          sessionTokenHash: null,
        })
      )
    );
    expect(signInQueries).toBe(1);
    expect(signInRead).toMatchObject({
      outcome: 'ok',
      passkeyId: passkey.id,
      accountId,
      signCount: 4n,
    });

    const activeAuthority: OrgAuthority = {
      kind: 'ok',
      appOrganizationId: randomUUID(),
      orgName: 'Acme',
      workosOrganizationId: orgId,
      workosConnectionIds: [connId],
      workosConnectionId: connId,
      verifiedDomains: [],
      enforcement: 'required',
    };
    const mismatchedAuthority: OrgAuthority = {
      ...activeAuthority,
      workosOrganizationId: `org_${randomUUID()}`,
    };
    const stepUpHash = await seedChallenge('step_up', {
      accountId,
      sessionId: freshSession.id,
    });

    const [stepUpOk, stepUpQueries] = await countStatements(app, () =>
      store.drizzle(db =>
        readAssertion(
          db,
          {
            ceremony: 'step_up',
            challengeHash: stepUpHash,
            credentialId: passkey.credentialId,
            sessionTokenHash: freshSession.tokenHash,
            expectedSessionId: freshSession.id,
          },
          activeAuthority
        )
      )
    );
    expect(stepUpQueries).toBe(1);
    expect(stepUpOk).toMatchObject({
      outcome: 'ok',
      passkeyId: passkey.id,
      accountId,
      signCount: 4n,
    });

    // Behavioral parity with liveBrowserSession on deactivated, mismatched, and unavailable SSO.
    for (const authority of [{ kind: 'absent' } as const, mismatchedAuthority]) {
      const live = await store.drizzle(db =>
        liveBrowserSession(db, freshSession.tokenHash, authority)
      );
      expect(live).toBeUndefined();
      expect(
        await store.drizzle(db =>
          readAssertion(
            db,
            {
              ceremony: 'step_up',
              challengeHash: stepUpHash,
              credentialId: passkey.credentialId,
              sessionTokenHash: freshSession.tokenHash,
            },
            authority
          )
        )
      ).toEqual({ outcome: 'unknown_challenge' });
      expect(
        await store.drizzle(db =>
          readAssertion(
            db,
            {
              ceremony: 'step_up',
              challengeHash: stepUpHash,
              credentialId: passkey.credentialId,
              sessionTokenHash: freshSession.tokenHash,
              expectedSessionId: freshSession.id,
            },
            authority
          )
        )
      ).toEqual({ outcome: 'session_mismatch' });
    }

    for (const unavailable of [null, { kind: 'unavailable' } as const]) {
      await expect(
        store.drizzle(db => liveBrowserSession(db, freshSession.tokenHash, unavailable))
      ).rejects.toThrow();
      await expect(
        store.drizzle(db =>
          readAssertion(
            db,
            {
              ceremony: 'step_up',
              challengeHash: stepUpHash,
              credentialId: passkey.credentialId,
              sessionTokenHash: freshSession.tokenHash,
            },
            unavailable
          )
        )
      ).rejects.toThrow();
    }

    // Stale session refreshes only when assertion checks succeed (2 queries: join + touch).
    const staleHash = await seedChallenge('step_up', { accountId, sessionId: staleSession.id });
    const [missingPasskey, missingPasskeyQueries] = await countStatements(app, () =>
      store.drizzle(db =>
        readAssertion(db, {
          ceremony: 'step_up',
          challengeHash: staleHash,
          credentialId: randomBytes(32),
          sessionTokenHash: staleSession.tokenHash,
        })
      )
    );
    expect(missingPasskey).toEqual({ outcome: 'unknown_passkey' });
    expect(missingPasskeyQueries).toBe(1);

    const [staleOk, staleQueries] = await countStatements(app, () =>
      store.drizzle(db =>
        readAssertion(db, {
          ceremony: 'step_up',
          challengeHash: staleHash,
          credentialId: passkey.credentialId,
          sessionTokenHash: staleSession.tokenHash,
        })
      )
    );
    expect(staleOk).toMatchObject({ outcome: 'ok', passkeyId: passkey.id });
    expect(staleQueries).toBe(2);
  });
});

describe('row-locked sign-in and step-up CTEs against PostgreSQL', () => {
  it('always acquires the account FOR NO KEY UPDATE lock in spendStepUpAssertion even on counter mismatch', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId, { handle: true });
    const passkey = await seedPasskey(accountId, { signCount: 5, sessionId: session.id });
    const challengeHash = await seedChallenge('step_up', { accountId, sessionId: session.id });

    // Hold accounts FOR NO KEY UPDATE on a separate connection; spendStepUpAssertion with a
    // wrong previousCount must still wait on that lock rather than short-circuiting `locked`.
    const blocker = await db.connectAsOwner();
    const contender = await db.connect('uts_app_a');
    try {
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM uts.accounts WHERE id = $1 FOR NO KEY UPDATE', [
        accountId,
      ]);

      const spending = new IdentityStore(contender).transaction(tx =>
        spendStepUpAssertion(
          tx,
          {
            challengeHash,
            passkeyId: passkey.id,
            previousCount: 999n,
            newCount: 1000n,
            backedUp: false,
          },
          { id: session.id, accountId }
        )
      );
      await waitForLockWaiters(owner, blockerPid, 1);
      await blocker.query('COMMIT');
      await expect(spending).resolves.toBe('counter_conflict');
    } finally {
      await blocker.end();
      await contender.end();
    }
  });

  it('serializes concurrent counter advances via EPQ and collapses completeSignIn and completeStepUp round trips', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId, { handle: true });
    const passkey = await seedPasskey(accountId, { signCount: 1, sessionId: session.id });

    // Concurrent counter advance: blocker holds accounts lock, increments sign_count 1 -> 2,
    // commits; waiting spendStepUpAssertion with previousCount = 1 sees counter_conflict via EPQ.
    const raceHash = await seedChallenge('step_up', { accountId, sessionId: session.id });
    const blocker = await db.connectAsOwner();
    const contender = await db.connect('uts_app_a');
    try {
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0].pid;
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM uts.accounts WHERE id = $1 FOR NO KEY UPDATE', [
        accountId,
      ]);
      await blocker.query('UPDATE uts.passkey_credentials SET sign_count = 2 WHERE id = $1', [
        passkey.id,
      ]);

      const spending = new IdentityStore(contender).transaction(tx =>
        spendStepUpAssertion(
          tx,
          {
            challengeHash: raceHash,
            passkeyId: passkey.id,
            previousCount: 1n,
            newCount: 2n,
            backedUp: false,
          },
          { id: session.id, accountId }
        )
      );
      await waitForLockWaiters(owner, blockerPid, 1);
      await blocker.query('COMMIT');
      await expect(spending).resolves.toBe('counter_conflict');
    } finally {
      await blocker.end();
      await contender.end();
    }

    const store = new IdentityStore(app);

    // completeStepUp runs in 4 queries: liveBrowserSession + spendStepUpAssertion + combined
    // step_ups insert & handle update + audit insert.
    const stepUpHash = await seedChallenge('step_up', { accountId, sessionId: session.id });
    const [stepUp, stepUpQueries] = await countStatements(app, () =>
      store.transaction(tx =>
        completeStepUp(tx, {
          environment: ENVIRONMENT,
          challengeHash: stepUpHash,
          sessionTokenHash: session.tokenHash,
          passkeyId: passkey.id,
          previousCount: 2n,
          newCount: 3n,
          backedUp: true,
          purpose: UTS_KEYS_REVOKE_KID_SCOPE,
        })
      )
    );
    expect(stepUp).toMatchObject({ outcome: 'completed', handleUpdated: true });
    expect(stepUpQueries).toBe(4);

    // completeSignIn for a blocked account executes only the single CTE statement.
    const blockedAccount = await insertAccount(owner);
    const blockedKey = await seedPasskey(blockedAccount, { signCount: 3 });
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blockedAccount]
    );
    const blockedHash = await seedChallenge('sign_in');
    const [blockedSignIn, blockedQueries] = await countStatements(app, () =>
      store.transaction(tx =>
        completeSignIn(
          tx,
          {
            environment: ENVIRONMENT,
            challengeHash: blockedHash,
            passkeyId: blockedKey.id,
            previousCount: 3n,
            newCount: 4n,
            backedUp: false,
            sessionTokenHash: sha256(randomBytes(32).toString('base64url')),
            network: NETWORK,
          },
          { checkedAccountId: blockedAccount, checkedDomain: 'example.com', required: false }
        )
      )
    );
    expect(blockedSignIn).toEqual({ outcome: 'account_inactive' });
    expect(blockedQueries).toBe(1);
  });
});

describe('registerPasskey and gate_passes_open_session_action_idx against PostgreSQL', () => {
  it('leaves the registration challenge unconsumed when no open gate pass exists and consolidates writes', async () => {
    const store = new IdentityStore(app);
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId);
    const challengeHash = await seedChallenge('registration', { accountId, sessionId: session.id });

    // No open passkey_add gate pass: refusal leaves challenge status = 'issued'.
    const refused = await store.transaction(tx =>
      registerPasskey(tx, {
        environment: ENVIRONMENT,
        challengeHash,
        sessionTokenHash: session.tokenHash,
        credentialId: randomBytes(32),
        publicKey: randomBytes(65),
        signCount: 0n,
        aaguid: null,
        transports: ['internal'],
        backupEligible: true,
        backedUp: false,
        name: 'First Key',
      })
    );
    expect(refused).toEqual({ outcome: 'gate_required' });
    const statusAfterRefusal = await owner.query<{ status: string }>(
      'SELECT status FROM uts.webauthn_challenges WHERE challenge_hash = $1',
      [challengeHash]
    );
    expect(statusAfterRefusal.rows).toEqual([{ status: 'issued' }]);

    // Once an open gate pass exists, registration succeeds in 7 statements (no post-insert read).
    await insertGatePass(owner, accountId, 'passkey_add', session.id);
    const credentialId = randomBytes(32);
    const [registered, regQueries] = await countStatements(app, () =>
      store.transaction(tx =>
        registerPasskey(tx, {
          environment: ENVIRONMENT,
          challengeHash,
          sessionTokenHash: session.tokenHash,
          credentialId,
          publicKey: randomBytes(65),
          signCount: 0n,
          aaguid: null,
          transports: ['internal'],
          backupEligible: true,
          backedUp: true,
          name: 'First Key',
        })
      )
    );
    expect(registered).toMatchObject({ outcome: 'registered' });
    expect(regQueries).toBe(7);
  });

  it('preserves oldest-first added_at ordering in accepted when an earlier transaction commits after a later one', async () => {
    const accountId = await insertAccount(owner);
    const session1 = await seedSession(accountId);
    const session2 = await seedSession(accountId);
    const sharedHandle = randomBytes(32);
    const ch1 = await seedChallenge('registration', {
      accountId,
      sessionId: session1.id,
      userHandle: sharedHandle,
    });
    const ch2 = await seedChallenge('registration', {
      accountId,
      sessionId: session2.id,
      userHandle: sharedHandle,
    });
    await insertGatePass(owner, accountId, 'passkey_add', session1.id);
    await insertGatePass(owner, accountId, 'passkey_add', session2.id);

    const cred1 = randomBytes(32);
    const cred2 = randomBytes(32);

    const conn1 = await db.connect('uts_app_a');
    const conn2 = await db.connect('uts_app_a');
    try {
      // T1 starts first (fixing T1.now() < T2.now()).
      const t1 = new IdentityStore(conn1);
      const t2 = new IdentityStore(conn2);
      let releaseT1!: () => void;
      const t1Started = new Promise<void>(resolve => {
        releaseT1 = resolve;
      });
      let proceedT1!: () => void;
      const waitT2 = new Promise<void>(resolve => {
        proceedT1 = resolve;
      });

      const tx1Promise = t1.transaction(async tx => {
        // Materialize T1's transaction snapshot/timestamp before T2 begins.
        await tx.execute('SELECT now()');
        releaseT1();
        await waitT2;
        return registerPasskey(tx, {
          environment: ENVIRONMENT,
          challengeHash: ch1,
          sessionTokenHash: session1.tokenHash,
          credentialId: cred1,
          publicKey: randomBytes(65),
          signCount: 0n,
          aaguid: null,
          transports: ['internal'],
          backupEligible: false,
          backedUp: false,
          name: 'Earlier Tx Key',
        });
      });

      await t1Started;
      await new Promise(resolve => setTimeout(resolve, 25));

      // T2 starts later (T2.now() > T1.now()), acquires the account lock first, and commits.
      const res2 = await t2.transaction(tx =>
        registerPasskey(tx, {
          environment: ENVIRONMENT,
          challengeHash: ch2,
          sessionTokenHash: session2.tokenHash,
          credentialId: cred2,
          publicKey: randomBytes(65),
          signCount: 0n,
          aaguid: null,
          transports: ['internal'],
          backupEligible: false,
          backedUp: false,
          name: 'Later Tx Key',
        })
      );
      expect(res2.outcome).toBe('registered');

      proceedT1();
      const res1 = await tx1Promise;
      expect(res1.outcome).toBe('registered');
      if (res1.outcome !== 'registered') throw new Error('expected registered');

      // T1's inserted passkey has added_at = T1.now() < T2.now(), so cred1 must precede cred2
      // and match the authoritative ORDER BY added_at signal read.
      const signal = await new IdentityStore(app).drizzle(db =>
        readPasskeySignal(db, accountId, RP_ID)
      );
      expect(res1.accepted).toEqual(signal?.users);
      expect(res1.accepted).toEqual([
        {
          userId: sharedHandle.toString('base64url'),
          credentialIds: [cred1.toString('base64url'), cred2.toString('base64url')],
        },
      ]);
    } finally {
      await conn1.end();
      await conn2.end();
    }
  });

  it('plans the open gate-pass lookup using gate_passes_open_session_action_idx over historical consumed rows', async () => {
    const accountId = await insertAccount(owner);
    const session = await seedSession(accountId);
    await owner.query(
      `INSERT INTO uts.gate_passes
         (account_id, browser_session_id, tier, action, satisfied_by, passed_at, expires_at, status, consumed_at)
       SELECT $1, $2, 'a', 'passkey_add', '{recent_sign_in,email_code}',
         now() - (n || ' minutes')::interval,
         now() - (n || ' minutes')::interval + interval '5 minutes',
         'consumed',
         now() - (n || ' minutes')::interval + interval '1 minute'
       FROM generate_series(1, 2000) AS n`,
      [accountId, session.id]
    );
    await insertGatePass(owner, accountId, 'passkey_add', session.id);
    await owner.query('ANALYZE uts.gate_passes');

    const { rows } = await owner.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      `EXPLAIN (FORMAT JSON)
       SELECT id FROM uts.gate_passes
       WHERE account_id = $1 AND browser_session_id = $2 AND action = 'passkey_add'
         AND status = 'open' AND expires_at > now()
       ORDER BY passed_at DESC LIMIT 1 FOR UPDATE`,
      [accountId, session.id]
    );
    const planScans = collectScans(rows[0]['QUERY PLAN'][0].Plan);
    expect(planScans).toEqual([
      expect.objectContaining({
        relation: 'gate_passes',
        index: 'gate_passes_open_session_action_idx',
      }),
    ]);
  });
});
