import { Buffer } from 'node:buffer';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { identityStoreOutbox } from '../../src/audit/outbox';
import type { ShardWatermark } from '../../src/audit/relay';
import { auditClientId, writeAuditEvent } from '../../src/audit/write';
import { IdentityStore, IdentityStoreError } from '../../src/db/client';
import { recordBrowserSignIn, recordDeviceSignIn } from '../../src/notices/sign-in';
import { identityStoreNotices, type FinishInput } from '../../src/notices/store';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { feedEntriesOfTransaction, liveFeedEntries } from '../../src/revocation/store';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, insertAudit, sqlStateOf } from './harness';
const accountId = 'oauth/feed-differential';
const noticeId = 'f131d879-db37-46bf-8cf0-0bc136467dda';
const credentialId = '48a2a57a-2db0-4bfc-90ab-6e8fe2ae1369';
const emailAttempt = {
  channel: 'email',
  outcome: 'sent',
  attemptedAt: new Date('2026-01-01Z'),
} as const;

async function isolated<T>(work: (db: TestDatabase) => Promise<T>): Promise<T> {
  const db = await TestDatabase.create();
  try {
    return await work(db);
  } finally {
    await db.drop();
  }
}

async function noticesFixture(db: TestDatabase, legacy: boolean) {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const racer = await db.connect('uts_app_b');
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    accountId,
    'feed-test@example.test',
  ]);
  await owner.query(
    `INSERT INTO uts.notices (id, account_id, kind, details)
    VALUES ($1, $2, 'credential_created', jsonb_build_object('credential', 'pat', 'patId', $3::uuid))`,
    [noticeId, accountId, credentialId]
  );
  await owner.query(`UPDATE uts.notices SET next_attempt_at = now() - interval '1 hour'`);
  const port = identityStoreNotices(new IdentityStore(app));
  const claim = async () => {
    if (!legacy) return (await port.claimDueNotices(1)).map(row => row.noticeId);
    const { rows } = await app.query<{ notice_id: string }>(
      'SELECT * FROM uts.claim_due_notices(1)'
    );
    return rows.map(row => row.notice_id);
  };
  const credentialClaim = async () => {
    if (!legacy) {
      const claim = await port.claimCredentialNotice(accountId, 'pat', credentialId);
      if (!claim) return null;
      return {
        id: claim.noticeId,
        claim: claim.claimId,
        round: claim.round,
        email: claim.recipientEmail,
      };
    }
    const { rows } = await app.query<{
      notice_id: string;
      claim_id: string;
      round: number;
      recipient_email: string;
    }>(`SELECT * FROM uts.claim_credential_notice($1, 'pat', $2)`, [accountId, credentialId]);
    const row = rows[0];
    return (
      row && {
        id: row.notice_id,
        claim: row.claim_id,
        round: row.round,
        email: row.recipient_email,
      }
    );
  };
  const finish = async (input: FinishInput) => {
    if (!legacy) return port.finishNotice(input);
    const { rows } = await app.query<{ outcome: string; delivery: string | null }>(
      'SELECT * FROM uts.finish_notice($1, $2, $3, $4)',
      [input.noticeId, input.claimId, input.planned, JSON.stringify(input.attempts)]
    );
    return rows[0].delivery === null ? { outcome: rows[0].outcome } : rows[0];
  };
  await racer.query('BEGIN');
  await racer.query('SELECT id FROM uts.notices WHERE id = $1 FOR UPDATE', [noticeId]);
  let skipped;
  try {
    skipped = await claim();
    expect(skipped).toEqual([]);
  } finally {
    await racer.query('ROLLBACK');
  }
  expect(
    await sqlStateOf(() =>
      racer.query(
        `UPDATE uts.notices
    SET delivery = 'sending', rounds = 1, claim_id = gen_random_uuid(), claimed_at = now(),
      recipient_email = 'other@example.test' WHERE id = $1`,
        [noticeId]
      )
    )
  ).toBe('23514');
  const claimed = await credentialClaim();
  expect(claimed).toMatchObject({ id: noticeId, round: 1, email: 'feed-test@example.test' });
  if (!claimed) throw new Error('fixture notice not claimed');
  expect(await claim()).toEqual([]);
  const input = {
    noticeId,
    claimId: claimed.claim,
    planned: ['email'] as const,
    attempts: [emailAttempt],
  };
  const finished = await finish(input);
  const replay = await finish(input);
  expect(
    await sqlStateOf(() =>
      racer.query(
        `UPDATE uts.notices
    SET delivery = 'pending', delivered_at = NULL, recipient_email = 'feed-test@example.test'
    WHERE id = $1`,
        [noticeId]
      )
    )
  ).toBe('23514');
  const notices = await owner.query(`SELECT id, account_id, kind, details, delivery, rounds,
    claim_id, claimed_at, recipient_email, old_email, failed_at, read_at,
    delivered_at >= created_at AS delivered_after_creation FROM uts.notices ORDER BY id`);
  const attempts = await owner.query(
    'SELECT * FROM uts.notice_attempts ORDER BY notice_id, round, position'
  );
  expect(finished).toEqual({ outcome: 'finished', delivery: 'delivered' });
  expect(replay).toEqual({ outcome: 'stale_claim' });
  expect(notices.rows).toHaveLength(1);
  expect(attempts.rows).toHaveLength(1);
  return { skipped, finished, replay, notices: notices.rows, attempts: attempts.rows };
}

