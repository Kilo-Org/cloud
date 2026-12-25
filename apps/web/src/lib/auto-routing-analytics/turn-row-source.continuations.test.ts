import { describe, expect, test } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  closedTurnsSql,
  getTurnComparison,
  readTurnRows,
  turnCutOffRead,
  turnReadWindow,
  turnUsageCutOffSql,
} from './turn-row-source';
import {
  findPlanNode,
  orgId,
  otherOrgId,
  ROUTE,
  SCALE_TEST_USAGE_TIMEOUT_MS,
  SEVEN_DAYS_MS,
  session,
  TURN_PERIOD,
  userId,
  withUsageQueryTimeout,
  type PlanNode,
} from './turn-row-source.test-helpers';

describe('continuations closed before their turn', () => {
  test('checks cut-off usage of 1,000 shortened turns in a busy session within its timeout', async () => {
    const turns = 1000;
    const decoys = 100_000;
    const backgroundRequests = 300_000;
    const periodEnd = TURN_PERIOD.end;
    // One session with 1,000 turns in the period, each continuing a close from 2026-10-01 to
    // 2026-11-10, so the cap shortens each turn's window in a 1-day and a 7-day read. Every
    // turn has usage in the period, and every tenth continuation has usage before the cap. The
    // session's 100,000 other requests, named by no turn, are half within the uncapped slice,
    // from one lookback before the earliest continuation's close to the 7-day read's cap, and
    // half before it.
    await session('s_busy');
    await db.execute(sql`
      INSERT INTO session_closed_turns (session_id, kilo_user_id, turn_message_id,
        organization_id, closed_at, reason, auto, continuation_message_ids)
      SELECT 's_busy', ${userId}, 'c_' || i, ${orgId}::uuid,
        timestamptz '2026-10-01T00:00:00Z' + i * (interval '40 days' / ${turns}::int),
        'completed', false, '{}'::text[]
      FROM generate_series(0, ${turns - 1}::int) i
      UNION ALL
      SELECT 's_busy', ${userId}, 't_' || i, ${orgId}::uuid,
        timestamptz '2026-12-08T00:00:00Z' + i * (interval '20 hours' / ${turns}::int),
        'completed', false, ARRAY['c_' || i]
      FROM generate_series(0, ${turns - 1}::int) i
    `);
    const insertUsage = async (rows: SQL) => {
      await db.execute(sql`
        WITH r AS (${rows})
        INSERT INTO microdollar_usage (id, kilo_user_id, organization_id, cost, input_tokens,
          output_tokens, cache_write_tokens, cache_hit_tokens, created_at, model, has_error)
        SELECT id, ${userId}, organization_id, 100, 10, 5, 0, 0, created_at, 'acme/model', false
        FROM r
      `);
      await db.execute(sql`
        WITH r AS (${rows})
        INSERT INTO microdollar_usage_metadata (id, created_at, session_id, client_request_id)
        SELECT id, created_at, session_id, client_request_id
        FROM r
      `);
    };
    await insertUsage(sql`
      SELECT md5('turn_' || i)::uuid AS id, 't_' || i AS client_request_id,
        timestamptz '2026-12-08T00:00:00Z' + i * (interval '20 hours' / ${turns}::int)
          - interval '1 minute' AS created_at,
        's_busy' AS session_id, ${orgId}::uuid AS organization_id
      FROM generate_series(0, ${turns - 1}::int) i
      UNION ALL
      SELECT md5('older_' || i)::uuid, 'c_' || i,
        timestamptz '2026-10-01T00:00:00Z' + i * (interval '40 days' / ${turns}::int)
          - interval '30 minutes',
        's_busy', ${orgId}::uuid
      FROM generate_series(0, ${turns - 1}::int, 10) i
    `);
    await insertUsage(sql`
      SELECT md5('decoy_' || k)::uuid AS id, 'decoy_' || k AS client_request_id,
        CASE WHEN k % 2 = 0
          THEN timestamptz '2026-09-30T00:00:00Z' + k * (interval '55 days' / ${decoys}::int)
          ELSE timestamptz '2026-06-01T00:00:00Z' + k * (interval '120 days' / ${decoys}::int)
        END AS created_at,
        's_busy' AS session_id, ${orgId}::uuid AS organization_id
      FROM generate_series(0, ${decoys - 1}::int) k
    `);
    // Other organizations' usage in 30,000 sessions of 10 requests, so a session has few
    // requests on average.
    await insertUsage(sql`
      SELECT md5('background_' || k)::uuid AS id, 'bg_' || k AS client_request_id,
        timestamptz '2026-06-01T00:00:00Z' + k * (interval '190 days' / ${backgroundRequests}::int)
          AS created_at,
        's_bg_' || (k % ${backgroundRequests / 10}::int) AS session_id,
        ${otherOrgId}::uuid AS organization_id
      FROM generate_series(0, ${backgroundRequests - 1}::int) k
    `);
    await db.execute(sql`ANALYZE session_closed_turns`);
    await db.execute(sql`ANALYZE microdollar_usage`);
    await db.execute(sql`ANALYZE microdollar_usage_metadata`);

    // Bounded only per turn, the check probed the session index once per turn and message id and
    // rejected the session's older requests in each probe, which exceeded the timeout.
    const read = (period: { start: string; end: string }) =>
      withUsageQueryTimeout(async () => {
        const started = performance.now();
        const rows = await readTurnRows({ organizationId: orgId, period }, ROUTE);
        console.log(
          `cut-off check of 1,000 shortened turns, ${period.start}/${period.end}: ${performance.now() - started} ms`
        );
        return rows;
      });
    const week = {
      start: new Date(Date.parse(periodEnd) - SEVEN_DAYS_MS).toISOString(),
      end: periodEnd,
    };
    for (const period of [TURN_PERIOD, week]) {
      const rows = await read(period);
      expect(rows.closedTurns).toHaveLength(turns);
      expect(rows.usage).toHaveLength(turns);
      expect(rows.cutOffCountAvailable).toBe(true);
      const cutOff = rows.closedTurns.filter(turn => turn.usageCutOff);
      expect(cutOff).toHaveLength(turns / 10);
      expect(cutOff.every(turn => Number(turn.turnMessageId.slice(2)) % 10 === 0)).toBe(true);
      expect(rows.closedTurns.find(turn => turn.turnMessageId === 't_7')).toMatchObject({
        continuationMessageIds: ['c_7'],
        usageStartAt: new Date(Date.parse(period.start) - SEVEN_DAYS_MS).toISOString(),
      });

      const window = turnReadWindow(period);
      const closed = await db.execute<Parameters<typeof turnCutOffRead>[0][number]>(
        closedTurnsSql(orgId, window)
      );
      const probe = turnCutOffRead(closed.rows, window);
      if (!probe) throw new Error('expected a shortened window');
      const query = turnUsageCutOffSql(orgId, probe.cutOffStart, probe.cutOffEnd, probe.probes);
      const plan = await db.transaction(async tx => {
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${SCALE_TEST_USAGE_TIMEOUT_MS}'`));
        const result = await tx.execute<{
          'QUERY PLAN': [{ Plan: PlanNode; 'Execution Time': number }];
        }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
        return result.rows[0]['QUERY PLAN'][0];
      });
      const metadata = findPlanNode(
        plan.Plan,
        node => node['Relation Name'] === 'microdollar_usage_metadata'
      );
      console.log('Busy session cutoff plan', {
        period,
        executionMs: plan['Execution Time'],
        rows: plan.Plan['Actual Rows'],
        metadataScan: metadata?.['Node Type'],
        metadataLoops: metadata?.['Actual Loops'],
      });
      expect(plan.Plan['Actual Rows']).toBe(turns / 10);
    }

    for (const period of [TURN_PERIOD, week]) {
      const comparison = await withUsageQueryTimeout(() =>
        getTurnComparison({ organizationId: orgId, period, rules: { minimumGroupTurns: 0 } }, ROUTE)
      );
      expect(comparison.display.groups).toEqual([
        expect.objectContaining({ closedTurns: turns, costMicrodollars: turns * 100 }),
      ]);
      expect(comparison.internal.coverage).toMatchObject({
        closedTurns: turns,
        unmatchedTurns: 0,
        turnsWithUsageCutOff: turns / 10,
      });
      expect(comparison.internal.coverage.partiallyMatchedTurns.turns).toBe(0);
    }
  }, 180_000);
});
