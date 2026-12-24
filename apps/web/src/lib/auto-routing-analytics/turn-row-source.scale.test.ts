import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cli_sessions_v2 } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { readTurnRows } from './turn-row-source';

const ROUTE = 'test.turnRowSource';
const PERIOD = { start: '2026-12-07T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
const IN_PERIOD = '2026-12-07T10:00:00.000Z';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
// CI runs several Jest workers against one Postgres. The scale tests below assert bounded plans
// on hundreds of thousands of rows; under that contention the production 10s budget is too tight,
// while a query plan that scales per turn or per chain step still exceeds this budget.
const SCALE_TEST_USAGE_TIMEOUT_MS = 30_000;

async function withUsageQueryTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
  process.env.USAGE_QUERY_TIMEOUT_ORG_MS = String(SCALE_TEST_USAGE_TIMEOUT_MS);
  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
    else process.env.USAGE_QUERY_TIMEOUT_ORG_MS = original;
  }
}

let orgId: string;
let otherOrgId: string;
let userId: string;

beforeEach(async () => {
  await cleanupDbForTest();
  userId = (await insertTestUser()).id;
  orgId = (await createOrganization('Turn Org', userId)).id;
  otherOrgId = (await createOrganization('Other Org', userId)).id;
});

afterEach(async () => {
  await cleanupDbForTest();
});