it('matches legacy notice claims while locked, after release, and on finish replay', async () => {
  const baseline = () => isolated(db => noticesFixture(db, true));
  const expected = await baseline();
  expect(await baseline()).toEqual(expected);
  expect(await isolated(db => noticesFixture(db, false))).toEqual(expected);
}, 15_000);

const ADVANCE = 'SELECT uts.advance_audit_watermark(0::smallint, $1, $2::xid8, $3, $4) AS advanced';

function advance(client: pg.Client, legacy: boolean) {
  const port = identityStoreOutbox(new IdentityStore(client));
  return async (from: bigint, target: ShardWatermark) => {
    try {
      if (!legacy) return await port.advance(0, from, target);
      const { rows } = await client.query<{ advanced: boolean }>(
        ADVANCE,
        [from, target.txid, target.id, target.seq].map(String)
      );
      return rows[0].advanced;
    } catch (error) {
      if (error instanceof IdentityStoreError && error.sqlState === '22023') return 'invalid';
      if (legacy && error instanceof Error && 'code' in error && error.code === '22023')
        return 'invalid';
      throw error;
    }
  };
}

async function watermarksFixture(db: TestDatabase, firstLegacy: boolean, secondLegacy: boolean) {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const peer = await db.connect('uts_app_b');
  const older = await db.connect('uts_app_a');
  const first = advance(app, firstLegacy);
  const second = advance(peer, secondLegacy);
  await owner.query('SELECT uts.maintain_audit_partitions()');
  await older.query('BEGIN');
  let one = await insertAudit(older);
  while (one.shard !== 0) one = await insertAudit(older);
  let two = await insertAudit(app);
  while (two.shard !== 0) two = await insertAudit(app);
  const early = await first(0n, { ...two, seq: 1n });
  expect(early).toBe('invalid');
  const bypass = () =>
    app.query(
      `UPDATE uts.audit_relay_watermarks
    SET last_seq = 1, last_txid = $1::xid8, last_id = $2 WHERE shard = 0`,
      [String(two.txid), String(two.id)]
    );
  expect(await sqlStateOf(bypass)).toBe('22023');
  await older.query('COMMIT');
  // The horizon is shared across test databases. Use the same bound as the audit relay fixtures.
  await vi.waitFor(
    async () => {
      const { rows } = await app.query<{ final: boolean }>(
        'SELECT $1::xid8 < pg_snapshot_xmin(pg_current_snapshot()) AS final',
        [String(two.txid)]
      );
      expect(rows[0].final).toBe(true);
    },
    { timeout: 30_000, interval: 100 }
  );
  const skipped = await first(0n, { ...two, seq: 1n });
  expect(skipped).toBe('invalid');
  const directInvalid = await sqlStateOf(bypass);
  expect(directInvalid).toBe('22023');

  const port = identityStoreOutbox(new IdentityStore(app));
  const read = await port.read(0, 100);
  expect(read.status).toBe('rows');
  if (read.status !== 'rows') throw new Error('fixture did not produce relay rows');
  expect(read.rows.map(row => [row.txid, row.id])).toEqual([
    [one.txid, one.id],
    [two.txid, two.id],
  ]);

  const pid = async (client: pg.Client) =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  async function awaitLock(processId: number) {
    await vi.waitFor(
      async () => {
        const { rows } = await owner.query<{ blocked: boolean }>(
          'SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked',
          [processId]
        );
        expect(rows[0].blocked).toBe(true);
      },
      { timeout: 600, interval: 5 }
    );
  }
  const pids = await Promise.all([pid(app), pid(peer)]);
  await owner.query('BEGIN');
  const attempts: Promise<boolean | string>[] = [];
  try {
    await owner.query('SELECT shard FROM uts.audit_relay_watermarks WHERE shard = 0 FOR UPDATE');
    attempts.push(first(0n, { ...two, seq: 2n }));
    await awaitLock(pids[0]);
    attempts.push(second(0n, { ...two, seq: 2n }));
    await awaitLock(pids[1]);
  } finally {
    await owner.query('ROLLBACK');
  }
  const results = await Promise.all(attempts);
  expect(results).toEqual([true, false]);
  const { rows } = await owner.query<{ last_seq: bigint; target: boolean; rows: number }>(
    `
    SELECT last_seq, (last_txid, last_id) = ($1::xid8, $2::bigint) AS target,
      (SELECT count(*)::int FROM uts.audit_events WHERE shard = 0) AS rows
    FROM uts.audit_relay_watermarks WHERE shard = 0`,
    [String(two.txid), String(two.id)]
  );
  expect(rows).toEqual([{ last_seq: 2n, target: true, rows: 2 }]);
  expect(await port.read(0, 100)).toEqual({ status: 'empty' });
  return { early, skipped, directInvalid, results, watermark: rows[0] };
}

