import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  auditEvent,
  insertAccount,
  insertBrowserSession,
  insertGatePass,
  randomHash,
  sqlStateInSavepoint,
  sqlStateOf,
  withPacificDayTransaction,
} from './harness';
import { INSUFFICIENT_PRIVILEGE, db, usePrivilegesDatabase } from './privileges-helpers';

usePrivilegesDatabase();

describe('Wave 2 schema', () => {
  it('adds only nullable or zero-default columns, which legacy writes leave empty', async () => {
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<{
      column: string;
      type: string;
      nullable: boolean;
      default: string | null;
    }>(
      `SELECT c.relname || '.' || a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default
       FROM pg_attribute AS a
       JOIN pg_class AS c ON c.oid = a.attrelid
       LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE c.relnamespace = 'uts'::regnamespace AND (c.relname::text, a.attname::text) IN (
         ('browser_sessions', 'handle_step_up_purpose'),
         ('network_email_start_attestations', 'day_started_at'),
         ('network_email_start_attestations', 'day_attempts'),
         ('sign_in_flows', 'exchange_attempts'),
         ('sign_in_signup_ja4', 'consumed_at'),
         ('third_party_grant_families', 'sso_organization_id'),
         ('workflow_grants', 'sso_connection_id'),
        ('workflow_grants', 'sso_organization_id'))
      ORDER BY (c.relname || '.' || a.attname) COLLATE "C"`
    );
    const text = { type: 'text', nullable: true, default: null };
    const instant = { type: 'timestamp with time zone', nullable: true, default: null };
    const counter = { type: 'smallint', nullable: false, default: '0' };
    expect(rows).toEqual([
      { column: 'browser_sessions.handle_step_up_purpose', ...text },
      { column: 'network_email_start_attestations.day_attempts', ...counter },
      { column: 'network_email_start_attestations.day_started_at', ...instant },
      { column: 'sign_in_flows.exchange_attempts', ...counter },
      { column: 'sign_in_signup_ja4.consumed_at', ...instant },
      { column: 'third_party_grant_families.sso_organization_id', ...text },
      { column: 'workflow_grants.sso_connection_id', ...text },
      { column: 'workflow_grants.sso_organization_id', ...text },
    ]);
  });

  it('starts a Play decode budget at one on the Pacific day, raises it by one, and keeps it a week', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const account = `oauth/test-${randomUUID()}`;
    await withPacificDayTransaction(app, async day => {
      const insert = (scope: string, key: string, offset: number, decodes: number) =>
        app.query(
          `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
           VALUES ($1, $2, $3::date + $4::integer, $5)`,
          [scope, key, day, offset, decodes]
        );
      await insert('account', account, 0, 1);
      await insert('project', 'exchange', 0, 1);
      for (const [scope, key, offset, decodes] of [
        ['project', 'other', 0, 1],
        ['account', '', 0, 1],
        ['account', 'x'.repeat(256), 0, 1],
        ['device', randomUUID(), 0, 1],
        ['account', randomUUID(), 0, 2],
        ['account', randomUUID(), -1, 1],
        ['account', randomUUID(), 1, 1],
      ] as const) {
        expect(await sqlStateInSavepoint(app, () => insert(scope, key, offset, decodes))).toBe(
          '23514'
        );
      }

      const raise = (by: number) =>
        app.query(
          `UPDATE uts.play_decode_budget SET decodes = decodes + $2
           WHERE scope = 'account' AND key = $1`,
          [account, by]
        );
      expect((await raise(1)).rowCount).toBe(1);
      for (const by of [0, 2, -1]) {
        expect(await sqlStateInSavepoint(app, () => raise(by))).toBe('23514');
      }
      expect(
        await sqlStateInSavepoint(app, () =>
          app.query('UPDATE uts.play_decode_budget SET key = key WHERE key = $1', [account])
        )
      ).toBe(INSUFFICIENT_PRIVILEGE);

      await owner.query(
        `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
         VALUES ('account', $1, $2::date - 7, 5), ('account', $1, $2::date - 8, 5)`,
        [account, day]
      );
      const remove = (offset: number) =>
        app.query(
          `DELETE FROM uts.play_decode_budget WHERE key = $1 AND day = $2::date + $3::integer`,
          [account, day, offset]
        );
      for (const offset of [0, -7]) {
        expect(await sqlStateInSavepoint(app, () => remove(offset))).toBe('23514');
      }
      expect((await remove(-8)).rowCount).toBe(1);
      const left = await app.query<{ age: number; decodes: number }>(
        `SELECT $2::date - day AS age, decodes FROM uts.play_decode_budget
         WHERE key = $1 ORDER BY day DESC`,
        [account, day]
      );
      expect(left.rows).toEqual([
        { age: 0, decodes: 2 },
        { age: 7, decodes: 5 },
      ]);
    });
  });

  it('keeps a sidebar grant tombstone insert-only, with its binding unreadable to the app', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const id = randomUUID();
    const binding = { grantId: id, authorizationId: randomUUID(), ownerId: 'oauth/test-first' };
    const insert = (grantId: string, value: unknown) =>
      app.query(
        `INSERT INTO uts.workspace_sidebar_grant_revocations (id, parent_binding) VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
        [grantId, JSON.stringify(value)]
      );
    expect((await insert(id, binding)).rowCount).toBe(1);
    expect((await insert(id, { ...binding, ownerId: 'oauth/test-second' })).rowCount).toBe(0);
    expect(
      (
        await owner.query(
          `SELECT parent_binding ->> 'ownerId' AS owner
           FROM uts.workspace_sidebar_grant_revocations WHERE id = $1`,
          [id]
        )
      ).rows
    ).toEqual([{ owner: 'oauth/test-first' }]);
    expect(
      (
        await app.query('SELECT id FROM uts.workspace_sidebar_grant_revocations WHERE id = $1', [
          id,
        ])
      ).rowCount
    ).toBe(1);
    expect(await sqlStateOf(() => insert(randomUUID(), [binding]))).toBe('23514');
    expect(await sqlStateOf(() => insert(randomUUID(), {}))).toBe('23514');
    expect(await sqlStateOf(() => insert(randomUUID(), binding))).toBe('23514');
    const liveAccount = await insertAccount(owner);
    const liveSession = await insertBrowserSession(owner, liveAccount);
    const liveGrantId = randomUUID();
    const liveAuthId = randomUUID();
    const liveBinding = {
      grantId: liveGrantId,
      authorizationId: liveAuthId,
      ownerId: liveAccount,
      organizationId: null,
    };
    await owner.query(
      `INSERT INTO uts.workspace_sidebar_grants
         (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
       VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
      [liveGrantId, liveAuthId, liveAccount, liveSession, JSON.stringify(liveBinding)]
    );
    // A tombstone whose binding disagrees with the live sidebar grant is silently skipped.
    expect(
      (await insert(liveGrantId, { ...liveBinding, ownerId: 'oauth/wrong-owner' })).rowCount
    ).toBe(0);
    // A tombstone matching the live sidebar grant binding succeeds.
    expect((await insert(liveGrantId, liveBinding)).rowCount).toBe(1);
    // A pre-retired sidebar grant id can never be registered as a live grant.
    const retiredAuthId = randomUUID();
    const retiredBinding = {
      grantId: id,
      authorizationId: retiredAuthId,
      ownerId: liveAccount,
      organizationId: null,
    };
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.workspace_sidebar_grants
             (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
          [id, retiredAuthId, liveAccount, liveSession, JSON.stringify(retiredBinding)]
        )
      )
    ).toBe('23514');
    // Both sidebar grant and tombstone inserts fail closed under REPEATABLE READ so an older
    // transaction snapshot can never bypass the paired advisory-locked visibility checks.
    const rrApp = await db.connect('uts_app_a');
    await rrApp.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const rrId = randomUUID();
      const rrAuth = randomUUID();
      const rrBinding = {
        grantId: rrId,
        authorizationId: rrAuth,
        ownerId: liveAccount,
        organizationId: null,
      };
      expect(
        await sqlStateOf(() =>
          rrApp.query(
            `INSERT INTO uts.workspace_sidebar_grants
               (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
             VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
            [rrId, rrAuth, liveAccount, liveSession, JSON.stringify(rrBinding)]
          )
        )
      ).toBe('23514');
    } finally {
      await rrApp.query('ROLLBACK');
    }
    await rrApp.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const rrId = randomUUID();
      expect(
        await sqlStateOf(() =>
          rrApp.query(
            `INSERT INTO uts.workspace_sidebar_grant_revocations (id, parent_binding) VALUES ($1, $2)`,
            [
              rrId,
              JSON.stringify({
                grantId: rrId,
                authorizationId: randomUUID(),
                ownerId: liveAccount,
              }),
            ]
          )
        )
      ).toBe('23514');
    } finally {
      await rrApp.query('ROLLBACK');
    }
    for (const statement of [
      'SELECT parent_binding FROM uts.workspace_sidebar_grant_revocations WHERE id = $1',
      `UPDATE uts.workspace_sidebar_grant_revocations SET parent_binding = '{}' WHERE id = $1`,
      'DELETE FROM uts.workspace_sidebar_grant_revocations WHERE id = $1',
    ]) {
      expect(await sqlStateOf(() => app.query(statement, [id]))).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('validates the daily device-proof window beside the hourly one', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const network = '192.0.2.0/24';
    await owner.query(
      'DELETE FROM uts.network_email_start_attestations WHERE client_network = $1::inet',
      [network]
    );
    // A Worker that predates the daily window inserts and raises the hour alone.
    await app.query(
      `INSERT INTO uts.network_email_start_attestations (client_network, attempts, window_started_at)
       VALUES ($1, 1, now())`,
      [network]
    );
    const read = async () =>
      (
        await owner.query<{ started: boolean; day_attempts: number }>(
          `SELECT day_started_at IS NOT NULL AS started, day_attempts::int AS day_attempts
           FROM uts.network_email_start_attestations WHERE client_network = $1::inet`,
          [network]
        )
      ).rows;
    const update = (set: string) =>
      app.query(
        `UPDATE uts.network_email_start_attestations SET ${set} WHERE client_network = $1::inet`,
        [network]
      );
    expect(await read()).toEqual([{ started: false, day_attempts: 0 }]);
    await update('attempts = attempts + 1');
    await update('day_started_at = now(), day_attempts = 1');
    await update('attempts = attempts + 1, day_attempts = day_attempts + 1');
    expect(await read()).toEqual([{ started: true, day_attempts: 2 }]);
    for (const set of [
      'day_attempts = day_attempts + 2',
      'day_attempts = day_attempts - 1',
      'day_started_at = now(), day_attempts = 1',
      'day_started_at = NULL, day_attempts = 0',
      `day_started_at = day_started_at - interval '1 hour', day_attempts = day_attempts + 1`,
    ]) {
      expect(await sqlStateOf(() => update(set))).toBe('23514');
    }

    await owner.query(
      `UPDATE uts.network_email_start_attestations SET day_started_at = now() - interval '25 hours'
       WHERE client_network = $1::inet`,
      [network]
    );
    expect(await sqlStateOf(() => update('day_attempts = day_attempts + 1'))).toBe('23514');
    await update('day_started_at = now(), day_attempts = 1');
    expect(await read()).toEqual([{ started: true, day_attempts: 1 }]);

    for (const [day, attempts] of [
      [`now() - interval '1 hour'`, 1],
      ['now()', 2],
      ['NULL', 1],
    ] as const) {
      expect(
        await sqlStateOf(() =>
          app.query(
            `INSERT INTO uts.network_email_start_attestations
               (client_network, attempts, window_started_at, day_started_at, day_attempts)
             VALUES ('198.18.0.0/24', 1, now(), ${day}, $1)`,
            [attempts]
          )
        )
      ).toBe('23514');
    }
  });

  it('skips a device-proof row whose hour ended while its day is live, and deletes the rest', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const [live, expired, legacy, young] = [
      '198.18.1.0/24',
      '198.18.2.0/24',
      '198.18.3.0/24',
      '198.18.4.0/24',
    ];
    await owner.query(
      `INSERT INTO uts.network_email_start_attestations
         (client_network, attempts, window_started_at, day_started_at, day_attempts)
       VALUES ($1, 3, now() - interval '2 hours', now() - interval '2 hours', 3),
              ($2, 3, now() - interval '2 hours', now() - interval '25 hours', 9),
              ($3, 3, now() - interval '2 hours', NULL, 0),
              ($4, 3, now() - interval '10 minutes', NULL, 0)`,
      [live, expired, legacy, young]
    );
    // The batch a maintenance Worker built before the daily window sends: hourly age alone.
    const deleted = await app.query(
      `DELETE FROM uts.network_email_start_attestations
       WHERE window_started_at <= now() - interval '1 hour' AND client_network = ANY($1::inet[])`,
      [[live, expired, legacy]]
    );
    expect(deleted.rowCount).toBe(2);
    const left = await owner.query<{ network: string }>(
      `SELECT client_network::text AS network FROM uts.network_email_start_attestations
       WHERE client_network = ANY($1::inet[]) ORDER BY client_network::text COLLATE "C"`,
      [[live, expired, legacy, young]]
    );
    expect(left.rows).toEqual([{ network: live }, { network: young }]);
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.network_email_start_attestations WHERE client_network = $1', [
          young,
        ])
      )
    ).toBe('23514');
  });

  it('counts at most two exchange attempts on a live issued sign-in flow', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const insertFlow = async (expired = false) => {
      const state = randomHash();
      await owner.query(
        `INSERT INTO uts.sign_in_flows
           (state_hash, provider, binder_hash, intent, return_to, created_at, expires_at)
         VALUES ($1, 'google', $2, 'sign_in', '/', now() - $3::interval,
                 now() - $3::interval + interval '9 minutes')`,
        [state, randomHash(), expired ? '20 minutes' : '0 seconds']
      );
      return state;
    };
    const set = (state: Buffer, assignments: string) =>
      app.query(`UPDATE uts.sign_in_flows SET ${assignments} WHERE state_hash = $1`, [state]);

    const live = await insertFlow();
    expect(await sqlStateOf(() => set(live, 'exchange_attempts = exchange_attempts + 2'))).toBe(
      '23514'
    );
    await set(live, 'exchange_attempts = exchange_attempts + 1');
    await set(live, 'exchange_attempts = exchange_attempts + 1');
    await set(live, 'exchange_attempts = exchange_attempts');
    for (const assignment of [
      'exchange_attempts = exchange_attempts + 1',
      'exchange_attempts = 0',
    ]) {
      expect(await sqlStateOf(() => set(live, assignment))).toBe('23514');
    }
    expect(
      (
        await owner.query(
          'SELECT exchange_attempts::int AS attempts FROM uts.sign_in_flows WHERE state_hash = $1',
          [live]
        )
      ).rows
    ).toEqual([{ attempts: 2 }]);

    // A count cannot ride along with consumption; a status-only consumption still commits.
    const consumed = await insertFlow();
    expect(
      await sqlStateOf(() =>
        set(consumed, `status = 'consumed', consumed_at = now(), exchange_attempts = 1`)
      )
    ).toBe('23514');
    await set(consumed, `status = 'consumed', consumed_at = now()`);
    expect(await sqlStateOf(() => set(consumed, 'exchange_attempts = 1'))).toBe('23514');

    const expired = await insertFlow(true);
    expect(await sqlStateOf(() => set(expired, 'exchange_attempts = 1'))).toBe('23514');
  });

  it('binds a sign-up JA4 row once and consumes it once after binding', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const register = async () => {
      const tx = randomHash();
      await app.query(
        `INSERT INTO uts.sign_in_signup_ja4 (tx_hash, ja4, expires_at)
         VALUES ($1, 't13d1516h2_8daaf6152771_02713d6af862', now() + interval '10 minutes')`,
        [tx]
      );
      return tx;
    };
    const bind = (tx: Buffer, extra = '') =>
      app.query(
        `UPDATE uts.sign_in_signup_ja4 SET binder_hash = $2, bound_at = now()${extra}
         WHERE tx_hash = $1`,
        [tx, randomHash()]
      );
    const consume = (tx: Buffer, at = 'now()') =>
      app.query(`UPDATE uts.sign_in_signup_ja4 SET consumed_at = ${at} WHERE tx_hash = $1`, [tx]);
    const read = async (tx: Buffer) =>
      (
        await app.query<{ bound: boolean; consumed: boolean }>(
          `SELECT binder_hash IS NOT NULL AS bound, consumed_at IS NOT NULL AS consumed
           FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1`,
          [tx]
        )
      ).rows;

    const row = await register();
    expect(await read(row)).toEqual([{ bound: false, consumed: false }]);
    expect(await sqlStateOf(() => consume(row))).toBe('23514');
    await bind(row);
    expect(await sqlStateOf(() => bind(row))).toBe('23514');
    expect(await sqlStateOf(() => consume(row, `now() - interval '1 second'`))).toBe('23514');
    expect(await sqlStateOf(() => consume(row, 'clock_timestamp()'))).toBe('23514');
    await consume(row);
    expect(await read(row)).toEqual([{ bound: true, consumed: true }]);
    for (const at of ['now()', 'NULL']) {
      expect(await sqlStateOf(() => consume(row, at))).toBe('23514');
    }

    const combined = await register();
    expect(await sqlStateOf(() => bind(combined, ', consumed_at = now()'))).toBe('23514');
    expect(await read(combined)).toEqual([{ bound: false, consumed: false }]);

    const expired = randomHash();
    await owner.query(
      `INSERT INTO uts.sign_in_signup_ja4 (tx_hash, ja4, binder_hash, created_at, expires_at, bound_at)
       VALUES ($1, 'expired', $2, now() - interval '11 minutes', now() - interval '1 minute',
               now() - interval '10 minutes')`,
      [expired, randomHash()]
    );
    expect(await sqlStateOf(() => consume(expired))).toBe('23514');
  });

  it('records a step-up purpose on a browser handle', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const session = await insertBrowserSession(owner, await insertAccount(owner));
    await app.query(
      `UPDATE uts.browser_sessions SET handle_step_up_purpose = 'staff' WHERE id = $1`,
      [session]
    );
    expect(
      (
        await owner.query(
          'SELECT handle_step_up_purpose AS purpose FROM uts.browser_sessions WHERE id = $1',
          [session]
        )
      ).rows
    ).toEqual([{ purpose: 'staff' }]);
  });
});

describe('Wave 2 Pacific calendar', () => {
  it.each([
    [
      'a winter UTC morning, still the Pacific evening before',
      '2026-01-15T00:30:00Z',
      '2026-01-14',
    ],
    ['the last winter second of a Pacific day', '2026-01-15T07:59:59Z', '2026-01-14'],
    ['the first winter second of a Pacific day', '2026-01-15T08:00:01Z', '2026-01-15'],
    [
      'a summer UTC morning, still the Pacific evening before',
      '2026-07-15T00:30:00Z',
      '2026-07-14',
    ],
    ['the last summer second of a Pacific day', '2026-07-15T06:59:59Z', '2026-07-14'],
    ['the first summer second of a Pacific day', '2026-07-15T07:00:01Z', '2026-07-15'],
  ])('accepts only the Pacific day at %s', async (_name, instant, pacific) => {
    const app = await db.connect('uts_app_a');
    const utc = instant.slice(0, 10);
    const { rows } = await app.query<{ day: string; valid: boolean }>(
      `SELECT day::text AS day, uts.email_start_play_budget_day_valid(day, $1::timestamptz) AS valid
       FROM unnest(ARRAY[$2::date - 2, $2::date - 1, $2::date, $2::date + 1]) AS day
       ORDER BY day`,
      [instant, utc]
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter(row => row.valid).map(row => row.day)).toEqual([pacific]);
  });

  it('starts a decode day on the Pacific calendar at one and keeps the increment rule', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    await owner.query('DELETE FROM uts.email_start_play_decode_budget');
    await withPacificDayTransaction(app, async day => {
      await app.query(
        `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
         VALUES ($1::date, 1)`,
        [day]
      );
      for (const offset of [-1, 1]) {
        expect(
          await sqlStateInSavepoint(app, () =>
            app.query(
              `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
               VALUES ($1::date + $2::integer, 1)`,
              [day, offset]
            )
          )
        ).toBe('23514');
      }
      expect(
        await sqlStateInSavepoint(app, () =>
          app.query(
            `UPDATE uts.email_start_play_decode_budget SET decodes = decodes + 2
             WHERE budget_day = $1::date`,
            [day]
          )
        )
      ).toBe('23514');
      expect(
        await sqlStateInSavepoint(app, () =>
          app.query(
            `UPDATE uts.email_start_play_decode_budget SET decodes = 1
             WHERE budget_day = $1::date`,
            [day]
          )
        )
      ).toBe('23514');
      expect(
        (
          await app.query(
            `UPDATE uts.email_start_play_decode_budget SET decodes = decodes + 1
             WHERE budget_day = $1::date`,
            [day]
          )
        ).rowCount
      ).toBe(1);
    });
  });
});

describe('Wave 2 Apple code revocation', () => {
  const CODE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  type Evidence = {
    subject: string;
    operation?: string;
    type?: string;
    reason?: string;
    mismatchedOperation?: boolean;
  };

  async function insertCode(
    owner: pg.Client,
    accountId: string,
    kind: 'native' | 'consumed' | 'expired' | 'web' | 'third_party'
  ): Promise<Buffer> {
    const code = randomHash();
    if (kind === 'web') {
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           browser_session_id, redirect_uri, scopes, code_challenge, auth_time, amr, expires_at)
         VALUES ($1, 'kilo-web', 'first_party', $2, $3, 'https://app.kilo.ai/callback',
           '{gateway:models.read}', $4, now(), '{passkey}', now() + interval '1 minute')`,
        [code, accountId, await insertBrowserSession(owner, accountId), CODE_CHALLENGE]
      );
    } else if (kind === 'third_party') {
      const clientId = `https://client.example.com/${randomUUID()}`;
      await owner.query(
        `INSERT INTO uts.third_party_clients
           (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
         VALUES ($1, 'Example', '{https://client.example.com/callback}', '{}', now(),
           now() + interval '1 hour')`,
        [clientId]
      );
      const consent = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
         VALUES ($1, $2, '{gateway:models.read}', $3) RETURNING id`,
        [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
      );
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           redirect_uri, scopes, code_challenge, auth_time, amr, expires_at, consent_id)
         VALUES ($1, $2, 'third_party', $3, 'https://client.example.com/callback',
           '{gateway:models.read}', $4, now(), '{oauth}', now() + interval '1 minute', $5)`,
        [code, clientId, accountId, CODE_CHALLENGE, consent.rows[0].id]
      );
    } else {
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           redirect_uri, scopes, code_challenge, dpop_jkt, auth_time, amr, created_at, expires_at,
           status, consumed_at, grant_id)
         VALUES ($1, 'kilo-cli', 'first_party', $2, 'http://127.0.0.1:4100/callback',
           '{gateway:models.read}', $3, $4, now(), '{passkey}', now() - $5::interval,
           now() - $5::interval + interval '1 minute', $6::uts.code_status,
           CASE WHEN $6 = 'consumed' THEN now() END, CASE WHEN $6 = 'consumed' THEN $7::uuid END)`,
        [
          code,
          accountId,
          CODE_CHALLENGE,
          randomHash(),
          kind === 'expired' ? '2 hours' : '0 seconds',
          kind === 'consumed' ? 'consumed' : 'issued',
          randomUUID(),
        ]
      );
    }
    return code;
  }

  /** The receipt and audit `end-device-sessions` writes, in `app`'s current transaction. */
  async function writeEvidence(app: pg.Client, evidence: Evidence) {
    const operationId = randomUUID();
    await app.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, expires_at)
       VALUES ($1, $2, $3, 1, now() + interval '7 days')`,
      [operationId, evidence.operation ?? 'end_device_sessions', evidence.subject]
    );
    const base = auditEvent();
    const event = {
      ...base,
      type: evidence.type ?? 'ai.kilo.uts.device_sessions.ended',
      data: {
        ...base.data,
        attributes: {
          operationId: evidence.mismatchedOperation ? randomUUID() : operationId,
          reason: evidence.reason ?? 'apple_consent_revoked',
        },
      },
    };
    await app.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, $2, $3, $4)`,
      [event.id, event.type, evidence.subject, event]
    );
  }

  /** Deletes `code` as the app, with `evidence` in the same transaction, and commits. */
  async function deleteCode(code: Buffer, evidence?: Evidence) {
    const app = await db.connect('uts_app_a');
    await app.query('BEGIN');
    if (evidence) await writeEvidence(app, evidence);
    expect(
      (await app.query('DELETE FROM uts.authorization_codes WHERE code_hash = $1', [code])).rowCount
    ).toBe(1);
    await app.query('COMMIT');
  }

  async function codeExists(owner: pg.Client, code: Buffer) {
    return (
      (await owner.query('SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1', [code]))
        .rowCount === 1
    );
  }

  it('commits an issued native code deletion with its Apple device-session evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await deleteCode(code, { subject });
    expect(await codeExists(owner, code)).toBe(false);
  });

  it('commits an issued native code deletion with its SSF signal device-session evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await deleteCode(code, { subject, reason: 'ssf_signal' });
    expect(await codeExists(owner, code)).toBe(false);
  });

  it('still lets a code an hour past expiry go without evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'expired');
    await deleteCode(code);
    expect(await codeExists(owner, code)).toBe(false);
  });

  it.each<[string, (subject: string, other: string) => Evidence | undefined]>([
    ['no evidence', () => undefined],
    ['evidence of another subject', (_subject, other) => ({ subject: other })],
    ['another reason', subject => ({ subject, reason: 'staff_signout' })],
    ['another audit event', subject => ({ subject, type: 'ai.kilo.uts.browser_sessions.ended' })],
    ['another operation receipt', subject => ({ subject, operation: 'end_browser_sessions' })],
    ['an audit of another operation', subject => ({ subject, mismatchedOperation: true })],
  ])('refuses at commit an issued native code deletion with %s', async (_name, evidenceOf) => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const other = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    expect(await sqlStateOf(() => deleteCode(code, evidenceOf(subject, other)))).toBe('23514');
    expect(await codeExists(owner, code)).toBe(true);
  });

  it('refuses at commit evidence written by an earlier transaction', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await writeEvidence(await db.connect('uts_app_b'), { subject });
    expect(await sqlStateOf(() => deleteCode(code))).toBe('23514');
    expect(await codeExists(owner, code)).toBe(true);
  });

  it.each(['consumed', 'web', 'third_party'] as const)(
    'keeps a %s code despite Apple device-session evidence',
    async kind => {
      const owner = await db.connectAsOwner();
      const subject = await insertAccount(owner);
      const code = await insertCode(owner, subject, kind);
      expect(await sqlStateOf(() => deleteCode(code, { subject }))).toBe('23514');
      expect(await codeExists(owner, code)).toBe(true);
    }
  );
});

describe('app login uts_app_b', () => {
  const login = 'uts_app_b' as 'uts_app_a' | 'uts_app_b';

  it.each([
    ['create a role', 'CREATE ROLE uts_intruder'],
    [
      'change the other app login',
      `ALTER ROLE ${login === 'uts_app_a' ? 'uts_app_b' : 'uts_app_a'} PASSWORD 'other'`,
    ],
    ['change a PAT login', `ALTER ROLE uts_pat_a PASSWORD 'other'`],
    ['grant itself role creation', 'ALTER ROLE CURRENT_USER CREATEROLE'],
    ['grant itself the owner role', 'GRANT uts_owner TO CURRENT_USER'],
    ['grant itself the PAT role', 'GRANT uts_pat TO CURRENT_USER'],
    ['create a table', 'CREATE TABLE uts.intruder (id int)'],
    ['drop a table', 'DROP TABLE uts.accounts'],
    ['alter a table', 'ALTER TABLE uts.accounts ADD COLUMN note text'],
    ['truncate a table', 'TRUNCATE uts.revocations'],
    ['update an audit row', `UPDATE uts.audit_events SET event_type = 'ai.kilo.uts.changed'`],
    ['delete an audit row', 'DELETE FROM uts.audit_events'],
    [
      'set the transaction id of an audit row',
      `INSERT INTO uts.audit_events (txid, event_id, event_type, event)
       VALUES ('1', gen_random_uuid(), 'ai.kilo.uts.test', '{}')`,
    ],
    [
      'backdate an audit row',
      `INSERT INTO uts.audit_events (created_at, event_id, event_type, event)
       VALUES (now() - interval '8 days', gen_random_uuid(), 'ai.kilo.uts.test', '{}')`,
    ],
    ['insert a watermark row', 'INSERT INTO uts.audit_relay_watermarks (shard) VALUES (0)'],
    ['delete a watermark row', 'DELETE FROM uts.audit_relay_watermarks'],
    ['overwrite the watermark time', 'UPDATE uts.audit_relay_watermarks SET updated_at = now()'],
    [
      'call partition maintenance with a chosen time',
      `SELECT uts.audit_partition_maintenance_at(now() + interval '30 days', 7)`,
    ],
    [
      'end transactions with a chosen limit',
      `SELECT * FROM uts.end_long_transactions_after(interval '1 second')`,
    ],
    ['call the PAT lookup', `SELECT * FROM uts.lookup_pat_v2('\\x00')`],
    ['read the migration record', 'SELECT * FROM uts_migrations.applied'],
    ['supply a gate pass creation time', 'INSERT INTO uts.gate_passes (passed_at) VALUES (now())'],
    ['delete a gate pass', 'DELETE FROM uts.gate_passes'],
    [
      'insert a PAT with a caller-chosen id',
      'INSERT INTO uts.personal_access_tokens (id) VALUES (gen_random_uuid())',
    ],
    [
      'insert a bot key with a caller-chosen id',
      'INSERT INTO uts.org_bot_keys (id) VALUES (gen_random_uuid())',
    ],
    ['delete a PAT', 'DELETE FROM uts.personal_access_tokens'],
    ['delete a bot key', 'DELETE FROM uts.org_bot_keys'],
    ['insert a CI trust policy', `INSERT INTO uts.ci_trust_policies (repository_id) VALUES (1)`],
    [
      'insert a pre-revoked third-party consent',
      "INSERT INTO uts.third_party_consents (status) VALUES ('revoked')",
    ],
    [
      'insert an approved device code',
      `INSERT INTO uts.device_codes (status, approved_at) VALUES ('approved', now())`,
    ],
    ['replace the user-code hash', 'UPDATE uts.device_codes SET user_code_hash = user_code_hash'],
    ['detach a bot key from its pass', 'UPDATE uts.org_bot_keys SET gate_pass_id = NULL'],
    ['give a PAT another hash', `UPDATE uts.personal_access_tokens SET token_hash = token_hash`],
    ['extend a PAT', `UPDATE uts.personal_access_tokens SET expires_at = expires_at`],
    ['widen a CI trust policy', `UPDATE uts.ci_trust_policies SET ref_pattern = NULL`],
    ['widen a consent', `UPDATE uts.third_party_consents SET scopes = scopes`],
  ])('cannot %s', async (_name, statement) => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('cannot create blocked clients, change status, or change a client identity directly', async () => {
    const app = await db.connect(login);
    for (const statement of [
      `INSERT INTO uts.third_party_clients (status) VALUES ('blocked')`,
      `UPDATE uts.third_party_clients SET status = 'active' WHERE false`,
      `UPDATE uts.third_party_clients SET client_id = client_id WHERE false`,
    ]) {
      expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it.each([
    [
      'advance the runtime delegation pepper',
      `SELECT uts.advance_runtime_delegation_pepper('development', 1)`,
    ],
  ])('cannot %s', async (_name, statement) => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
