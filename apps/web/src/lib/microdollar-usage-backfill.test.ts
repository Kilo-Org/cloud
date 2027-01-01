import { randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';
import { beforeEach, describe, expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { deleteUsageRows, mirrorInsertedUsage } from '@kilocode/db/microdollar-usage-v2';
import {
  bouncer_usage_event_outbox,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  microdollar_usage_v2,
  microdollar_usage_v2_backfill,
  organizations,
  usage_hourly_late_arrivals,
  usage_model,
} from '@kilocode/db/schema';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { KNOWN_READ_REPLICA_NAMES } from '@kilocode/web-shared/lib/read-replicas';
import { backfillUsageBatch, runUsageBackfill } from '@/lib/microdollar-usage-backfill';
import { ingestSafety } from '@/lib/usage-backfill-ingest';
import { populateSalesDemoUsage } from '@/lib/organizations/sales-demo-usage';
import { collectReplicationHealth, type ReplicationHealthReport } from '@/lib/replication-health';
import { backfillEstimate, createBackfillTelemetry } from '@/lib/usage-backfill-telemetry';
import { RUN_BUDGET_MS } from '@/lib/usage-backfill-pacing';

jest.mock('@/lib/replication-health', () => ({ collectReplicationHealth: jest.fn() }));
jest.mock('@/lib/usage-backfill-ingest');
jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  grantEntityCreditForCategory: jest.fn(async () => ({ success: true, message: 'ok' })),
}));

const start = '2025-03-01T00:00:00Z';
const end = '2025-03-02T00:00:00Z';
const measures = {
  cost: 4_000_000_001,
  input_tokens: 101,
  output_tokens: 27,
  cache_write_tokens: 11,
  cache_hit_tokens: 37,
  has_error: true,
};

// Insert legacy-only fixtures to represent rows predating the dual writer.
function usage() {
  return { id: randomUUID(), created_at: start, kilo_user_id: 'missing', ...measures };
}

async function runFinalBatch(scanned: number, inserted = scanned) {
  expect(await backfillUsageBatch(db)).toMatchObject({ status: 'complete', scanned, inserted });
}