it('numbers every final audit row once under old, new and mixed watermark races', async () => {
  const capture = (firstLegacy: boolean, secondLegacy: boolean) =>
    isolated(db => watermarksFixture(db, firstLegacy, secondLegacy));
  const expected = await capture(true, true);
  expect(await capture(true, true)).toEqual(expected);
  expect(await capture(false, false)).toEqual(expected);
  expect(await capture(true, false)).toEqual(expected);
  expect(await capture(false, true)).toEqual(expected);
}, 60_000);

it('matches audit envelope, transaction time, default provenance and byte-bound client label', () =>
  isolated(async db => {
    const owner = await db.connectAsOwner();
    await owner.query('SELECT uts.maintain_audit_partitions()');
    const app = new IdentityStore(await db.connect('uts_app_a'));
    const input = {
      environment: 'development',
      type: 'ai.kilo.uts.token.minted',
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      accountId,
      attributes: { tokenRef: 'fixture', omit: null },
    };
    const prefix = [input.environment, input.type, input.classUid, input.activityId];
    async function audit(id: string) {
      const { rows } = await owner.query(
        `SELECT event - 'id' - 'time' AS event, event_type, account_id,
        event->>'id' = event_id::text AS identity_match, shard = id % 8 AS shard_match,
        event->>'time' = to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS time_match,
        txid > '0'::xid8 AS has_txid FROM uts.audit_events WHERE event_id = $1`,
        [id]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        identity_match: true,
        shard_match: true,
        time_match: true,
        has_txid: true,
      });
      return rows[0];
    }
    for (const actor of [
      undefined,
      { kind: 'system', id: 'uts' },
      { kind: 'workload', id: 'notice-fixture' },
    ] as const) {
      const { rows } = await (actor?.kind === 'system'
        ? owner.query<{ id: string }>(
            'SELECT uts.write_system_audit_event($1, $2, $3, $4, $5, $6) AS id',
            [...prefix, accountId, input.attributes]
          )
        : actor?.kind === 'workload'
          ? owner.query<{ id: string }>(
              'SELECT uts.write_workload_audit_event($1, $2, $3, $4, $5, $6, $7) AS id',
              [...prefix, accountId, actor.id, input.attributes]
            )
          : owner.query<{ id: string }>(
              'SELECT uts.write_audit_event($1, $2, $3, $4, $5, NULL, $6, $7) AS id',
              [...prefix, input.outcome, accountId, input.attributes]
            ));
      const newId = await app.transaction(tx => writeAuditEvent(tx, { ...input, actor }));
      expect(await audit(newId)).toEqual(await audit(rows[0].id));
    }
    for (const id of ['a'.repeat(512), 'é'.repeat(257)]) {
      const { rows } = await owner.query<{ label: string }>(
        'SELECT uts.audit_client_id($1) AS label',
        [id]
      );
      expect(await auditClientId(id)).toBe(rows[0].label);
    }
  }));

