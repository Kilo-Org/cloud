import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { sql } from 'drizzle-orm';

import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { readTurnRows } from './turn-row-source';

const ROUTE = 'test.turnRowSource';
const PERIOD = { start: '2026-12-07T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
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
let userId: string;

beforeEach(async () => {
  await cleanupDbForTest();
  userId = (await insertTestUser()).id;
  orgId = (await createOrganization('Turn Org', userId)).id;
});

afterEach(async () => {
  await cleanupDbForTest();
});

describe('readTurnRows', () => {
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