describe('readTurnRows', () => {
  test('reads an organization missing from the table statistics within its timeout', async () => {
    const sessions = 600;
    const closesPerSession = 25;
    const row = (organizationId: string, sessionId: string, turnMessageId: string) => ({
      session_id: sessionId,
      kilo_user_id: userId,
      turn_message_id: turnMessageId,
      organization_id: organizationId,
      closed_at: IN_PERIOD,
      reason: 'completed' as const,
      auto: true,
      continuation_message_ids: [] as string[],
    });
    const insertRows = async (rows: ReturnType<typeof row>[]) => {
      // Bind each batch once so constructing thousands of SQL parameters doesn't dominate the test.
      for (let i = 0; i < rows.length; i += 2000) {
        const batch = rows.slice(i, i + 2000);
        await db.execute(sql`
          INSERT INTO session_closed_turns (session_id, kilo_user_id, turn_message_id,
            organization_id, closed_at, reason, auto, continuation_message_ids)
          SELECT session_id, kilo_user_id, turn_message_id,
            organization_id, closed_at, reason, auto, continuation_message_ids
          FROM json_populate_recordset(NULL::session_closed_turns, ${JSON.stringify(batch)}::json)
        `);
      }
    };
    const sessionIds = Array.from({ length: sessions + 50 }, (_, s) => `s_stats_${s}`);
    await db
      .insert(cli_sessions_v2)
      .values(
        sessionIds.map(s => ({ session_id: s, kilo_user_id: userId, created_on_platform: 'cli' }))
      );
    await insertRows(
      sessionIds
        .slice(sessions)
        .flatMap(s => Array.from({ length: 20 }, (_, k) => row(otherOrgId, s, `other_${k}`)))
    );

    // Autovacuum could analyze the table while the test runs; the statistics then no longer
    // leave the organization out.
    await db.execute(sql`ALTER TABLE session_closed_turns SET (autovacuum_enabled = false)`);
    const timeout = process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
    // Four parallel Jest workers share one Postgres in CI; a 3s timeout flakes under contention
    // while a missing-statistics bad plan still blows past 15s.
    process.env.USAGE_QUERY_TIMEOUT_ORG_MS = '15000';
    try {
      await db.execute(sql`ANALYZE session_closed_turns`);
      // Each close lists three message ids without a close, and some also list the close before
      // them in their session.
      await insertRows(
        sessionIds.slice(0, sessions).flatMap(s =>
          Array.from({ length: closesPerSession }, (_, k) => ({
            ...row(orgId, s, `m_${k}`),
            continuation_message_ids: [
              `x_${k}_a`,
              `x_${k}_b`,
              `x_${k}_c`,
              ...(k % 10 === 3 || k % 10 === 7 ? [`m_${k - 1}`] : []),
            ],
          }))
        )
      );
      const stats = await db.execute<{ vals: string | null }>(sql`
        SELECT most_common_vals::text AS vals
        FROM pg_stats
        WHERE tablename = 'session_closed_turns' AND attname = 'organization_id'
      `);
      expect(stats.rows.map(r => r.vals)).toEqual([`{${otherOrgId}}`]);

      const started = performance.now();
      const result = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
      console.log(
        `read of an organization missing from the statistics: ${performance.now() - started} ms`
      );
      await db.execute(sql`ANALYZE session_closed_turns`);
      const analyzed = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

      expect(result.closedTurns).toHaveLength(sessions * 20);
      expect(
        result.closedTurns.find(
          turn => turn.sessionId === 's_stats_0' && turn.turnMessageId === 'm_3'
        )?.continuationMessageIds
      ).toEqual(['m_2', 'x_2_a', 'x_2_b', 'x_2_c', 'x_3_a', 'x_3_b', 'x_3_c']);
      const byKey = (rows: typeof result.closedTurns) =>
        [...rows].sort((a, b) =>
          `${a.sessionId} ${a.turnMessageId}`.localeCompare(`${b.sessionId} ${b.turnMessageId}`)
        );
      expect(byKey(result.closedTurns)).toEqual(byKey(analyzed.closedTurns));
    } finally {
      process.env.USAGE_QUERY_TIMEOUT_ORG_MS = timeout;
      if (timeout === undefined) delete process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
      await db.execute(sql`ALTER TABLE session_closed_turns RESET (autovacuum_enabled)`);
    }
  }, 45_000);

  test('reads a 1000-close chain beside thousands of single-hop links within its timeout', async () => {
    const sessions = 2000;
    const closesPerSession = 40;
    const chainRows = 1000;
    const periodEnd = PERIOD.end;
    // Each of 2,000 sessions has 40 closes over the 35 days up to the period end, one in the
    // period. Every close lists three message ids without a close, and every tenth also lists
    // the close before it, which gives 8,000 single-hop links.
    await db.execute(sql`
      INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, created_on_platform)
      SELECT 's_linked_' || s, ${userId}, 'cli'
      FROM generate_series(0, ${sessions - 1}::int) s
      UNION ALL
      SELECT 's_chain_short', ${userId}, 'cli'
      UNION ALL
      SELECT 's_chain_long', ${userId}, 'cli'
    `);
    await db.execute(sql`
      INSERT INTO session_closed_turns (session_id, kilo_user_id, turn_message_id,
        organization_id, closed_at, reason, auto, continuation_message_ids)
      SELECT 's_linked_' || s, ${userId}, 'm_' || k, ${orgId},
        ${periodEnd}::timestamptz - interval '35 days'
          + k * (interval '35 days' / ${closesPerSession}::int)
          + s * (interval '15 hours' / ${sessions}::int),
        'completed', true,
        ARRAY['x_' || k || '_a', 'x_' || k || '_b', 'x_' || k || '_c']
          || CASE WHEN k % 10 = 5 THEN ARRAY['m_' || (k - 1)] ELSE '{}'::text[] END
      FROM generate_series(0, ${sessions - 1}::int) s, generate_series(0, ${closesPerSession - 1}::int) k
    `);
    // A 200-close chain over 50 days and a 1000-close chain, one close every 30 minutes.
    await db.execute(sql`
      INSERT INTO session_closed_turns (session_id, kilo_user_id, turn_message_id,
        organization_id, closed_at, reason, auto, continuation_message_ids)
      SELECT 's_chain_short', ${userId}, 'short_' || lpad(i::text, 4, '0'), ${orgId}::uuid,
        timestamptz '2026-12-07T12:00:00Z' - (199 - i) * (interval '50 days' / 199),
        'completed', true,
        CASE WHEN i = 0 THEN '{}'::text[] ELSE ARRAY['short_' || lpad((i - 1)::text, 4, '0')] END
      FROM generate_series(0, 199) i
      UNION ALL
      SELECT 's_chain_long', ${userId}, 'long_' || lpad(i::text, 4, '0'), ${orgId}::uuid,
        timestamptz '2026-12-07T18:00:00Z' - (${chainRows - 1}::int - i) * interval '30 minutes',
        'completed', true,
        CASE WHEN i = 0 THEN '{}'::text[] ELSE ARRAY['long_' || lpad((i - 1)::text, 4, '0')] END
      FROM generate_series(0, ${chainRows - 1}::int) i
    `);
    await db.execute(sql`ANALYZE session_closed_turns`);

    // With the lists ordered by lister, the recursive merge joins need not sort them again in
    // each of the long chain's 1,000 steps; sorted per step, the reads exceeded the timeout.
    const read = (period: { start: string; end: string }) =>
      withUsageQueryTimeout(async () => {
        const started = performance.now();
        const rows = await readTurnRows({ organizationId: orgId, period }, ROUTE);
        console.log(
          `read of a 1000-close chain and 8,000 links, ${period.start}/${period.end}: ${performance.now() - started} ms`
        );
        return rows.closedTurns;
      });
    const day = await read(PERIOD);
    const week = await read({
      start: new Date(Date.parse(periodEnd) - SEVEN_DAYS_MS).toISOString(),
      end: periodEnd,
    });

    expect(day).toHaveLength(sessions + 2);
    expect(week).toHaveLength(sessions * 7 + 2);
    const longId = (i: number) => `long_${String(i).padStart(4, '0')}`;
    for (const turns of [day, week]) {
      expect(turns.find(turn => turn.sessionId === 's_chain_long')).toMatchObject({
        turnMessageId: longId(chainRows - 1),
        continuationMessageIds: Array.from({ length: chainRows - 1 }, (_, i) => longId(i)),
      });
    }
    expect(
      week.find(turn => turn.sessionId === 's_linked_0' && turn.turnMessageId === 'm_35')
        ?.continuationMessageIds
    ).toEqual(['m_34', 'x_34_a', 'x_34_b', 'x_34_c', 'x_35_a', 'x_35_b', 'x_35_c']);
  }, 120_000);
});