it('matches the ordered per-transaction feed and tenant-scoped live credential reads', () =>
  isolated(async db => {
    const owner = await db.connectAsOwner();
    await owner.query(`BEGIN;
      ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp;
      INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
      VALUES ('pat', 'fixture-expired', now() - interval '20 minutes', now() - interval '5 minutes');
      ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp;
      COMMIT`);
    const app = new IdentityStore(await db.connect('uts_app_a'));
    await app.transaction(async tx => {
      await tx.execute(sql`INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
        VALUES ('pat', 'fixture-own', now() + interval '15 minutes'),
          ('pat', 'fixture-other', now() + interval '15 minutes')`);
      const legacy = await tx.execute(sql`SELECT uts.feed_entries_of_statement() AS entries`);
      const now = StatementFeedEntriesSchema.parse(legacy.rows[0].entries);
      expect(now.map(row => row.id)).toEqual(['fixture-own', 'fixture-other']);
      expect(await feedEntriesOfTransaction(tx)).toEqual(now);
    });
    for (const id of ['fixture-own', 'fixture-missing', 'fixture-expired']) {
      const { rows } = await owner.query<{ entries: unknown }>(
        `SELECT uts.live_feed_entries('pat', $1::text) AS entries`,
        [id]
      );
      const expected = StatementFeedEntriesSchema.parse(rows[0].entries);
      expect(expected.map(entry => entry.id)).toEqual(id === 'fixture-own' ? [id] : []);
      expect(await app.drizzle(tx => liveFeedEntries(tx, 'pat', id))).toEqual(expected);
    }
    const ids = [
      'fixture-other',
      'fixture-expired',
      'fixture-own',
      'fixture-missing',
      'fixture-own',
    ];
    const { rows } = await owner.query<{ entries: unknown }>(
      `SELECT uts.live_feed_entries('pat', $1::text[]) AS entries`,
      [ids]
    );
    const expected = StatementFeedEntriesSchema.parse(rows[0].entries);
    expect(expected.map(entry => entry.id)).toEqual(['fixture-own', 'fixture-other']);
    expect(await app.drizzle(tx => liveFeedEntries(tx, 'pat', ids))).toEqual(expected);
    expect(await app.drizzle(tx => liveFeedEntries(tx, 'pat', []))).toEqual([]);
  }));