describe('backfillUsageBatch', () => {
  beforeEach(async () => {
    jest
      .mocked(ingestSafety)
      .mockReset()
      .mockResolvedValue({ stop: null, expiresAt: Date.now() + 90_000 });
    await cleanupDbForTest();
    await db.insert(microdollar_usage_v2_backfill).values({ end_at: end });
  });

  test('operator activation covers the entire reset day, excluding the next UTC midnight', async () => {
    await db
      .delete(microdollar_usage_v2_backfill)
      .where(eq(microdollar_usage_v2_backfill.singleton, true));
    const result = await db.execute(sql`
      INSERT INTO microdollar_usage_v2_backfill DEFAULT VALUES
      RETURNING end_at = '2026-12-23T00:00:00Z'::timestamptz AS correct_cutoff
    `);
    expect(result.rows).toEqual([{ correct_cutoff: true }]);
  });

  test('stays idle before operator activation and after completion, then extends from the exclusive end', async () => {
    const checkpoint = eq(microdollar_usage_v2_backfill.singleton, true);
    await db.delete(microdollar_usage_v2_backfill).where(checkpoint);
    await db.insert(microdollar_usage).values([usage(), { ...usage(), created_at: end }]);
    expect(await runUsageBackfill(db)).toEqual({ status: 'unconfigured' });
    expect(await db.select().from(microdollar_usage_v2)).toHaveLength(0);
    await db.insert(microdollar_usage_v2_backfill).values({ end_at: end });
    await runFinalBatch(1);
    expect(await runUsageBackfill(db)).toEqual({ status: 'complete' });
    await db
      .update(microdollar_usage_v2_backfill)
      .set({
        end_at: '2025-03-03T00:00:00Z',
        last_started_at: null,
      })
      .where(checkpoint);
    await runFinalBatch(1);
    expect(await db.select().from(microdollar_usage_v2)).toHaveLength(2);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 2, inserted: 2 },
    ]);
  });

  test('joins metadata by id alone and normalizes bounded dictionary keys without changing the source', async () => {
    const model = '🌍'.repeat(256);
    const provider = 'p'.repeat(256);
    const project = 'j'.repeat(256);
    const session = '🪐'.repeat(500);
    const machine = 'm'.repeat(500);
    const full = {
      ...usage(),
      model: `${model}1`,
      requested_model: `${model}2`,
      provider: `${provider}1`,
      inference_provider: 'inference',
      project_id: `${project}1`,
      cache_discount: 99,
    };
    const nearby = { ...usage(), requested_model: model };
    const empty = usage();
    const bare = usage();
    const details = {
      client_request_id: 'request',
      status_code: 429,
      mode_id: 73,
      picked_model_id: 17,
      routing_outcome: 2,
      market_cost: 123,
      non_inference_cost: 10,
      streamed: false,
      is_user_byok: true,
      latency: 2.5,
    };
    await db.insert(microdollar_usage).values([full, nearby, empty, bare]);
    await db.insert(microdollar_usage_metadata).values([
      {
        ...details,
        id: full.id,
        created_at: end,
        session_id: `${session}1`,
        parent_session_id: `${session}2`,
        machine_id: `${machine}1`,
        routing_candidate_count: 3,
      },
      { id: nearby.id, created_at: start, parent_session_id: session, status_code: 200 },
      {
        id: empty.id,
        created_at: null,
        status_code: 201,
        session_id: '',
        parent_session_id: '',
        machine_id: '',
      },
      { id: randomUUID(), created_at: start, session_id: 'orphan' },
    ]);
    const source = () => db.select().from(microdollar_usage).orderBy(microdollar_usage.id);
    const metadata = () =>
      db.select().from(microdollar_usage_metadata).orderBy(microdollar_usage_metadata.id);
    const originals = await source();
    const originalMetadata = await metadata();

    // Different timestamp, null timestamp and missing metadata each need an ID probe.
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'complete',
      scanned: 4,
      inserted: 4,
      metadata_fallbacks: 3,
      total_scanned: 4,
      total_inserted: 4,
    });
    const rows = await db.select().from(microdollar_usage_v2);
    expect(rows).toHaveLength(4);
    const copied = rows.find(row => row.id === full.id);
    expect(copied).toMatchObject({ ...measures, ...details });
    expect(rows.find(row => row.id === nearby.id)).toMatchObject({
      status_code: 200,
      model_id: null,
      requested_model_id: copied?.model_id,
      session_numeric_id: null,
      parent_session_numeric_id: copied?.session_numeric_id,
    });
    for (const [id, status_code] of [
      [empty.id, 201],
      [bare.id, null],
    ] as const) {
      expect(rows.find(row => row.id === id)).toMatchObject({
        ...measures,
        status_code,
        model_id: null,
        provider_id: null,
        project_id: null,
        session_numeric_id: null,
        parent_session_numeric_id: null,
        machine_numeric_id: null,
      });
    }
    const keys = await db.execute(sql`
      SELECT m.usage_model AS model, p.usage_provider AS provider, i.usage_provider AS inference,
             j.usage_project AS project, s.session_id AS session, d.machine_id AS machine
      FROM microdollar_usage_v2 v
      JOIN microdollar_usage u USING (id, created_at)
      JOIN usage_model m ON m.usage_model_id = v.model_id AND v.model_id = v.requested_model_id
      JOIN usage_provider p ON p.usage_provider_id = v.provider_id
      JOIN usage_provider i ON i.usage_provider_id = v.inference_provider_id
      JOIN usage_project j ON j.usage_project_id = v.project_id
      JOIN usage_session s ON s.session_numeric_id = v.session_numeric_id
        AND v.session_numeric_id = v.parent_session_numeric_id
      JOIN usage_machine d ON d.machine_numeric_id = v.machine_numeric_id
      WHERE v.id = ${full.id}
    `);
    expect(keys.rows).toEqual([
      { model, provider, inference: 'inference', project, session, machine },
    ]);
    expect(await source()).toEqual(originals);
    expect(await metadata()).toEqual(originalMetadata);
  });

  test('retains only live accounts and exact organization bots without repeating billing or delivery', async () => {
    const [org, otherOrg, deletedOrg] = await db
      .insert(organizations)
      .values([
        { name: 'Live', microdollars_used: 123 },
        { name: 'Other' },
        { name: 'Deleted', deleted_at: end },
      ])
      .returning();
    const user = await insertTestUser({ id: 'oauth/live', microdollars_used: 456 });
    const deleted = await insertTestUser({ blocked_reason: createSoftDeletedBlockedReason() });
    const deleting = await insertTestUser({
      blocked_reason: createDeletionInProgressBlockedReason(),
    });
    const anon = await insertTestUser({ id: 'anon:shadow' });
    const bot = await insertTestUser({ id: `org-bot-key:${org.id}` });
    const otherBot = await insertTestUser({ id: `org-bot-key:${otherOrg.id}` });
    const malformedBot = await insertTestUser({ id: `${bot.id}:suffix` });
    // Even if the anonymous or bot id exists as a user, never attribute it to that person.
    const cases = [
      [user.id, null, user.user_numeric_id, null],
      [user.id, org.id, user.user_numeric_id, org.organization_numeric_id],
      [user.id, deletedOrg.id, null, null],
      [user.id, randomUUID(), null, null],
      ['missing', org.id, null, null],
      [deleted.id, org.id, null, null],
      [deleting.id, org.id, null, null],
      [anon.id, org.id, null, null],
      [bot.id, org.id, null, org.organization_numeric_id],
      [otherBot.id, otherOrg.id, null, otherOrg.organization_numeric_id],
      [bot.id, null, null, null],
      [malformedBot.id, org.id, null, null],
      [otherBot.id, org.id, null, null],
      [`org-bot-key:${deletedOrg.id}`, deletedOrg.id, null, null],
    ] as const;
    const inputs = cases.map(([kilo_user_id, organization_id]) => ({
      ...usage(),
      kilo_user_id,
      organization_id,
    }));
    await db.insert(microdollar_usage).values(inputs);
    await runFinalBatch(cases.length);
    const rows = await db.select().from(microdollar_usage_v2);
    for (const [index, [, , user_numeric_id, organization_numeric_id]] of cases.entries()) {
      expect(rows.find(row => row.id === inputs[index].id)).toMatchObject({
        user_numeric_id,
        organization_numeric_id,
      });
    }
    expect(await db.select().from(kilocode_users).where(eq(kilocode_users.id, user.id))).toEqual([
      user,
    ]);
    expect(await db.select().from(organizations).where(eq(organizations.id, org.id))).toEqual([
      org,
    ]);
    expect(await db.select().from(usage_hourly_late_arrivals)).toEqual([]);
    expect(await db.select().from(bouncer_usage_event_outbox)).toEqual([]);
  });

  test('resumes inside a microsecond tie, crosses an empty gap and stops at the exclusive end', async () => {
    const tied = '2025-03-01T00:00:00.123456Z';
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${tied}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 501) n
    `);
    await db.insert(microdollar_usage).values([
      { ...usage(), created_at: '2025-02-28T23:59:59.999999Z' },
      {
        ...usage(),
        created_at: '2025-03-01T00:00:00.123457Z',
        id: '00000000-0000-0000-0000-000000000000',
      },
      { ...usage(), created_at: '2025-03-01T23:59:59.999999Z' },
      { ...usage(), created_at: end },
    ]);
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'copied',
      scanned: 500,
      inserted: 500,
    });
    const checkpoint = await db.execute(sql`
      SELECT cursor_at = ${tied}::timestamptz AND cursor_id = (
        SELECT id FROM microdollar_usage WHERE created_at = ${tied} ORDER BY id OFFSET 499 LIMIT 1
      ) AS exact FROM microdollar_usage_v2_backfill
    `);
    expect(checkpoint.rows).toEqual([{ exact: true }]);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = NULL`);
    await runFinalBatch(3);
    const result = await db.execute(sql`
      SELECT scanned::int, inserted::int, cursor_at = end_at AS finished,
        (SELECT count(*)::int FROM microdollar_usage_v2) AS total,
        (SELECT count(*)::int FROM microdollar_usage_v2 JOIN microdollar_usage USING (id, created_at)
         WHERE created_at >= ${start} AND created_at < ${end}) AS matched
      FROM microdollar_usage_v2_backfill
    `);
    expect(result.rows).toEqual([
      { scanned: 503, inserted: 503, finished: true, total: 503, matched: 503 },
    ]);
  });

  test('resizes pages across a timestamp tie and enforces the saved interval across runs', async () => {
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${start}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 5251) n
    `);
    // Fill the entire page with a mix of nearby metadata and ID-only matches.
    await db.execute(sql`
      INSERT INTO microdollar_usage_metadata (id, created_at, client_request_id)
      SELECT id, CASE WHEN cost % 2 = 0 THEN created_at END, id::text FROM microdollar_usage
    `);
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET batch_rows = 250, interval_ms = 10000`
    );
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'copied',
      scanned: 250,
      inserted: 250,
    });
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = now() - interval '6 seconds'`
    );
    expect(await backfillUsageBatch(db)).toMatchObject({ status: 'throttled' });
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET batch_rows = 5000, interval_ms = 500`
    );
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'copied',
      scanned: 5000,
      inserted: 5000,
    });
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = NULL`);
    await runFinalBatch(1);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 5251, inserted: 5251, cursor_id: null },
    ]);
    const mismatches = await db.execute(sql`
      SELECT FROM microdollar_usage_v2 WHERE client_request_id IS DISTINCT FROM id::text
    `);
    expect(mismatches.rowCount).toBe(0);
  });

  test('resets the UUID cursor on a partial final batch before the window is extended', async () => {
    const checkpoint = eq(microdollar_usage_v2_backfill.singleton, true);
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${start}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 502) n
    `);
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'copied',
      scanned: 500,
      inserted: 500,
    });
    const afterFullBatch = await db.execute(sql`
      SELECT cursor_id IS NOT NULL AS has_cursor FROM microdollar_usage_v2_backfill
    `);
    expect(afterFullBatch.rows).toEqual([{ has_cursor: true }]);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = NULL`);
    await runFinalBatch(2);
    const afterCompletion = await db.execute(sql`
      SELECT cursor_id IS NULL AS reset, cursor_at = end_at AS finished
      FROM microdollar_usage_v2_backfill
    `);
    expect(afterCompletion.rows).toEqual([{ reset: true, finished: true }]);
    await db.insert(microdollar_usage).values({
      ...usage(),
      id: '00000000-0000-0000-0000-000000000000',
      created_at: end,
    });
    await db
      .update(microdollar_usage_v2_backfill)
      .set({ end_at: '2025-03-03T00:00:00Z', last_started_at: null })
      .where(checkpoint);
    await runFinalBatch(1);
    const boundary = await db.execute(sql`
      SELECT count(*)::int AS copied FROM microdollar_usage_v2
      WHERE id = '00000000-0000-0000-0000-000000000000' AND created_at = ${end}::timestamptz
    `);
    expect(boundary.rows).toEqual([{ copied: 1 }]);
  });

  test('resets the UUID cursor on an empty final batch before the window is extended', async () => {
    const checkpoint = eq(microdollar_usage_v2_backfill.singleton, true);
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${start}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 500) n
    `);
    expect(await backfillUsageBatch(db)).toMatchObject({
      status: 'copied',
      scanned: 500,
      inserted: 500,
    });
    const afterFullBatch = await db.execute(sql`
      SELECT cursor_id IS NOT NULL AS has_cursor FROM microdollar_usage_v2_backfill
    `);
    expect(afterFullBatch.rows).toEqual([{ has_cursor: true }]);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = NULL`);
    await runFinalBatch(0, 0);
    const afterCompletion = await db.execute(sql`
      SELECT cursor_id IS NULL AS reset, cursor_at = end_at AS finished
      FROM microdollar_usage_v2_backfill
    `);
    expect(afterCompletion.rows).toEqual([{ reset: true, finished: true }]);
    await db.insert(microdollar_usage).values({
      ...usage(),
      id: '00000000-0000-0000-0000-000000000000',
      created_at: end,
    });
    await db
      .update(microdollar_usage_v2_backfill)
      .set({ end_at: '2025-03-03T00:00:00Z', last_started_at: null })
      .where(checkpoint);
    await runFinalBatch(1);
    const boundary = await db.execute(sql`
      SELECT count(*)::int AS copied FROM microdollar_usage_v2
      WHERE id = '00000000-0000-0000-0000-000000000000' AND created_at = ${end}::timestamptz
    `);
    expect(boundary.rows).toEqual([{ copied: 1 }]);
  });

  test('preserves overlapping dual writes and fills a delayed legacy row on replay', async () => {
    const user = await insertTestUser();
    const existing = { ...usage(), kilo_user_id: user.id, model: 'shared' };
    const live = { ...usage(), model: 'shared' };
    await db.transaction(async tx => {
      await tx.insert(microdollar_usage).values(existing);
      await mirrorInsertedUsage(tx, [existing.id]);
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, user.id));
    await db.insert(microdollar_usage).values({ ...usage(), model: 'shared' });
    const sequence = () => db.execute(sql`SELECT last_value FROM usage_model_usage_model_id_seq`);
    const initial = await sequence();
    await db.transaction(async tx => {
      await tx.insert(microdollar_usage).values(live);
      await mirrorInsertedUsage(tx, [live.id]);
      // A second connection passes this timestamp before the live transaction commits.
      await runFinalBatch(2, 1);
    });
    const delayed = { ...usage(), model: 'shared' };
    await db.insert(microdollar_usage).values(delayed);
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET cursor_at = ${start}, cursor_id = NULL, last_started_at = NULL`
    );
    await runFinalBatch(4, 1);
    const rows = await db.select().from(microdollar_usage_v2);
    expect(rows).toHaveLength(4);
    expect(rows.find(row => row.id === existing.id)?.user_numeric_id).toBe(user.user_numeric_id);
    expect(rows.map(row => row.id)).toEqual(expect.arrayContaining([live.id, delayed.id]));
    const [model] = await db.select().from(usage_model);
    expect(new Set(rows.map(row => row.model_id))).toEqual(new Set([model.usage_model_id]));
    expect((await sequence()).rows).toEqual(initial.rows);
  });

  test('resolves a dictionary key inserted concurrently between lookup and insert', async () => {
    const raceKey = `race-${randomUUID()}`;
    const legacy = { ...usage(), model: raceKey };
    await db.insert(microdollar_usage).values(legacy);
    let raced = false;
    let winner: { usage_model_id: number; xmin: string; ctid: string } | undefined;

    const raceWriter = async () => {
      const {
        rows: [row],
      } = await db.execute<{ usage_model_id: number; xmin: string; ctid: string }>(sql`
        INSERT INTO usage_model (usage_model) VALUES (${raceKey})
        RETURNING usage_model_id, xmin::text AS xmin, ctid::text AS ctid
      `);
      winner = row;
    };

    // Drizzle insert builders are lazy thenables: run the concurrent writer right before
    // the usage_model insert executes, after the initial lookup has observed the key missing.
    const interceptThenable = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(builder, prop) {
          if (prop === 'then') {
            return (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown
            ) => {
              const pending = (async () => {
                if (!raced) {
                  raced = true;
                  await raceWriter();
                }
                return await (builder as PromiseLike<unknown>);
              })();
              return pending.then(onFulfilled, onRejected);
            };
          }
          const member = Reflect.get(builder, prop, builder);
          if (typeof member !== 'function') return member;
          return (...args: unknown[]) => {
            const result = member.apply(builder, args);
            return result && typeof result === 'object' ? interceptThenable(result) : result;
          };
        },
      });

    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (callback: (tx: unknown) => Promise<unknown>) =>
            target.transaction(tx => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp) {
                  if (txProp === 'insert') {
                    return (table: Parameters<typeof tx.insert>[0]) => {
                      const builder = tx.insert(table);
                      return table === usage_model ? interceptThenable(builder) : builder;
                    };
                  }
                  const member = Reflect.get(txTarget, txProp, txTarget);
                  return typeof member === 'function' ? member.bind(txTarget) : member;
                },
              });
              return callback(wrappedTx);
            });
        }
        const member = Reflect.get(target, prop, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    }) as typeof db;

    expect(await backfillUsageBatch(racingDb)).toMatchObject({
      status: 'complete',
      scanned: 1,
      inserted: 1,
    });
    expect(raced).toBe(true);
    expect(winner).toBeDefined();
    const [copied] = await db.select().from(microdollar_usage_v2);
    expect(copied?.id).toBe(legacy.id);
    expect(copied?.model_id).toBe(winner!.usage_model_id);
    const rows = await db.execute<{ usage_model_id: number; xmin: string; ctid: string }>(sql`
      SELECT usage_model_id, xmin::text AS xmin, ctid::text AS ctid
      FROM usage_model WHERE usage_model = ${raceKey}
    `);
    expect(rows.rows).toEqual([winner!]);
  });

  test('rolls back the ledger and dictionary if checkpointing fails, then retries the same batch', async () => {
    await db.insert(microdollar_usage).values({ ...usage(), model: 'new' });
    await db.execute(
      sql`ALTER TABLE microdollar_usage_v2_backfill ADD CONSTRAINT reject_progress CHECK (scanned = 0)`
    );
    try {
      await expect(backfillUsageBatch(db)).rejects.toMatchObject({ cause: { code: '23514' } });
    } finally {
      await db.execute(
        sql`ALTER TABLE microdollar_usage_v2_backfill DROP CONSTRAINT reject_progress`
      );
    }
    expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
    expect(await db.select().from(usage_model)).toEqual([]);
    await runFinalBatch(1);
  });

  test('yields to a reset and never resurrects a row deleted while copying', async () => {
    const removed = usage();
    await db.insert(microdollar_usage).values([removed, usage()]);
    await db.transaction(async tx => {
      await deleteUsageRows(tx, eq(microdollar_usage.id, removed.id));
      expect(await backfillUsageBatch(db)).toEqual({ status: 'busy' });
    });
    await runFinalBatch(1);
    expect((await db.select().from(microdollar_usage_v2))[0].id).not.toBe(removed.id);
  });

  test('a sales demo can replace already copied history behind the cursor without a rewind', async () => {
    const owner = await insertTestUser();
    const [org] = await db.insert(organizations).values({ name: 'Rewritten demo' }).returning();
    const cursor = '2025-04-06T00:00:00Z';
    await db.execute(sql`
      UPDATE microdollar_usage_v2_backfill SET end_at = '2025-04-07T00:00:00Z'
    `);
    await db.execute(sql`
      INSERT INTO microdollar_usage (id, created_at, kilo_user_id, organization_id, cost,
        input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens)
      SELECT gen_random_uuid(), ${cursor}, ${owner.id}, ${org.id}, 1, 1, 0, 0, 0
      FROM generate_series(1,500)
    `);
    expect(await backfillUsageBatch(db)).toMatchObject({ status: 'copied', inserted: 500 });
    await db.transaction(async tx => {
      expect(await deleteUsageRows(tx, eq(microdollar_usage.organization_id, org.id))).toEqual({
        deleted: 500,
      });
      await populateSalesDemoUsage(tx, {
        organization: org,
        actorUser: owner,
        memberIds: [owner.id],
        now: new Date('2025-04-05T12:00:00Z'),
      });
      expect(await backfillUsageBatch(db)).toEqual({ status: 'busy' });
    });
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = NULL`);
    await runFinalBatch(0);
    const { rows } = await db.execute(sql`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE u.id IS NULL OR v.id IS NULL
        OR v.organization_numeric_id IS DISTINCT FROM ${org.organization_numeric_id}
        OR u.cost IS DISTINCT FROM v.cost OR u.created_at >= ${cursor})::int AS mismatches
      FROM microdollar_usage u FULL JOIN microdollar_usage_v2 v USING(id, created_at)
    `);
    expect(rows[0].total).toBeGreaterThan(0);
    expect(rows[0].mismatches).toBe(0);
  });

  test('honors the shared pace and a concurrent checkpoint lock', async () => {
    await db.transaction(async tx => {
      await tx.execute(sql`SELECT FROM microdollar_usage_v2_backfill FOR UPDATE`);
      expect(await backfillUsageBatch(db)).toEqual({ status: 'busy' });
    });
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = now()`);
    expect(await backfillUsageBatch(db)).toMatchObject({ status: 'throttled' });
  });

  test('waits until the cutoff is one hour old before copying historical rows', async () => {
    await db.insert(microdollar_usage).values(usage());
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET end_at = now() - interval '59 minutes'`
    );
    expect(await backfillUsageBatch(db)).toEqual({ status: 'unsettled' });
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET end_at = now() - interval '1 hour'`
    );
    await runFinalBatch(1);
  });

  test('a completed checkpoint is terminal even if it was also paused', async () => {
    await db.execute(
      sql`UPDATE microdollar_usage_v2_backfill SET cursor_at = end_at, paused = true`
    );
    expect(await runUsageBackfill(db)).toEqual({ status: 'complete' });
    expect(await backfillUsageBatch(db)).toEqual({ status: 'complete' });
  });

  function healthyReplicas(): ReplicationHealthReport {
    return {
      healthy: true,
      timestamp: end,
      walSenders: [],
      slots: [],
      disabledReplicas: [],
      errors: [],
      replicas: KNOWN_READ_REPLICA_NAMES.map(name => ({
        name,
        status: 'ok' as const,
        in_recovery: true,
        replica_sampled_at: end,
        replay_position_bytes: '1',
        receive_position_bytes: '1',
        replay_lsn: '0/1',
        receive_lsn: '0/1',
        receive_replay_gap_bytes: '0',
        last_xact_replay_timestamp: end,
        replay_delay_seconds: 0.1,
        error: null,
      })),
    };
  }

  test('starts both probes together and waits for ingest recovery state even if replication fails', async () => {
    const telemetry = createBackfillTelemetry();
    const failure = new Error('replication failed');
    const ingestStarted = Promise.withResolvers<void>();
    const ingest = Promise.withResolvers<Awaited<ReturnType<typeof ingestSafety>>>();
    jest.mocked(ingestSafety).mockImplementationOnce(() => {
      ingestStarted.resolve();
      return ingest.promise;
    });
    jest.mocked(collectReplicationHealth).mockRejectedValueOnce(failure);
    const run = runUsageBackfill(db, telemetry);
    const settled = jest.fn();
    void run.then(settled, settled);
    await ingestStarted.promise;
    await timers.setImmediate();
    expect(collectReplicationHealth).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    ingest.resolve({ stop: null, expiresAt: Date.now() + 90_000 });
    await expect(run).rejects.toBe(failure);
    expect(telemetry.context.phase).toBe('replication');
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([{ scanned: 0 }]);
  });

  test('does not extend a replica pass while waiting for slower ingest evidence', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const telemetry = createBackfillTelemetry();
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    jest
      .mocked(ingestSafety)
      .mockImplementationOnce(async () => {
        await timers.setImmediate();
        clock.mockReturnValue(now + 7_000);
        return { stop: null, expiresAt: now + 90_000 };
      })
      .mockResolvedValueOnce({ stop: 'queue_backlog_critical', expiresAt: now + 90_000 });
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async () => {
      clock.mockReturnValue(now + 20_000);
      return { status: 'copied', scanned: 500, inserted: 500, metadata_fallbacks: 0 };
    });
    try {
      expect(await runUsageBackfill(db, telemetry)).toMatchObject({
        status: 'unsafe',
        stop: 'queue_backlog_critical',
        batches: 1,
      });
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
      clock.mockRestore();
    }
  });

  test('fails closed on missing health and retries at the saved pace', async () => {
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    await db.insert(microdollar_usage).values(usage());
    jest.mocked(ingestSafety).mockResolvedValueOnce({ stop: 'ingest_unavailable' });
    expect(await runUsageBackfill(db)).toMatchObject({
      status: 'unsafe',
      stop: 'ingest_unavailable',
      batches: 0,
    });
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { paused: false, scanned: 0, batch_rows: 500, interval_ms: 5000 },
    ]);
    expect(await runUsageBackfill(db)).toMatchObject({
      status: 'complete',
      inserted: 1,
    });
  });

  test('ends an active run at the first critical probe and recovery never undoes an operator pause', async () => {
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = 500`);
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${start}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 501) n
    `);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const telemetry = createBackfillTelemetry();
      jest.spyOn(telemetry, 'log').mockImplementation(event => {
        if (event === 'batch') clock.mockReturnValue(now + 1_000);
      });
      jest
        .mocked(ingestSafety)
        .mockResolvedValueOnce({ stop: null, expiresAt: now + 1_000 })
        .mockResolvedValueOnce({ stop: 'queue_backlog_critical', expiresAt: now + 90_000 });
      expect(await runUsageBackfill(db, telemetry)).toMatchObject({
        status: 'unsafe',
        stop: 'queue_backlog_critical',
        batches: 1,
        inserted: 500,
      });
    } finally {
      clock.mockRestore();
    }
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { paused: false, scanned: 500, interval_ms: 500 },
    ]);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET paused = true`);
    expect(await runUsageBackfill(db)).toEqual({ status: 'paused' });
    expect(ingestSafety).toHaveBeenCalledTimes(2);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET paused = false`);
    expect(await runUsageBackfill(db)).toMatchObject({ status: 'complete', inserted: 1 });
  });

  test.each([
    { probeMs: 2_500, expiresAt: 90_000, batches: 101, status: 'budget' },
    { probeMs: 2_500, expiresAt: 90_000, batches: 6, status: 'budget', intervalMs: 10_000 },
    { probeMs: 500, expiresAt: 90_000, batches: 113, status: 'budget' },
    { probeMs: 4_000, expiresAt: 90_000, batches: 92, status: 'budget' },
    // The second pass ends exactly at the start of the final 20s window.
    { probeMs: 9_000, expiresAt: 90_000, batches: 80, status: 'budget', checks: 2 },
    // The final replica probe starts alongside the ingest probe that reports stale evidence.
    { probeMs: 2_500, expiresAt: 48_000, batches: 81, status: 'unsafe', checks: 4 },
    { probeMs: 2_500, expiresAt: 51_000, batches: 87, status: 'budget' },
  ])(
    'fits $batches paced batches through $probeMs ms probes with evidence expiring at $expiresAt ms',
    async ({ probeMs, expiresAt, batches, status, checks = 3, intervalMs = 500 }) => {
      await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = ${intervalMs}`);
      let now = 0;
      const starts: number[] = [];
      let checkedAt = -Infinity;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const sleep = jest.spyOn(timers, 'setTimeout').mockImplementation(async (ms = 0) => {
        now += ms;
      });
      const transaction = jest.spyOn(db, 'transaction').mockImplementation(async () => {
        expect(now - checkedAt).toBeLessThan(20_000);
        starts.push(now);
        now += 275;
        return { status: 'copied', scanned: 500, inserted: 500, metadata_fallbacks: 0 };
      });
      jest.mocked(ingestSafety).mockImplementation(async (_, deadline) => {
        if (now + 8_000 > deadline) return { stop: 'budget' };
        if (now >= expiresAt) return { stop: 'ingest_stale', expiresAt };
        return { stop: null, expiresAt };
      });
      jest
        .mocked(collectReplicationHealth)
        .mockReset()
        .mockImplementation(async () => {
          now += probeMs;
          checkedAt = now;
          return healthyReplicas();
        });
      try {
        const result = await runUsageBackfill(db, { ...createBackfillTelemetry(), log: jest.fn() });
        expect(result).toMatchObject({ status, batches });
        if (status === 'unsafe') expect(result).toMatchObject({ stop: 'ingest_stale' });
        expect(collectReplicationHealth).toHaveBeenCalledTimes(checks);
        const limit = Math.min(RUN_BUDGET_MS, expiresAt);
        expect(starts.at(-1)).toBeGreaterThanOrEqual(limit - intervalMs);
        expect(starts.at(-1)).toBeLessThan(limit);
        expect(starts.every((start, i) => i === 0 || start - starts[i - 1] >= intervalMs)).toBe(
          true
        );
      } finally {
        transaction.mockRestore();
        sleep.mockRestore();
        clock.mockRestore();
      }
    }
  );

  test('logs replication, vacuum and batch progress on the first healthy tick', async () => {
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    await db.insert(microdollar_usage).values(usage());
    const telemetry = createBackfillTelemetry();
    const events = jest.spyOn(telemetry, 'log');
    expect(await runUsageBackfill(db, telemetry)).toMatchObject({
      status: 'complete',
      inserted: 1,
    });
    expect(events).toHaveBeenCalledWith(
      'replication',
      expect.objectContaining({
        replicas: expect.arrayContaining([
          expect.objectContaining({ replayDelaySeconds: 0.1, replayGapBytes: 0 }),
        ]),
      })
    );
    expect(events).toHaveBeenCalledWith(
      'vacuum',
      expect.objectContaining({
        partitions: expect.arrayContaining([
          expect.objectContaining({
            partition: 'microdollar_usage_v2_2025_03',
            insertsSinceVacuum: expect.any(Number),
          }),
        ]),
      })
    );
    expect(events).toHaveBeenCalledWith(
      'batch',
      expect.objectContaining({
        batch: 1,
        scanned: 1,
        inserted: 1,
        metadataFallbacks: 1,
        batchMs: expect.any(Number),
        executionRowsPerSecond: expect.any(Number),
      })
    );
    expect(telemetry.context).toMatchObject({
      totalScanned: 1,
      totalInserted: 1,
      cursorAt: telemetry.context.endAt,
    });
  });

  test('ends a stale run if pacing changes during the probe and uses the new cap next tick', async () => {
    await db.insert(microdollar_usage).values(usage());
    jest
      .mocked(collectReplicationHealth)
      .mockImplementationOnce(async () => {
        await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = 1000`);
        return healthyReplicas();
      })
      .mockResolvedValue(healthyReplicas());
    expect(await runUsageBackfill(db)).toMatchObject({ status: 'pacing_changed', batches: 0 });
    const telemetry = createBackfillTelemetry();
    const events = jest.spyOn(telemetry, 'log');
    expect(await runUsageBackfill(db, telemetry)).toMatchObject({
      status: 'complete',
      inserted: 1,
    });
    expect(events).toHaveBeenCalledWith('start', {
      batchRows: 500,
      minStartIntervalMs: 1000,
      maxBatches: 58,
    });
  });

  test('honors a manual pause committed during the health probe', async () => {
    await db.insert(microdollar_usage).values(usage());
    jest.mocked(collectReplicationHealth).mockImplementationOnce(async () => {
      await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET paused = true`);
      return healthyReplicas();
    });
    expect(await runUsageBackfill(db)).toMatchObject({ status: 'paused', batches: 0 });
    expect(await runUsageBackfill(db)).toEqual({ status: 'paused' });
    expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
  });

  test('waits for a throttled batch to cool down, retries it and finishes copying', async () => {
    await db.insert(microdollar_usage).values(usage());
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = 500`);
    jest
      .mocked(collectReplicationHealth)
      .mockImplementationOnce(async () => {
        await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = now()`);
        return healthyReplicas();
      })
      .mockResolvedValue(healthyReplicas());
    const origTransaction = db.transaction.bind(db);
    const attempts: Array<{ startedAt: number; finishedAt: number; result: unknown }> = [];
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const startedAt = performance.now();
      const result = await origTransaction(...args);
      const finishedAt = performance.now();
      attempts.push({ startedAt, finishedAt, result });
      return result;
    }) as unknown as typeof db.transaction);
    try {
      expect(await runUsageBackfill(db)).toMatchObject({
        status: 'complete',
        batches: 1,
        scanned: 1,
        inserted: 1,
      });
    } finally {
      transactionSpy.mockRestore();
    }
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.length).toBeLessThanOrEqual(3);
    const first = attempts[0].result as { status: string; waitMs?: number };
    expect(first).toMatchObject({ status: 'throttled' });
    expect(first.waitMs).toBeGreaterThan(0);
    expect(first.waitMs).toBeLessThanOrEqual(500);
    expect(attempts[1].startedAt - attempts[0].finishedAt).toBeGreaterThanOrEqual(
      Math.max(0, (first.waitMs ?? 0) - 25)
    );
    expect(attempts.at(-1)?.result).toMatchObject({
      status: 'complete',
      scanned: 1,
      inserted: 1,
    });
    expect(await db.select().from(microdollar_usage_v2)).toHaveLength(1);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 1, inserted: 1 },
    ]);
  });

  test('exits with budget without waiting when a throttled batch would reach the deadline', async () => {
    await db.insert(microdollar_usage).values(usage());
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = 2000`);
    const base = 1_000_000;
    let now = base;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.mocked(collectReplicationHealth).mockImplementationOnce(async () => {
      await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET last_started_at = now()`);
      return healthyReplicas();
    });
    const origTransaction = db.transaction.bind(db);
    let throttledWaitMs = 0;
    let batchFinishedAt = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const result = await origTransaction(...args);
      batchFinishedAt = performance.now();
      if (
        result &&
        typeof result === 'object' &&
        'status' in result &&
        result.status === 'throttled' &&
        'waitMs' in result &&
        typeof result.waitMs === 'number'
      ) {
        throttledWaitMs = result.waitMs;
        // Advance the clock so Date.now() + waitMs lands exactly on the deadline.
        now = base + RUN_BUDGET_MS - result.waitMs;
      }
      return result;
    }) as unknown as typeof db.transaction);
    let postBatchElapsedMs = 0;
    try {
      expect(await runUsageBackfill(db)).toMatchObject({
        status: 'budget',
        batches: 0,
        scanned: 0,
        inserted: 0,
      });
      postBatchElapsedMs = performance.now() - batchFinishedAt;
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(throttledWaitMs).toBeGreaterThan(0);
    expect(postBatchElapsedMs).toBeLessThan(throttledWaitMs);
    expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 0, inserted: 0 },
    ]);
  });

  test('exits with budget without copying when the health probe reaches the deadline', async () => {
    await db.insert(microdollar_usage).values(usage());
    const base = 1_000_000;
    let now = base;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const transactionSpy = jest.spyOn(db, 'transaction');
    jest.mocked(collectReplicationHealth).mockImplementationOnce(async () => {
      now = base + RUN_BUDGET_MS;
      return healthyReplicas();
    });
    try {
      expect(await runUsageBackfill(db)).toMatchObject({
        status: 'budget',
        batches: 0,
        scanned: 0,
        inserted: 0,
      });
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 0, inserted: 0 },
    ]);
  });

  test('exits with budget without probes or copying when the passed budget is zero', async () => {
    await db.insert(microdollar_usage).values(usage());
    jest.mocked(collectReplicationHealth).mockClear();
    jest.mocked(ingestSafety).mockClear();
    const transactionSpy = jest.spyOn(db, 'transaction');
    try {
      expect(await runUsageBackfill(db, undefined, 0)).toMatchObject({
        status: 'budget',
        batches: 0,
        scanned: 0,
        inserted: 0,
      });
      expect(transactionSpy).not.toHaveBeenCalled();
      expect(collectReplicationHealth).not.toHaveBeenCalled();
      expect(ingestSafety).not.toHaveBeenCalled();
    } finally {
      transactionSpy.mockRestore();
    }
    expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 0, inserted: 0 },
    ]);
  });

  test('exits with budget without waiting when the next paced batch would reach the deadline', async () => {
    await db.execute(sql`
      INSERT INTO microdollar_usage (created_at, kilo_user_id, cost, input_tokens, output_tokens,
                                    cache_write_tokens, cache_hit_tokens)
      SELECT ${start}::timestamptz, 'missing', n, 1, 2, 3, 4 FROM generate_series(1, 501) n
    `);
    await db.execute(sql`UPDATE microdollar_usage_v2_backfill SET interval_ms = 2000`);
    const base = 1_000_000;
    let now = base;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const origTransaction = db.transaction.bind(db);
    let batchFinishedAt = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const result = await origTransaction(...args);
      batchFinishedAt = performance.now();
      return result;
    }) as unknown as typeof db.transaction);
    jest.mocked(collectReplicationHealth).mockImplementationOnce(async () => {
      now = base + RUN_BUDGET_MS - 2000;
      return healthyReplicas();
    });
    let postBatchElapsedMs = 0;
    try {
      expect(await runUsageBackfill(db)).toMatchObject({
        status: 'budget',
        batches: 1,
        scanned: 500,
        inserted: 500,
      });
      postBatchElapsedMs = performance.now() - batchFinishedAt;
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    } finally {
      transactionSpy.mockRestore();
      nowSpy.mockRestore();
    }
    expect(postBatchElapsedMs).toBeLessThan(1500);
    expect(await db.select().from(microdollar_usage_v2)).toHaveLength(500);
    expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
      { scanned: 500, inserted: 500 },
    ]);
  });

  test('estimates remaining work at the scheduled rate, not the burst SQL rate', async () => {
    const telemetry = createBackfillTelemetry();
    telemetry.context.cursorAt = start;
    telemetry.context.endAt = end;
    expect(await backfillEstimate(db, telemetry, 5000)).toMatchObject({
      rowsPerSecond: 5000 / 60,
      estimatedRemainingRows: expect.any(Number),
      estimatedCompletionAt: expect.any(String),
    });
  });

  test('skips the optional ETA when planning cannot lock the source', async () => {
    const telemetry = createBackfillTelemetry();
    telemetry.context.cursorAt = start;
    telemetry.context.endAt = end;
    await db.transaction(async tx => {
      await tx.execute(sql`LOCK TABLE microdollar_usage IN ACCESS EXCLUSIVE MODE`);
      expect(await backfillEstimate(db, telemetry, 500)).toMatchObject({
        estimateUnavailable: true,
        estimateCode: '55P03',
      });
    });
  });

  test('reports the failed phase and last committed cursor without logging bound values', () => {
    const telemetry = createBackfillTelemetry();
    telemetry.context.phase = 'copy';
    telemetry.context.cursorAt = start;
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      telemetry.failure(
        new Error('sensitive SQL and parameters', {
          cause: { code: '55P03', detail: 'sensitive detail' },
        })
      );
      const line = error.mock.calls[0][0];
      expect(line).not.toContain('sensitive');
      expect(JSON.parse(String(line))).toMatchObject({
        type: 'microdollar_usage_backfill',
        event: 'summary',
        runId: telemetry.context.runId,
        phase: 'copy',
        status: 'failed',
        code: '55P03',
        cursorAt: start,
      });
    } finally {
      error.mockRestore();
    }
  });

  test('waits for a disabled replica to return before resuming automatically', async () => {
    const health = healthyReplicas();
    const disabledReplicas = [health.replicas[0].name];
    jest
      .mocked(collectReplicationHealth)
      .mockResolvedValueOnce({
        ...health,
        replicas: health.replicas.slice(1),
        disabledReplicas,
      })
      .mockResolvedValue(health);
    const telemetry = createBackfillTelemetry();
    const events = jest.spyOn(telemetry, 'log');
    expect(await runUsageBackfill(db, telemetry)).toMatchObject({
      status: 'unsafe',
      stop: 'replica_disabled',
    });
    expect(events).toHaveBeenCalledWith(
      'replication',
      expect.objectContaining({
        healthy: true,
        safeToCopy: false,
        expectedReplicas: health.replicas.length - 1,
        disabledReplicas,
      })
    );
    expect(await runUsageBackfill(db)).toMatchObject({ status: 'complete' });
  });

  test.each([
    { outcome: 'lag cleared', status: 'complete', inserted: 1 },
    { outcome: 'backlog cleared', status: 'complete', inserted: 1 },
    { outcome: 'missing replica returned', status: 'complete', inserted: 1 },
    { outcome: 'persistent lag', status: 'unsafe', stop: 'replication', inserted: 0 },
    { outcome: 'ingest hold', status: 'unsafe', stop: 'queue_backlog_critical', inserted: 0 },
  ])(
    'rechecks replication within the original run budget: $outcome',
    async ({ outcome, ...expected }) => {
      await db.insert(microdollar_usage).values(usage());
      const unsafe = healthyReplicas();
      if (outcome === 'backlog cleared') unsafe.replicas[0].receive_replay_gap_bytes = '33554432';
      else if (outcome === 'missing replica returned') unsafe.replicas.pop();
      else unsafe.replicas[0].replay_delay_seconds = 5;
      jest
        .mocked(collectReplicationHealth)
        .mockResolvedValueOnce(unsafe)
        .mockResolvedValueOnce(unsafe)
        .mockResolvedValue(outcome === 'persistent lag' ? unsafe : healthyReplicas());
      let now = Date.now();
      const startTime = now;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
      const sleep = jest.spyOn(timers, 'setTimeout').mockImplementation(async (ms = 0) => {
        now += ms;
      });
      jest.mocked(ingestSafety).mockImplementation(async () => ({
        stop: outcome === 'ingest hold' && now > startTime ? 'queue_backlog_critical' : null,
        expiresAt: now + 90_000,
      }));
      try {
        // Two waits fit, but a third would leave less than the 8s ingest probe budget.
        expect(await runUsageBackfill(db, undefined, 20_000)).toMatchObject(expected);
        expect(sleep.mock.calls).toEqual(
          outcome === 'ingest hold' ? [[5_000]] : [[5_000], [5_000]]
        );
      } finally {
        sleep.mockRestore();
        clock.mockRestore();
      }
      expect(await db.select().from(microdollar_usage_v2)).toHaveLength(expected.inserted);
    }
  );

  test.each([
    {
      reason: 'null replay delay',
      unhealthy: false,
      mutate: (health: ReplicationHealthReport) => {
        health.replicas[0].replay_delay_seconds = null;
      },
      replicaLog: { replayDelaySeconds: null, replayGapBytes: 0 },
    },
    {
      reason: 'null replay gap',
      unhealthy: false,
      mutate: (health: ReplicationHealthReport) => {
        health.replicas[0].receive_replay_gap_bytes = null;
      },
      replicaLog: { replayDelaySeconds: 0.1, replayGapBytes: null },
    },
    {
      reason: 'unhealthy replication',
      unhealthy: true,
      mutate: (health: ReplicationHealthReport) => {
        health.healthy = false;
      },
      replicaLog: { replayDelaySeconds: 0.1, replayGapBytes: 0 },
    },
  ])(
    'fails closed on $reason until replication recovers',
    async ({ unhealthy, mutate, replicaLog }) => {
      await db.insert(microdollar_usage).values(usage());
      const health = healthyReplicas();
      const badHealth = structuredClone(health);
      mutate(badHealth);
      jest
        .mocked(collectReplicationHealth)
        .mockResolvedValueOnce(badHealth)
        .mockResolvedValue(health);
      const telemetry = createBackfillTelemetry();
      const events = jest.spyOn(telemetry, 'log');
      // Enough time for the initial probe but not a wait and another full probe.
      expect(await runUsageBackfill(db, telemetry, 12_000)).toMatchObject({
        status: 'unsafe',
        stop: 'replication',
      });
      expect(events).toHaveBeenCalledWith(
        'replication',
        expect.objectContaining({
          healthy: !unhealthy,
          safeToCopy: false,
          replicas: expect.arrayContaining([expect.objectContaining(replicaLog)]),
        })
      );
      expect(await db.select().from(microdollar_usage_v2)).toEqual([]);
      expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
        { paused: false, scanned: 0, inserted: 0 },
      ]);
      expect(await runUsageBackfill(db)).toMatchObject({ status: 'complete', inserted: 1 });
    }
  );

  test('skips at the exact vacuum threshold and resumes once vacuum catches up', async () => {
    await db.insert(microdollar_usage).values(usage());
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    const telemetry = createBackfillTelemetry();
    const events = jest.spyOn(telemetry, 'log');
    const execute = jest.spyOn(db, 'execute');
    events.mockImplementation(event => {
      if (event === 'replication') {
        execute.mockImplementationOnce((async () => ({
          rows: [
            { partition: 'microdollar_usage_v2_leaf_a', insertsSinceVacuum: 1_500_000 },
            { partition: 'microdollar_usage_v2_leaf_b', insertsSinceVacuum: 0 },
          ],
        })) as unknown as typeof db.execute);
      }
    });
    try {
      expect(await runUsageBackfill(db, telemetry)).toMatchObject({
        status: 'unsafe',
        stop: 'vacuum',
        batches: 0,
        scanned: 0,
        inserted: 0,
      });
      expect(events).toHaveBeenCalledWith(
        'vacuum',
        expect.objectContaining({
          maxInsertsSinceVacuum: 1_500_000,
          partitions: [
            { partition: 'microdollar_usage_v2_leaf_a', insertsSinceVacuum: 1_500_000 },
            { partition: 'microdollar_usage_v2_leaf_b', insertsSinceVacuum: 0 },
          ],
        })
      );
      expect(await db.select().from(microdollar_usage_v2)).toHaveLength(0);
      expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
        { paused: false, scanned: 0, inserted: 0 },
      ]);
      expect(await runUsageBackfill(db)).toMatchObject({ status: 'complete', inserted: 1 });
    } finally {
      execute.mockRestore();
    }
  });

  test('continues copying just below the vacuum backpressure threshold', async () => {
    await db.insert(microdollar_usage).values(usage());
    jest.mocked(collectReplicationHealth).mockResolvedValue(healthyReplicas());
    const telemetry = createBackfillTelemetry();
    const events = jest.spyOn(telemetry, 'log');
    const execute = jest.spyOn(db, 'execute');
    events.mockImplementation(event => {
      if (event === 'replication') {
        execute.mockImplementationOnce((async () => ({
          rows: [
            { partition: 'microdollar_usage_v2_leaf_a', insertsSinceVacuum: 1_499_999 },
            { partition: 'microdollar_usage_v2_leaf_b', insertsSinceVacuum: 0 },
          ],
        })) as unknown as typeof db.execute);
      }
    });
    try {
      expect(await runUsageBackfill(db, telemetry)).toMatchObject({
        status: 'complete',
        batches: 1,
        scanned: 1,
        inserted: 1,
      });
      expect(events).toHaveBeenCalledWith(
        'vacuum',
        expect.objectContaining({
          maxInsertsSinceVacuum: 1_499_999,
          partitions: [
            { partition: 'microdollar_usage_v2_leaf_a', insertsSinceVacuum: 1_499_999 },
            { partition: 'microdollar_usage_v2_leaf_b', insertsSinceVacuum: 0 },
          ],
        })
      );
      expect(await db.select().from(microdollar_usage_v2)).toHaveLength(1);
      expect(await db.select().from(microdollar_usage_v2_backfill)).toMatchObject([
        { paused: false, scanned: 1, inserted: 1 },
      ]);
    } finally {
      execute.mockRestore();
    }
  });
});
