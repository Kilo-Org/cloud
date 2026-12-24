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
});