it('matches sign-in history, new-network notices and bounded retention against the legacy DB routines', async () => {
  const capture = (legacy: boolean) =>
    isolated(async db => {
      const owner = await db.connectAsOwner();
      await owner.query(
        `INSERT INTO uts.accounts (id, primary_email) VALUES ($1, 'feed@example.test')`,
        [accountId]
      );
      await owner.query('GRANT INSERT (device_key_hash) ON uts.browser_sessions TO uts_app');
      const app = await db.connect('uts_app_a');
      const store = new IdentityStore(app);
      // The cutover keeps the legacy triggers on owner writes only.
      const sessionWriter = legacy ? new IdentityStore(owner) : store;
      const browser = {
        accountId,
        tokenHash: Buffer.alloc(32, 1),
        deviceKeyHash: Buffer.alloc(32, 2),
        amr: ['oauth' as const],
        userAgent: '🧪'.repeat(130),
        clientIp: '198.51.100.12',
        asn: null,
        country: null,
        city: null,
      };
      await sessionWriter.transaction(async tx => {
        const {
          rows: [{ id }],
        } = await tx.execute<{ id: string }>(sql`
        INSERT INTO uts.browser_sessions (account_id, token_hash, device_key_hash, amr, user_agent,
          client_ip, auth_time, idle_expires_at, expires_at)
        VALUES (${accountId}, ${browser.tokenHash}, ${browser.deviceKeyHash}, '{oauth}',
          ${browser.userAgent}, ${browser.clientIp}, now(), now() + interval '1 hour',
          now() + interval '1 day') RETURNING id
      `);
        if (!legacy) {
          await recordBrowserSignIn(tx, { ...browser, id });
          await writeAuditEvent(tx, {
            environment: 'development',
            type: 'ai.kilo.uts.session.created',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId,
            attributes: { method: 'oauth', sessionKind: 'browser', sessionId: id },
          });
        }
      });
      await sessionWriter.transaction(async tx => {
        const {
          rows: [{ id }],
        } = await tx.execute<{ id: string }>(sql`
        INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform,
          auth_time, amr, client_ip)
        VALUES (${accountId}, 'desktop', 'fixture CLI', 'linux', now(), '{passkey}', '2001:db8:1::2')
        RETURNING id
      `);
        const dpopJkt = Buffer.alloc(32, 3);
        const {
          rows: [grant],
        } = await tx.execute<{ id: string }>(sql`
        INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
          token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
        VALUES (${accountId}, ${id}, 'kilo-cli', 'desktop', ${Buffer.alloc(32, 4)}, ${dpopJkt},
          '{gateway:models.read}', now() + interval '1 hour', now() + interval '1 day') RETURNING id
      `);
        if (!legacy) {
          await recordDeviceSignIn(tx, {
            accountId,
            deviceSessionId: id,
            dpopJkt,
            parentGrantId: null,
          });
          await writeAuditEvent(tx, {
            environment: 'development',
            type: 'ai.kilo.uts.grant.created',
            classUid: 3002,
            activityId: 1,
            outcome: 'success',
            accountId,
            attributes: {
              grantId: grant.id,
              grantType: 'authorization_code',
              clientKind: 'first_party',
            },
          });
        }
      });
      await app.query('BEGIN');
      try {
        await app.query(
          `INSERT INTO uts.known_networks (account_id, network_key, first_seen_at, last_seen_at)
           VALUES ($1, 'net:203.0.113.0/24', now(), now())`,
          [accountId]
        );
        await app.query(
          `INSERT INTO uts.sign_ins (account_id, session_kind, amr, client_ip, new_device, new_network)
           VALUES ($1, 'browser', '{oauth}', '203.0.113.9', true, true)`,
          [accountId]
        );
        await expect(
          app.query('SET CONSTRAINTS uts.sign_ins_guard_new_notice IMMEDIATE')
        ).rejects.toMatchObject({ constraint: 'sign_ins_guard_new_notice' });
      } finally {
        await app.query('ROLLBACK');
      }
      for (const name of ['known_devices', 'known_networks', 'notices', 'sign_ins']) {
        expect(await sqlStateOf(() => app.query(`DELETE FROM uts.${name}`))).toBe('23514');
      }
      const history = await owner.query(`SELECT session_kind, amr, device_label, platform,
      client_ip, new_device, new_network, notice_id IS NOT NULL AS notified
      FROM uts.sign_ins ORDER BY signed_in_at`);
      const networks = await owner.query(`SELECT network_key, first_seen_at = last_seen_at AS first
      FROM uts.known_networks ORDER BY network_key`);
      const devices = await owner.query(`SELECT count(*)::int AS count,
      bool_and(first_seen_at = last_seen_at) AS first FROM uts.known_devices`);
      const notices = await owner.query(`SELECT kind, details, delivery FROM uts.notices`);
      expect(history.rows).toHaveLength(2);
      expect(networks.rows.map(row => row.network_key)).toEqual([
        'net:198.51.100.0/24',
        'net:2001:db8:1::/48',
      ]);
      expect(devices.rows).toEqual([{ count: 2, first: true }]);
      expect(notices.rows).toHaveLength(1);
      expect(history.rows.map(row => row.notified)).toEqual([false, true]);
      await owner.query(`UPDATE uts.known_devices SET first_seen_at = now() - interval '91 days',
        last_seen_at = now() - interval '91 days';
      UPDATE uts.known_networks SET first_seen_at = now() - interval '91 days',
        last_seen_at = now() - interval '91 days' WHERE network_key = 'net:2001:db8:1::/48';
      UPDATE uts.notices SET created_at = now() - interval '401 days', delivery = 'delivered',
        delivered_at = now(), recipient_email = NULL;
      INSERT INTO uts.notice_attempts (notice_id, round, position, channel, outcome, attempted_at)
        SELECT id, 1, 1, 'email', 'sent', now() FROM uts.notices`);
      const retention = legacy
        ? (await app.query('SELECT * FROM uts.maintain_notice_rows(1)')).rows
        : await identityStoreNotices(store).maintainNoticeRows(1);
      expect(retention).toEqual([
        { kind: 'known_devices', deleted: 1 },
        { kind: 'known_networks', deleted: 1 },
        { kind: 'notices', deleted: 1 },
      ]);
      const { rows: remaining } = await owner.query(`SELECT
      (SELECT count(*)::int FROM uts.known_devices) AS devices,
      (SELECT array_agg(network_key) FROM uts.known_networks) AS networks,
      (SELECT count(*)::int FROM uts.notices) AS notices,
      (SELECT count(*)::int FROM uts.notice_attempts) AS attempts,
      (SELECT count(*)::int FROM uts.sign_ins WHERE notice_id IS NOT NULL) AS links`);
      expect(remaining).toEqual([
        { devices: 1, networks: ['net:198.51.100.0/24'], notices: 0, attempts: 0, links: 0 },
      ]);
      return {
        history: history.rows,
        networks: networks.rows,
        devices: devices.rows,
        notices: notices.rows,
        retention,
        remaining,
      };
    });
  const expected = await capture(true);
  expect(await capture(true)).toEqual(expected);
  expect(await capture(false)).toEqual(expected);
});

