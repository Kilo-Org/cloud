import { describe, expect, jest, test } from '@jest/globals';
import { eq, SQL, sql } from 'drizzle-orm';

import {
  microdollar_usage,
  microdollar_usage_metadata,
  session_closed_turns,
} from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  closedTurnsSql,
  getTurnComparison,
  readTurnRows,
  turnCutOffRead,
  turnReadWindow,
  turnUsageCutOffSql,
} from './turn-row-source';
import {
  aggregatedRows,
  closeTurn,
  findPlanNode,
  label,
  orgId,
  otherOrgId,
  PERIOD,
  ROUTE,
  SCALE_TEST_USAGE_TIMEOUT_MS,
  SEVEN_DAYS_MS,
  session,
  usage,
  userId,
  withUsageQueryTimeout,
  type PlanNode,
} from './turn-row-source.test-helpers';

describe('continuations closed before their turn', () => {
  const TURN_PERIOD = { start: '2026-12-08T00:00:00.000Z', end: '2026-12-09T00:00:00.000Z' };
  const CONTINUATION_PERIOD = {
    start: '2026-12-05T00:00:00.000Z',
    end: '2026-12-06T00:00:00.000Z',
  };

  async function turnWithEarlyContinuation() {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-05T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      closedAt: '2026-12-08T05:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c'],
    });
  }

  test("counts the turn once in its own period, with its continuation's earlier usage", async () => {
    await turnWithEarlyContinuation();
    const continuationUsage = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 1000,
    });
    const turnUsage = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_t',
      createdAt: '2026-12-08T04:00:00.000Z',
      cost: 200,
    });
    await usage({
      sessionId: 's2',
      clientRequestId: 'msg_other',
      createdAt: '2026-12-05T09:45:00.000Z',
      cost: 7,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.closedTurnsAvailableSince).toBe('2026-12-05T10:00:00.000Z');
    expect(rows.closedTurns).toEqual([
      expect.objectContaining({
        turnMessageId: 'msg_t',
        closedAt: '2026-12-08T05:00:00.000Z',
        continuationMessageIds: ['msg_c'],
        usageStartAt: '2026-12-04T10:00:00.000Z',
      }),
    ]);
    expect(rows.usage.map(row => row.id).sort()).toEqual([continuationUsage, turnUsage].sort());

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({
        selection: 'manual',
        closedTurns: 1,
        answerRequests: 2,
        costMicrodollars: 1200,
      }),
    ]);
    const { coverage } = comparison.internal;
    expect(coverage).toMatchObject({
      closedTurns: 1,
      unmatchedTurns: 0,
      answerRequests: 2,
      turnsWithUsageCutOff: 0,
    });
    expect(coverage.partiallyMatchedTurns.turns).toBe(0);
    expect(coverage.unmatchedErrorUsage).toEqual({ requests: 0, costMicrodollars: 0 });
    expect(coverage.classifierUsage).toEqual({ requests: 0, costMicrodollars: 0 });
    for (const bucket of Object.values(coverage.unmatchedAnswerUsage)) {
      expect(bucket).toEqual({ requests: 0, costMicrodollars: 0 });
    }
  });

  test("counts no turn from the continuation in the continuation's own period", async () => {
    await turnWithEarlyContinuation();

    const rows = await readTurnRows({ organizationId: orgId, period: CONTINUATION_PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([]);
  });

  test("reads no usage from more than one lookback before the oldest continuation's close", async () => {
    await turnWithEarlyContinuation();
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-04T09:59:59.999Z',
      cost: 5,
    });
    const atBound = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-04T10:00:00.000Z',
      cost: 1000,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.usage.map(row => row.id)).toEqual([atBound]);

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, costMicrodollars: 1000 }),
    ]);
  });

  test("reads older usage only of the widened turn's own user and session", async () => {
    await turnWithEarlyContinuation();
    const other = (await insertTestUser()).id;
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      kiloUserId: other,
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
    });
    await closeTurn({ sessionId: 's3', turnMessageId: 'msg_s3', closedAt: '2026-12-08T07:00:00Z' });
    const continuationUsage = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 1000,
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      kiloUserId: other,
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 3,
    });
    await usage({
      sessionId: 's3',
      clientRequestId: 'msg_s3',
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 7,
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      organizationId: otherOrgId,
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 11,
    });
    const otherLookback = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_t',
      kiloUserId: other,
      createdAt: '2026-12-07T12:00:00.000Z',
      cost: 13,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);

    expect(rows.usage.map(row => row.id).sort()).toEqual([continuationUsage, otherLookback].sort());
    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 2, costMicrodollars: 1013 }),
    ]);
    expect(comparison.internal.coverage.unmatchedTurns).toBe(1);
  });

  test('reads older usage of each widened user and session pair, not of crossed pairs', async () => {
    await turnWithEarlyContinuation();
    const other = (await insertTestUser()).id;
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_c2',
      kiloUserId: other,
      closedAt: '2026-12-05T11:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_t2',
      kiloUserId: other,
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c2'],
    });
    const widened = [
      await usage({ sessionId: 's1', clientRequestId: 'msg_c', createdAt: '2026-12-05T09:30:00Z' }),
      await usage({
        sessionId: 's2',
        clientRequestId: 'msg_c2',
        kiloUserId: other,
        createdAt: '2026-12-05T10:30:00Z',
      }),
    ];
    await usage({ sessionId: 's2', clientRequestId: 'msg_c2', createdAt: '2026-12-05T10:30:00Z' });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      kiloUserId: other,
      createdAt: '2026-12-05T09:30:00Z',
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => turn.usageStartAt).sort()).toEqual([
      '2026-12-04T10:00:00.000Z',
      '2026-12-04T11:00:00.000Z',
    ]);
    expect(rows.usage.map(row => row.id).sort()).toEqual([...widened].sort());
  });

  const beforeSplit = '2026-12-06T23:59:59.000Z';
  const afterSplit = '2026-12-07T00:00:01.000Z';
  test.each([
    { createdAt: beforeSplit, metadataCreatedAt: afterSplit, cost: 30000 },
    { createdAt: afterSplit, metadataCreatedAt: beforeSplit, cost: 40000 },
  ])(
    'matches usage at $createdAt across the widened metadata boundary exactly once',
    async attempt => {
      await turnWithEarlyContinuation();
      const request = { sessionId: 's1', clientRequestId: 'msg_c', ...attempt };
      const id = await usage(request);
      await usage({ ...request, organizationId: otherOrgId, cost: 90000 });
      // The older slice must still reject the wrong user or session even with newer metadata.
      const older = { ...request, createdAt: beforeSplit, metadataCreatedAt: afterSplit };
      await usage({ ...older, kiloUserId: (await insertTestUser()).id });
      await usage({ ...older, sessionId: 's2' });

      const input = { organizationId: orgId, period: TURN_PERIOD };
      const rows = await readTurnRows(input, ROUTE);
      expect(rows.usage).toMatchObject([
        {
          id,
          kiloUserId: userId,
          organizationId: orgId,
          sessionId: 's1',
          clientRequestId: 'msg_c',
          createdAt: attempt.createdAt,
          costMicrodollars: attempt.cost,
        },
      ]);
      const comparison = await getTurnComparison(
        { ...input, rules: { minimumGroupTurns: 0 } },
        ROUTE
      );
      expect(comparison.display.groups).toMatchObject([
        { closedTurns: 1, answerRequests: 1, costMicrodollars: attempt.cost },
      ]);
    }
  );

  test('returns each usage row once, so matched and unmatched cost add up to the usage', async () => {
    await turnWithEarlyContinuation();
    const costs = [
      { clientRequestId: 'msg_c', createdAt: '2026-12-05T09:30:00.000Z', cost: 1000 },
      { clientRequestId: 'msg_t', createdAt: '2026-12-06T23:59:59.999Z', cost: 3 },
      { clientRequestId: 'msg_t', createdAt: '2026-12-07T00:00:00.000Z', cost: 5 },
      { clientRequestId: 'msg_t', createdAt: '2026-12-07T12:00:00.000Z', cost: 7 },
      { clientRequestId: 'msg_t', createdAt: '2026-12-08T04:00:00.000Z', cost: 200 },
      { clientRequestId: 'msg_none', createdAt: '2026-12-08T04:30:00.000Z', cost: 11 },
    ];
    const ids = [];
    for (const row of costs) ids.push(await usage({ sessionId: 's1', ...row }));

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.usage.map(row => row.id).sort()).toEqual([...ids].sort());
    expect(rows.usage.reduce((sum, row) => sum + row.costMicrodollars, 0)).toBe(1226);

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    const matched = comparison.display.groups.reduce(
      (sum, group) => sum + group.costMicrodollars,
      0
    );
    const unmatched = Object.values(comparison.internal.coverage.unmatchedAnswerUsage).reduce(
      (sum, bucket) => sum + bucket.costMicrodollars,
      0
    );
    expect(matched).toBe(1215);
    expect(unmatched).toBe(11);
  });

  test('gives lookback usage that a widened and an unwidened turn both list to neither turn', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_old',
      closedAt: '2026-12-03T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-08T01:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_a',
      closedAt: '2026-12-08T05:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c', 'msg_old'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_b',
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c'],
    });
    const lookback = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-07T12:00:00.000Z',
      cost: 17,
    });
    const widened = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-03T09:00:00.000Z',
      cost: 19,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(
      rows.closedTurns.map(turn => [turn.turnMessageId, turn.usageStartAt ?? null]).sort()
    ).toEqual([
      ['msg_a', '2026-12-02T10:00:00.000Z'],
      ['msg_b', null],
    ]);
    expect(rows.usage.map(row => row.id).sort()).toEqual([lookback, widened].sort());

    // Within the period's usage window both turns' windows hold the lookback row, so it matches
    // both and is shared: under the default rule both turns are partially matched and in no
    // group. The older row lies only in the widened turn's window, so it matches that turn alone,
    // but the turn is already marked as sharing usage.
    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([]);
    expect(comparison.internal.coverage.partiallyMatchedTurns).toEqual({
      turns: 2,
      requests: 1,
      costMicrodollars: 19,
    });
    expect(comparison.internal.coverage.unmatchedAnswerUsage.ambiguousTurn).toEqual({
      requests: 0,
      costMicrodollars: 0,
    });
  });

  test('reads continuation usage from at most seven days before the period, inclusive', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-02T00:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      closedAt: '2026-12-08T05:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c'],
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-11-30T23:59:59.999Z',
      cost: 5,
    });
    const atCap = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-01T00:00:00.000Z',
      cost: 1000,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([
      expect.objectContaining({ turnMessageId: 'msg_t', usageStartAt: '2026-12-01T00:00:00.000Z' }),
    ]);
    expect(rows.usage.map(row => row.id)).toEqual([atCap]);
  });

  test('reads no usage of a continuation closed long before the seven-day cap', async () => {
    await turnWithEarlyContinuation();
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_c',
      closedAt: '2026-09-19T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_t',
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_old_c'],
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-09-19T09:30:00.000Z',
      cost: 50,
    });
    const continuationUsage = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 1000,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);

    expect(
      rows.closedTurns.map(turn => [turn.turnMessageId, turn.usageStartAt ?? null]).sort()
    ).toEqual([
      ['msg_old_t', '2026-12-01T00:00:00.000Z'],
      ['msg_t', '2026-12-04T10:00:00.000Z'],
    ]);
    expect(rows.usage.map(row => row.id)).toEqual([continuationUsage]);

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, costMicrodollars: 1000 }),
    ]);
    expect(comparison.internal.coverage.unmatchedTurns).toBe(1);
    // Only msg_old_t, whose only usage is 80 days old, has usage older than the cap.
    expect(rows.closedTurns.filter(turn => turn.usageCutOff)).toEqual([
      expect.objectContaining({ turnMessageId: 'msg_old_t' }),
    ]);
    expect(comparison.internal.coverage.turnsWithUsageCutOff).toBe(1);
  });

  test('counts a turn with eligible usage and usage older than the cap once, spend unchanged', async () => {
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_c',
      closedAt: '2026-09-19T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_t',
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_old_c'],
    });
    const eligible = await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_t',
      createdAt: '2026-12-08T05:00:00.000Z',
      cost: 300,
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-09-19T09:30:00.000Z',
      cost: 50,
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-09-19T09:40:00.000Z',
      cost: 60,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.usage.map(row => row.id)).toEqual([eligible]);
    expect(rows.closedTurns).toEqual([
      expect.objectContaining({ turnMessageId: 'msg_old_t', usageCutOff: true }),
    ]);

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, answerRequests: 1, costMicrodollars: 300 }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({
      closedTurns: 1,
      unmatchedTurns: 0,
      turnsWithUsageCutOff: 1,
    });
  });

  test('counts no cut-off for older usage the turn would not match', async () => {
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_c',
      closedAt: '2026-09-19T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_t',
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_old_c'],
    });
    const other = await insertTestUser();
    // Before the turn's uncapped start, at the cap, and by another session, message, user,
    // organization or the classifier.
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-09-18T09:00:00Z',
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-12-01T00:00:00Z',
    });
    await usage({
      sessionId: 's_x',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-10-01T00:00:00Z',
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_x',
      createdAt: '2026-10-01T00:00:00Z',
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      kiloUserId: other.id,
      createdAt: '2026-10-01T00:00:00Z',
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      organizationId: otherOrgId,
      createdAt: '2026-10-01T00:00:00Z',
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      model: ROUTING_CLASSIFIER_MODEL,
      createdAt: '2026-10-01T00:00:00Z',
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.closedTurns).toEqual([expect.objectContaining({ turnMessageId: 'msg_old_t' })]);
    expect(rows.closedTurns[0]).not.toHaveProperty('usageCutOff');

    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_t',
      createdAt: '2026-11-30T23:59:59.999Z',
    });
    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    // The turn's own message id is one of its ids, so its usage just before the cap is cut off;
    // the usage at the cap is read and matched.
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, answerRequests: 1 }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({
      closedTurns: 1,
      unmatchedTurns: 0,
      turnsWithUsageCutOff: 1,
    });
  });

  test('counts no cut-off for an unshortened turn with usage of its ids before the cap', async () => {
    await turnWithEarlyContinuation();
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_c',
      closedAt: '2026-09-19T10:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's_old',
      turnMessageId: 'msg_old_t',
      closedAt: '2026-12-08T06:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_old_c'],
    });
    await usage({
      sessionId: 's_old',
      clientRequestId: 'msg_old_c',
      createdAt: '2026-09-19T09:30:00.000Z',
    });
    // msg_t's window starts on 2026-12-04, after the cap, so the cap does not shorten it; usage
    // of its continuation's id just before the cap is outside its window, not cut off.
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-11-30T12:00:00.000Z',
      cost: 7,
    });
    const eligible = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_c',
      createdAt: '2026-12-05T09:30:00.000Z',
      cost: 1000,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(rows.usage.map(row => row.id)).toEqual([eligible]);
    expect(
      rows.closedTurns.map(turn => [turn.turnMessageId, turn.usageCutOff ?? false]).sort()
    ).toEqual([
      ['msg_old_t', true],
      ['msg_t', false],
    ]);

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, costMicrodollars: 1000 }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({
      closedTurns: 2,
      unmatchedTurns: 1,
      turnsWithUsageCutOff: 1,
    });
  });

  async function deepAndShallowShortenedTurns(kiloUserId = userId) {
    // Both windows are shortened by the cap (2026-12-01): msg_deep's uncapped start is
    // 2026-09-18T10:00, msg_shallow's 2026-11-19T10:00, so the check starts at the deeper one.
    for (const [turn, continuation, closedAt] of [
      ['msg_deep', 'msg_deep_c', '2026-09-19T10:00:00.000Z'],
      ['msg_shallow', 'msg_shallow_c', '2026-11-20T10:00:00.000Z'],
    ]) {
      await closeTurn({
        sessionId: 's_cut',
        turnMessageId: continuation,
        kiloUserId,
        closedAt,
        auto: false,
      });
      await closeTurn({
        sessionId: 's_cut',
        turnMessageId: turn,
        kiloUserId,
        closedAt: '2026-12-08T06:00:00.000Z',
        auto: false,
        continuationMessageIds: [continuation],
      });
    }
  }

  test('returns the same report with an unavailable count when the cutoff probe times out', async () => {
    await deepAndShallowShortenedTurns();
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_deep',
      createdAt: '2026-12-08T03:00:00.000Z',
    });
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_deep_c',
      createdAt: '2026-09-19T09:30:00.000Z',
    });
    const input = { organizationId: orgId, period: TURN_PERIOD, rules: { minimumGroupTurns: 0 } };
    const baseline = await getTurnComparison(input, ROUTE);
    expect(baseline.internal.coverage.turnsWithUsageCutOff).toBe(1);

    // Make only the optional statement slow. PostgreSQL cancels it and aborts its savepoint.
    const render = SQL.prototype.toQuery;
    const spy = jest.spyOn(SQL.prototype, 'toQuery').mockImplementation(function (
      this: SQL,
      config
    ) {
      const statement = render.call(this, config);
      if (!statement.sql.includes('older AS MATERIALIZED')) return statement;
      return render.call(sql`SELECT pg_sleep(3)`, config);
    });
    try {
      const report = await getTurnComparison(input, ROUTE);
      expect(report).toEqual({
        ...baseline,
        internal: {
          ...baseline.internal,
          coverage: { ...baseline.internal.coverage, turnsWithUsageCutOff: null },
        },
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("counts a cut-off only within each turn's own start when a deeper turn widens the check", async () => {
    await deepAndShallowShortenedTurns();
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_deep_c',
      createdAt: '2026-09-19T09:30:00.000Z',
    });
    // Within the check's range but before msg_shallow's own start, by message id and usage time.
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow_c',
      createdAt: '2026-10-15T00:00:00.000Z',
    });
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow',
      createdAt: '2026-11-19T09:59:59.999Z',
    });
    // The metadata time of one is after msg_shallow's start, the usage time of the other.
    const metadataLater = await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow_c',
      createdAt: '2026-11-19T09:00:00.000Z',
    });
    await db
      .update(microdollar_usage_metadata)
      .set({ created_at: '2026-11-25T00:00:00.000Z' })
      .where(eq(microdollar_usage_metadata.id, metadataLater));
    const usageLater = await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow',
      createdAt: '2026-11-25T00:00:00.000Z',
    });
    await db
      .update(microdollar_usage_metadata)
      .set({ created_at: '2026-11-19T09:00:00.000Z' })
      .where(eq(microdollar_usage_metadata.id, usageLater));

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(
      rows.closedTurns.map(turn => [turn.turnMessageId, turn.usageCutOff ?? false]).sort()
    ).toEqual([
      ['msg_deep', true],
      ['msg_shallow', false],
    ]);

    // A later request of an id that also has requests before the turn's start.
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow',
      createdAt: '2026-11-19T10:00:00.000Z',
    });
    const later = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(later.closedTurns.every(turn => turn.usageCutOff)).toBe(true);
  });

  test("checks cut-off usage of only the turn user's own requests in a shared session", async () => {
    await deepAndShallowShortenedTurns();
    const other = (await insertTestUser()).id;
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_deep_c',
      createdAt: '2026-09-19T09:30:00.000Z',
    });
    await usage({
      sessionId: 's_cut',
      clientRequestId: 'msg_shallow_c',
      createdAt: '2026-10-15T00:00:00.000Z',
    });
    // Another user's requests in the same session, named by msg_shallow's ids, within its window.
    for (const clientRequestId of ['msg_shallow', 'msg_shallow_c', 'msg_shallow_c']) {
      await usage({
        sessionId: 's_cut',
        clientRequestId,
        kiloUserId: other,
        createdAt: '2026-11-25T00:00:00.000Z',
      });
    }

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);
    expect(
      rows.closedTurns.map(turn => [turn.turnMessageId, turn.usageCutOff ?? false]).sort()
    ).toEqual([
      ['msg_deep', true],
      ['msg_shallow', false],
    ]);

    const closed = await db.execute<Parameters<typeof turnCutOffRead>[0][number]>(
      closedTurnsSql(orgId, turnReadWindow(TURN_PERIOD))
    );
    const read = turnCutOffRead(closed.rows, turnReadWindow(TURN_PERIOD));
    if (read === null) throw new Error('expected a cut-off check');
    expect(read.probes).toHaveLength(4);
    const explained = await db.execute<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${turnUsageCutOffSql(orgId, read.cutOffStart, read.cutOffEnd, read.probes)}`
    );
    const older = findPlanNode(
      explained.rows[0]['QUERY PLAN'][0].Plan,
      node => node['Subplan Name'] === 'CTE older'
    );
    if (older === undefined) throw new Error('expected the older CTE in the plan');
    // One aggregate row per key of the turns' user, from that user's two requests only.
    expect(older['Actual Rows']).toBe(2);
    expect(aggregatedRows(older)).toBe(2);
  });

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

  test('keeps the period window for a turn whose continuation closed within it', async () => {
    await closeTurn({
      sessionId: 's0',
      turnMessageId: 'msg_first',
      closedAt: '2026-12-01T00:00:00Z',
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-08T01:00:00.000Z',
      auto: false,
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      closedAt: '2026-12-08T05:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_c'],
    });
    await usage({ sessionId: 's1', clientRequestId: 'msg_t', createdAt: '2026-12-06T23:00:00Z' });

    const rows = await readTurnRows({ organizationId: orgId, period: TURN_PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([
      expect.objectContaining({ turnMessageId: 'msg_t', continuationMessageIds: ['msg_c'] }),
    ]);
    expect(rows.closedTurns[0]).not.toHaveProperty('usageStartAt');
    expect(rows.usage).toEqual([]);
  });
});

describe('getTurnComparison', () => {
  test('counts one turn and 7 cents from 3 and 4 cents in A, excluding 9 cents in B', async () => {
    const sessionId = 'switched';
    const clientRequestId = 'req-abc-123';
    await closeTurn({
      sessionId,
      turnMessageId: clientRequestId,
      auto: false,
      continuationMessageIds: ['resume'],
    });
    await closeTurn({
      sessionId,
      turnMessageId: 'resume',
      auto: false,
      closedAt: '2026-12-07T11:00:00.000Z',
    });
    await usage({ sessionId, clientRequestId, cost: 30_000 });
    await usage({ sessionId, clientRequestId, cost: 40_000 });
    await usage({ sessionId, clientRequestId, cost: 90_000, organizationId: otherOrgId });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.closedTurns).toHaveLength(1);
    expect(rows.usage.map(row => row.costMicrodollars).sort()).toEqual([30_000, 40_000]);
    expect(rows.usage.map(row => row.clientRequestId)).toEqual([clientRequestId, clientRequestId]);
    const report = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(report.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, answerRequests: 2, costMicrodollars: 70_000 }),
    ]);
    expect(report.internal.coverage).toMatchObject({ closedTurns: 1, unmatchedTurns: 0 });
  });

  test('preserves stored request IDs and keeps child and root sessions separate', async () => {
    const clientRequestId = 'req-abc-123';
    await closeTurn({ sessionId: 'root', turnMessageId: clientRequestId, auto: false });
    await usage({ sessionId: 'root', clientRequestId, cost: 70_000 });
    const child = await usage({ sessionId: 'child', clientRequestId, cost: 40_000 });
    await db
      .update(microdollar_usage_metadata)
      .set({ parent_session_id: 'root' })
      .where(eq(microdollar_usage_metadata.id, child));
    await usage({ sessionId: 'root', clientRequestId: ' req-abc-123 ', cost: 30_000 });
    const report = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(report.display.groups).toEqual([
      expect.objectContaining({ closedTurns: 1, answerRequests: 1, costMicrodollars: 70_000 }),
    ]);
    expect(report.internal.coverage.unmatchedAnswerUsage).toMatchObject({
      noTurnInOtherSessions: { requests: 1, costMicrodollars: 40_000 },
      noTurnInSessionWithTurns: { requests: 1, costMicrodollars: 30_000 },
    });
  });

  test('feeds the comparison core: cost per turn, labels, classifier and close reasons', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_auto',
      continuationMessageIds: ['msg_auto_2'],
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_auto',
      alias: 'kilo-auto/frontier',
      taskType: TASK_TYPE_CODES.debugging,
      cost: 200,
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_auto',
      alias: 'kilo-auto/frontier',
      taskType: TASK_TYPE_CODES.debugging,
      cost: 50,
      hasError: true,
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_auto_2',
      alias: 'kilo-auto/frontier',
      taskType: TASK_TYPE_CODES.debugging,
      cost: 100,
      createdAt: '2026-12-06T12:00:00.000Z',
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_auto',
      model: ROUTING_CLASSIFIER_MODEL,
      alias: 'kilo-auto/frontier',
      cost: 7,
    });

    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_manual',
      auto: false,
      reason: 'interrupted',
    });
    const manual = await usage({ sessionId: 's2', clientRequestId: 'msg_manual', cost: 90 });
    await label({ usageIds: [manual], sessionId: 's2', taskType: TASK_TYPE_CODES.debugging });

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 1 } },
      ROUTE
    );

    expect(comparison.display.groups).toEqual([
      expect.objectContaining({
        selection: 'autoFrontier',
        taskType: 'debugging',
        closedTurns: 1,
        completedTurns: 1,
        answerRequests: 2,
        costMicrodollars: 350,
        errorRequests: 1,
        errorCostMicrodollars: 50,
      }),
      expect.objectContaining({
        selection: 'manual',
        taskType: 'debugging',
        closedTurns: 1,
        completedTurns: 0,
        costMicrodollars: 90,
      }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({
      closedTurns: 2,
      completedTurns: 1,
      unmatchedTurns: 0,
      classifierUsage: { requests: 1, costMicrodollars: 7 },
      labelledAnswerRequests: 3,
    });
  });

  test('reports CLI usage without a client request id as unmatched, and links usage that has one', async () => {
    await closeTurn({ sessionId: 'cli', turnMessageId: 'msg_cli', auto: false });
    await usage({ sessionId: 'cli', clientRequestId: null, cost: 80 });
    await closeTurn({ sessionId: 'web', turnMessageId: 'msg_web', auto: false });
    await usage({ sessionId: 'web', clientRequestId: 'msg_web', cost: 30 });
    await usage({ sessionId: 'erased', clientRequestId: 'msg_gone', cost: 5 });

    const comparison = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );

    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ selection: 'manual', taskType: 'unknown', costMicrodollars: 30 }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({
      closedTurns: 2,
      unmatchedTurns: 1,
      unmatchedAnswerUsage: {
        missingClientRequestId: { requests: 1, costMicrodollars: 80 },
        noTurnInOtherSessions: { requests: 1, costMicrodollars: 5 },
      },
    });
  });

  test('hides groups below the default minimum and leaves another organization out', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a' });
    await usage({ sessionId: 's1', clientRequestId: 'msg_a', alias: 'kilo-auto/efficient' });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_b', organizationId: otherOrgId });
    await usage({ sessionId: 's2', clientRequestId: 'msg_b', organizationId: otherOrgId });

    const comparison = await getTurnComparison({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(comparison.display.groups).toEqual([]);
    expect(comparison.internal.suppressed).toEqual({ groups: 1, closedTurns: 1 });
    expect(comparison.internal.coverage.closedTurns).toBe(1);
  });
});