it('keeps live revocations monotonic and requires a covering unblock before shortening a block', () =>
  isolated(async db => {
    const owner = await db.connectAsOwner();
    await owner.query(
      `INSERT INTO uts.accounts (id, primary_email) VALUES ($1, 'feed@example.test')`,
      [accountId]
    );
    const app = await db.connect('uts_app_a');
    await app.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
      VALUES ('subject', $1, now(), now() + interval '1 hour'),
        ('blocked_account', $1, NULL, now() + interval '1 hour')`,
      [accountId]
    );
    expect(await sqlStateOf(() => app.query('DELETE FROM uts.revocations'))).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query(`UPDATE uts.revocations
      SET revoked_before = revoked_before - interval '1 minute' WHERE kind = 'subject'`)
      )
    ).toBe('23514');
    const shorten = sql`UPDATE uts.revocations SET feed_expires_at = now() + interval '10 minutes'
      WHERE kind = 'blocked_account' AND subject_id = ${accountId}`;
    await expect(
      new IdentityStore(app).transaction(tx => tx.execute(shorten))
    ).rejects.toMatchObject({ sqlState: '23514' });
    await expect(
      new IdentityStore(app).transaction(async tx => {
        await tx.execute(sql`INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
          VALUES ('unblocked_account', ${accountId}, now() + interval '20 minutes')`);
        await tx.execute(shorten);
      })
    ).rejects.toMatchObject({ sqlState: '23514' });
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() - interval '61 seconds' WHERE id = $1",
      [accountId]
    );
    const result = await identityStoreSubjects(new IdentityStore(app)).applyOperation({
      environment: 'development',
      workload: 'web',
      operation: 'unblock',
      operationId: 'c35fe7f3-d5db-4a21-983f-01054f960add',
      actor: 'system:test',
      reason: 'access_unblock',
      sourceVersion: 1,
      subject: accountId,
    });
    if (result.outcome !== 'applied') throw new Error('expected authority unblock');
    const entries = result.feedEntries.toSorted((a, b) => a.kind.localeCompare(b.kind));
    expect(entries.map(entry => entry.kind)).toEqual(['blocked_account', 'unblocked_account']);
    expect(entries[1].expiresAt - entries[0].expiresAt).toBe(600_000);
  }));
