import { describe, expect, jest, test } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { v7 } from 'uuid';

import {
  manual_request_label_attempts,
  session_closed_turns,
  type SessionClosedTurnReason,
} from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  canonicalOrganizationId,
  closedTurnsSql,
  getTurnComparison,
  InvalidOrganizationIdError,
  readTurnRows,
  turnReadWindow,
  turnUsageSql,
} from './turn-row-source';
import {
  closeTurn,
  executedPartitions,
  IN_PERIOD,
  label,
  orgId,
  otherOrgId,
  PERIOD,
  ROUTE,
  SEVEN_DAYS_MS,
  session,
  usage,
  userId,
  userNumericId,
  type PlanNode,
} from './turn-row-source.test-helpers';

describe('turnReadWindow', () => {
  test('starts the usage window one day before the period', () => {
    expect(turnReadWindow(PERIOD)).toEqual({
      usageStart: '2026-12-06T00:00:00.000Z',
      start: PERIOD.start,
      end: PERIOD.end,
    });
  });

  test('accepts exactly seven days and rejects longer or empty periods', () => {
    const start = Date.parse(PERIOD.start);
    const end = (ms: number) => new Date(start + ms).toISOString();
    expect(() => turnReadWindow({ start: PERIOD.start, end: end(SEVEN_DAYS_MS) })).not.toThrow();
    expect(() => turnReadWindow({ start: PERIOD.start, end: end(SEVEN_DAYS_MS + 1) })).toThrow(
      'period must not be longer than 7 days'
    );
    expect(() => turnReadWindow({ start: PERIOD.start, end: PERIOD.start })).toThrow(
      'period start must be before its end'
    );
    expect(() => turnReadWindow({ start: 'nope', end: PERIOD.end })).toThrow();
  });
});

describe('readTurnRows', () => {
  test('joins closed turns to usage attempts and their request labels', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a', continuationMessageIds: ['msg_c'] });
    const answer = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_a',
      alias: 'kilo-auto/efficient',
      taskType: TASK_TYPE_CODES.debugging,
      cost: 300,
    });
    const manualFirst = await usage({ sessionId: 's1', clientRequestId: 'msg_c', cost: 40 });
    const manualRetry = await usage({ sessionId: 's1', clientRequestId: 'msg_c', cost: 60 });
    await label({ usageIds: [manualFirst, manualRetry], sessionId: 's1' });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([
      {
        kiloUserId: userId,
        sessionId: 's1',
        turnMessageId: 'msg_a',
        organizationId: orgId,
        closedAt: IN_PERIOD,
        reason: 'completed',
        auto: true,
        continuationMessageIds: ['msg_c'],
      },
    ]);
    const byId = new Map(rows.usage.map(row => [row.id, row]));
    expect(byId.get(answer)).toEqual({
      id: answer,
      kiloUserId: userId,
      organizationId: orgId,
      createdAt: '2026-12-07T09:00:00.000Z',
      costMicrodollars: 300,
      hasError: false,
      model: 'acme/model',
      autoModel: 'kilo-auto/efficient',
      sessionId: 's1',
      clientRequestId: 'msg_a',
      taskTypeCode: TASK_TYPE_CODES.debugging,
    });
    expect(byId.get(manualRetry)).toMatchObject({ autoModel: null, clientRequestId: 'msg_c' });
    expect(rows.labelAttempts).toHaveLength(2);
    expect(new Set(rows.labelAttempts.map(attempt => attempt.usageId))).toEqual(
      new Set([manualFirst, manualRetry])
    );
    expect(rows.requestLabels).toEqual([
      {
        kiloUserId: userId,
        requestClaim: rows.labelAttempts[0].requestClaim,
        status: 'labelled',
        taskTypeCode: TASK_TYPE_CODES.refactoring,
      },
    ]);
  });

  test('reads only the organization, its period and the usage lookback', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_in' });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_start', closedAt: PERIOD.start });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_end', closedAt: PERIOD.end });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_before',
      closedAt: '2026-12-06T23:59:59.999Z',
    });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_other', organizationId: otherOrgId });
    await closeTurn({ sessionId: 's3', turnMessageId: 'msg_personal', organizationId: null });

    const lookback = await usage({
      sessionId: 's1',
      clientRequestId: 'msg_in',
      createdAt: '2026-12-06T00:00:00.000Z',
    });
    await usage({
      sessionId: 's1',
      clientRequestId: 'msg_in',
      createdAt: '2026-12-05T23:59:59.999Z',
    });
    await usage({ sessionId: 's1', clientRequestId: 'msg_in', createdAt: PERIOD.end });
    await usage({ sessionId: 's2', clientRequestId: 'msg_other', organizationId: otherOrgId });
    await usage({ sessionId: 's3', clientRequestId: 'msg_personal', organizationId: null });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => turn.turnMessageId).sort()).toEqual([
      'msg_in',
      'msg_start',
    ]);
    expect(rows.usage.map(row => row.id)).toEqual([lookback]);
  });

  test("counts a resumed continuation's close as part of the turn it continues", async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      reason: 'interrupted',
      auto: false,
      continuationMessageIds: ['msg_c', 'msg_d'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T11:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_d'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_d',
      closedAt: '2026-12-08T05:00:00.000Z',
      auto: false,
      continuationMessageIds: ['msg_e'],
    });
    await usage({ sessionId: 's1', clientRequestId: 'msg_t', cost: 10 });
    await usage({ sessionId: 's1', clientRequestId: 'msg_c', cost: 20 });
    await usage({ sessionId: 's1', clientRequestId: 'msg_e', cost: 40 });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([
      expect.objectContaining({
        turnMessageId: 'msg_t',
        closedAt: IN_PERIOD,
        reason: 'interrupted',
        continuationMessageIds: ['msg_c', 'msg_d', 'msg_e'],
      }),
    ]);
    const comparison = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(comparison.display.groups).toEqual([
      expect.objectContaining({ selection: 'manual', closedTurns: 1, costMicrodollars: 70 }),
    ]);
    expect(comparison.internal.coverage).toMatchObject({ closedTurns: 1, unmatchedTurns: 0 });
  });

  test('leaves out a continuation close whose turn closed before the period', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t',
      closedAt: '2026-12-06T23:00:00.000Z',
      continuationMessageIds: ['msg_c'],
    });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_c' });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([]);
  });

  test('keeps a turn listed as a continuation only in another session or by another user', async () => {
    const other = (await insertTestUser()).id;
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_t', continuationMessageIds: ['msg_c'] });
    await closeTurn({
      sessionId: 's9',
      turnMessageId: 'msg_u',
      kiloUserId: other,
      continuationMessageIds: ['msg_c'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_t2',
      continuationMessageIds: ['msg_c2'],
    });
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_x'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      kiloUserId: other,
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_y'],
    });
    await closeTurn({ sessionId: 's3', turnMessageId: 'msg_t', continuationMessageIds: ['msg_z'] });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    const turns = rows.closedTurns.map(turn => [
      turn.kiloUserId === other,
      turn.sessionId,
      turn.turnMessageId,
      turn.continuationMessageIds,
    ]);
    expect(turns).toEqual(
      expect.arrayContaining([
        [false, 's1', 'msg_t', ['msg_c']],
        [false, 's1', 'msg_t2', ['msg_c2']],
        [true, 's9', 'msg_u', ['msg_c']],
        [false, 's2', 'msg_c', ['msg_x']],
        [true, 's1', 'msg_c', ['msg_y']],
        [false, 's3', 'msg_t', ['msg_z']],
      ])
    );
    expect(turns).toHaveLength(6);
  });

  test('folds only rows of the same user when two users share a session and message ids', async () => {
    const other = (await insertTestUser()).id;
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_t', continuationMessageIds: ['msg_c'] });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T11:00:00.000Z',
    });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_t', kiloUserId: other });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      kiloUserId: other,
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_y'],
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(
      rows.closedTurns
        .map(turn => [turn.kiloUserId === other, turn.turnMessageId, turn.continuationMessageIds])
        .sort()
    ).toEqual([
      [false, 'msg_t', ['msg_c']],
      [true, 'msg_c', ['msg_y']],
      [true, 'msg_t', []],
    ]);
  });

  test("keeps a continuation within its organization's own turns", async () => {
    await closeTurn({
      sessionId: 's5',
      turnMessageId: 'msg_m1',
      organizationId: otherOrgId,
      continuationMessageIds: ['msg_m2'],
    });
    await closeTurn({
      sessionId: 's5',
      turnMessageId: 'msg_m2',
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_m3'],
    });

    const own = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    const other = await readTurnRows({ organizationId: otherOrgId, period: PERIOD }, ROUTE);

    expect(own.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual([
      ['msg_m2', ['msg_m3']],
    ]);
    expect(
      other.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])
    ).toEqual([['msg_m1', ['msg_m2']]]);
  });

  test('returns once a turn that lists its own message id as a continuation', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_self',
      continuationMessageIds: ['msg_self', 'msg_c'],
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual(
      [['msg_self', ['msg_c', 'msg_self']]]
    );
  });

  test('keeps the earlier close, then the lower message id, of two rows that list each other', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_y',
      continuationMessageIds: ['msg_x'],
      closedAt: '2026-12-07T11:00:00.000Z',
    });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_x', continuationMessageIds: ['msg_y'] });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_q', continuationMessageIds: ['msg_p'] });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_p', continuationMessageIds: ['msg_q'] });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual(
      expect.arrayContaining([
        ['msg_x', ['msg_x', 'msg_y']],
        ['msg_p', ['msg_p', 'msg_q']],
      ])
    );
    expect(rows.closedTurns).toHaveLength(2);
  });

  test('folds a continuation into the row that lists it, whatever the close times and ids', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_z', continuationMessageIds: ['msg_a'] });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a', continuationMessageIds: ['msg_b'] });
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T09:00:00.000Z',
      continuationMessageIds: ['msg_d'],
    });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_t', continuationMessageIds: ['msg_c'] });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(
      rows.closedTurns.map(turn => [
        turn.sessionId,
        turn.turnMessageId,
        turn.continuationMessageIds,
      ])
    ).toEqual(
      expect.arrayContaining([
        ['s1', 'msg_z', ['msg_a', 'msg_b']],
        ['s2', 'msg_t', ['msg_c', 'msg_d']],
      ])
    );
    expect(rows.closedTurns).toHaveLength(2);
  });

  test('folds a chain of three rows into its first row', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c3',
      continuationMessageIds: ['msg_c2'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c2',
      continuationMessageIds: ['msg_c1'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c1',
      continuationMessageIds: ['msg_c0'],
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual(
      [['msg_c3', ['msg_c0', 'msg_c1', 'msg_c2']]]
    );
  });

  test('keeps the earliest close of three rows that list each other in a cycle', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_a',
      closedAt: '2026-12-07T10:00:00.000Z',
      continuationMessageIds: ['msg_c'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_b',
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_a'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T12:00:00.000Z',
      continuationMessageIds: ['msg_b'],
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual(
      [['msg_a', ['msg_a', 'msg_b', 'msg_c']]]
    );
  });

  test('folds a cycle that another cycle lists, even when it closed earlier', async () => {
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_r',
      closedAt: '2026-12-07T01:00:00.000Z',
      continuationMessageIds: ['msg_s'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_s',
      closedAt: '2026-12-07T02:00:00.000Z',
      continuationMessageIds: ['msg_r'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_p',
      closedAt: '2026-12-07T03:00:00.000Z',
      continuationMessageIds: ['msg_q', 'msg_r'],
    });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_q',
      closedAt: '2026-12-07T04:00:00.000Z',
      continuationMessageIds: ['msg_p'],
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns.map(turn => [turn.turnMessageId, turn.continuationMessageIds])).toEqual(
      [['msg_p', ['msg_p', 'msg_q', 'msg_r', 'msg_s']]]
    );
  });

  test("folds with the session's own rows from any time, and no other session's", async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a', continuationMessageIds: ['msg_c'] });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-11-20T00:00:00Z',
      continuationMessageIds: ['msg_d'],
    });
    for (let i = 0; i < 10; i++) {
      await closeTurn({
        sessionId: `s_other_${i}`,
        turnMessageId: 'msg_x',
        closedAt: '2026-12-01T00:00:00Z',
        continuationMessageIds: ['msg_a'],
      });
      await closeTurn({
        sessionId: `s_other_${i}`,
        turnMessageId: 'msg_c',
        closedAt: '2026-12-01T01:00:00Z',
        continuationMessageIds: ['msg_wrong'],
      });
    }

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.closedTurns).toEqual([
      expect.objectContaining({
        sessionId: 's1',
        turnMessageId: 'msg_a',
        continuationMessageIds: ['msg_c', 'msg_d'],
        usageStartAt: '2026-11-30T00:00:00.000Z',
      }),
    ]);
  });

  test('folds a 200-row chain spanning 50 days and a 1000-row cycle within a time bound', async () => {
    const chainRows = 200;
    const cycleRows = 1000;
    const id = (prefix: string, i: number) => `${prefix}_${String(i).padStart(4, '0')}`;
    const ids = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => id(prefix, i));
    const chainEnd = Date.parse('2026-12-07T12:00:00.000Z');
    const chainStep = (50 * 24 * 60 * 60 * 1000) / (chainRows - 1);
    const cycleStart = Date.parse('2026-12-07T01:00:00.000Z');
    const row = (sessionId: string, turnMessageId: string, closedAt: number, listed: string[]) => ({
      session_id: sessionId,
      kilo_user_id: userId,
      turn_message_id: turnMessageId,
      organization_id: orgId,
      closed_at: new Date(closedAt).toISOString(),
      reason: 'completed' as const,
      auto: true,
      continuation_message_ids: listed,
    });
    await session('s_chain');
    await session('s_cycle');
    await db
      .insert(session_closed_turns)
      .values([
        ...ids('chain', chainRows).map((turnMessageId, i) =>
          row(
            's_chain',
            turnMessageId,
            chainEnd - (chainRows - 1 - i) * chainStep,
            i === 0 ? [] : [id('chain', i - 1)]
          )
        ),
        ...ids('cycle', cycleRows).map((turnMessageId, i) =>
          row('s_cycle', turnMessageId, cycleStart + i * 60_000, [
            id('cycle', (i + cycleRows - 1) % cycleRows),
          ])
        ),
      ]);

    // Building every ancestor pair takes tens of seconds here; the derivation takes milliseconds.
    const started = performance.now();
    const closed = await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL statement_timeout = '3s'`);
      return tx.execute<{
        session_id: string;
        turn_message_id: string;
        continuation_message_ids: string[];
        continuations_closed_from: string | null;
      }>(closedTurnsSql(orgId, turnReadWindow(PERIOD)));
    });
    console.log(
      `closed turns of a 200-row chain and a 1000-row cycle: ${performance.now() - started} ms`
    );

    expect(
      closed.rows
        .map(turn => [
          turn.session_id,
          turn.turn_message_id,
          turn.continuation_message_ids,
          turn.continuations_closed_from,
        ])
        .sort()
    ).toEqual([
      [
        's_chain',
        id('chain', chainRows - 1),
        ids('chain', chainRows - 1),
        new Date(chainEnd - (chainRows - 1) * chainStep).toISOString(),
      ],
      [
        's_cycle',
        id('cycle', 0),
        ids('cycle', cycleRows),
        new Date(cycleStart + 60_000).toISOString(),
      ],
    ]);
    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.closedTurns.find(turn => turn.sessionId === 's_chain')?.usageStartAt).toBe(
      new Date(Date.parse(PERIOD.start) - SEVEN_DAYS_MS).toISOString()
    );
  });

  test('folds random listing graphs like the ancestor-pair rule', async () => {
    let seed = 20261217;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    const closeTimes = [
      '2026-12-05T10:00:00.000Z',
      '2026-12-07T01:00:00.000Z',
      '2026-12-07T02:00:00.000Z',
      '2026-12-07T02:00:00.000Z',
      '2026-12-07T23:00:00.000Z',
      '2026-12-08T03:00:00.000Z',
    ];
    type Row = { id: string; closedAt: string; ids: string[] };
    const graphs: Row[][] = [];
    for (let g = 0; g < 60; g++) {
      const size = 1 + random(7);
      const names = Array.from({ length: size }, (_, i) => `m${i}`);
      graphs.push(
        names.map(name => ({
          id: name,
          closedAt: closeTimes[random(closeTimes.length)],
          ids: [...names.filter(() => random(3) === 0), ...(random(4) === 0 ? ['x9'] : [])],
        }))
      );
    }
    for (const [g, rows] of graphs.entries()) {
      for (const row of rows) {
        await closeTurn({
          sessionId: `g${g}`,
          turnMessageId: row.id,
          closedAt: row.closedAt,
          continuationMessageIds: row.ids,
        });
      }
    }

    const key = (row: Row) => [row.closedAt, row.id].join(' ');
    const expected = graphs.flatMap((rows, g) => {
      const byId = new Map(rows.map(row => [row.id, row]));
      const listed = (row: Row) =>
        row.ids.filter(other => other !== row.id && byId.has(other)).map(other => byId.get(other)!);
      const reach = (from: Row) => {
        const seen = new Set<Row>([from]);
        const queue = [from];
        while (queue.length > 0) {
          for (const next of listed(queue.pop()!)) {
            if (!seen.has(next)) {
              seen.add(next);
              queue.push(next);
            }
          }
        }
        return seen;
      };
      const reaches = new Map(rows.map(row => [row, reach(row)]));
      const folded = (row: Row) =>
        rows.some(
          ancestor =>
            ancestor !== row &&
            reaches.get(ancestor)!.has(row) &&
            (!reaches.get(row)!.has(ancestor) || key(ancestor) < key(row))
        );
      return rows
        .filter(row => row.closedAt >= PERIOD.start && row.closedAt < PERIOD.end && !folded(row))
        .map(row => {
          const resumed = [...reaches.get(row)!];
          const others = resumed.filter(other => other !== row).map(other => other.closedAt);
          return [
            `g${g}`,
            row.id,
            [...new Set(resumed.flatMap(other => other.ids))].sort(),
            others.length === 0 ? null : others.sort()[0],
          ];
        });
    });

    const closed = await db.execute<{
      session_id: string;
      turn_message_id: string;
      continuation_message_ids: string[];
      continuations_closed_from: string | null;
    }>(closedTurnsSql(orgId, turnReadWindow(PERIOD)));
    const actual = closed.rows.map(row => [
      row.session_id,
      row.turn_message_id,
      row.continuation_message_ids,
      row.continuations_closed_from,
    ]);
    expect(expected.length).toBeGreaterThan(40);
    expect(actual.sort()).toEqual(expected.sort());
  });

  test('reads closed turns without a correlated subquery per turn', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_t', continuationMessageIds: ['msg_c'] });
    await closeTurn({
      sessionId: 's1',
      turnMessageId: 'msg_c',
      closedAt: '2026-12-07T11:00:00.000Z',
      continuationMessageIds: ['msg_d'],
    });
    await closeTurn({ sessionId: 's2', turnMessageId: 'msg_u' });

    const explained = await db.execute<{ 'QUERY PLAN': string }>(
      sql`EXPLAIN (COSTS OFF) ${closedTurnsSql(orgId, turnReadWindow(PERIOD))}`
    );
    const plan = explained.rows.map(row => row['QUERY PLAN']).join('\n');

    expect(plan).toContain('CTE resumed');
    expect(plan).not.toContain('SubPlan');
  });

  test('reads and groups an uppercase organization id like its lowercase form', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a', auto: false });
    await usage({ sessionId: 's1', clientRequestId: 'msg_a', cost: 30 });
    const input = { period: PERIOD, rules: { minimumGroupTurns: 0 } };

    const lower = await getTurnComparison({ ...input, organizationId: orgId }, ROUTE);
    const upper = await getTurnComparison({ ...input, organizationId: orgId.toUpperCase() }, ROUTE);

    expect(lower.display.groups).toEqual([
      expect.objectContaining({ selection: 'manual', closedTurns: 1, costMicrodollars: 30 }),
    ]);
    expect(upper).toEqual(lower);
    expect(
      await readTurnRows({ organizationId: orgId.toUpperCase(), period: PERIOD }, ROUTE)
    ).toEqual(await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE));
    await expect(
      getTurnComparison({ ...input, organizationId: 'not-a-uuid' }, ROUTE)
    ).rejects.toThrow(InvalidOrganizationIdError);
    expect(() => canonicalOrganizationId('not-a-uuid')).toThrow(new InvalidOrganizationIdError());
  });

  test("reports when the organization's closed turns start, whatever the period", async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_b', closedAt: '2026-12-05T08:00:00Z' });
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a', closedAt: '2026-12-03T10:00:00Z' });
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_other',
      organizationId: otherOrgId,
      closedAt: '2026-12-01T00:00:00Z',
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.closedTurns).toEqual([]);
    expect(rows.closedTurnsAvailableSince).toBe('2026-12-03T10:00:00.000Z');

    const empty = (await createOrganization('Empty Org', userId)).id;
    const comparison = await getTurnComparison({ organizationId: empty, period: PERIOD }, ROUTE);
    expect(comparison.closedTurnsAvailableSince).toBeNull();
    expect(
      (await getTurnComparison({ organizationId: orgId, period: PERIOD }, ROUTE))
        .closedTurnsAvailableSince
    ).toBe('2026-12-03T10:00:00.000Z');
  });

  test('reads every close reason', async () => {
    const reasons: SessionClosedTurnReason[] = ['completed', 'error', 'interrupted', 'superseded'];
    for (const reason of reasons) {
      await closeTurn({ sessionId: 's1', turnMessageId: `msg_${reason}`, reason });
    }
    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.closedTurns.map(turn => turn.reason).sort()).toEqual(reasons);
  });

  test('reads the market cost, as zero when not recorded', async () => {
    await usage({ sessionId: 's1', clientRequestId: 'msg_a', cost: 100, marketCost: 70 });
    await usage({ sessionId: 's1', clientRequestId: 'msg_b', cost: 100, marketCost: null });
    const rows = await readTurnRows(
      { organizationId: orgId, period: PERIOD, costSource: 'market' },
      ROUTE
    );
    expect(rows.usage.map(row => row.costMicrodollars).sort()).toEqual([0, 70]);
  });

  test("joins an attempt only to its own user's label for the claim", async () => {
    const other = (await insertTestUser()).id;
    const own = await usage({ sessionId: 's1', clientRequestId: 'msg_a' });
    const foreign = await usage({ sessionId: 's1', clientRequestId: 'msg_b' });
    const ownClaim = await label({ usageIds: [own], sessionId: 's1' });
    await label({
      usageIds: [foreign],
      sessionId: 's1',
      kiloUserId: other,
      attemptUserId: userId,
      taskType: TASK_TYPE_CODES.debugging,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.usage).toHaveLength(2);
    expect(rows.labelAttempts).toHaveLength(2);
    expect(rows.requestLabels).toEqual([
      {
        kiloUserId: userId,
        requestClaim: ownClaim,
        status: 'labelled',
        taskTypeCode: TASK_TYPE_CODES.refactoring,
      },
    ]);
  });

  test('follows a cross-month retry to the exact label and leaves a missing link unknown', async () => {
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    const claim = randomBytes(32);
    const sessionId = 'cross-month';
    const attempt = async (message: string, offset: number) => {
      await closeTurn({ sessionId, turnMessageId: message, auto: false });
      return usage({ sessionId, clientRequestId: message, id: v7({ msecs: boundary + offset }) });
    };
    const retry = await attempt('retry', 1);
    const later = await attempt('later', 2);
    const missing = await attempt('missing', 3);
    await label({
      usageIds: [retry],
      firstUsageId: v7({ msecs: boundary - 1 }),
      sessionId,
      claim,
    });
    await label({ usageIds: [later], sessionId, claim, taskType: TASK_TYPE_CODES.debugging });
    await db.insert(manual_request_label_attempts).values({
      usage_id: missing,
      created_at: new Date(boundary + 3).toISOString(),
      label_created_at: new Date(boundary - 2).toISOString(),
      user_numeric_id: await userNumericId(userId),
      request_claim: claim,
    });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.usage).toHaveLength(3);
    expect(rows.labelAttempts).toHaveLength(3);
    expect(rows.requestLabels).toHaveLength(2);
    const labels = new Map(rows.requestLabels.map(row => [row.requestClaim, row.taskTypeCode]));
    const byId = new Map(
      rows.labelAttempts.map(row => [row.usageId, labels.get(row.requestClaim)])
    );
    expect(byId.get(retry)).toBe(TASK_TYPE_CODES.refactoring);
    expect(byId.get(later)).toBe(TASK_TYPE_CODES.debugging);
    expect(byId.get(missing)).toBeUndefined();
    const report = await getTurnComparison(
      { organizationId: orgId, period: PERIOD, rules: { minimumGroupTurns: 0 } },
      ROUTE
    );
    expect(report.internal.coverage).toMatchObject({
      closedTurns: 3,
      labelledAnswerRequests: 2,
      unlabelledAnswerRequests: 1,
    });
  });

  test('a nested-loop lookup can prune each monthly label table', async () => {
    const attempt = await usage({ sessionId: 's1', clientRequestId: 'msg_a' });
    const claim = await label({ usageIds: [attempt], sessionId: 's1' });
    for (let i = 0; i < 20; i++) {
      const otherAttempt = await usage({
        sessionId: 's2',
        clientRequestId: 'msg_b',
        organizationId: otherOrgId,
      });
      await label({ usageIds: [otherAttempt], sessionId: 's2' });
    }

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(rows.labelAttempts).toEqual([
      { usageId: attempt, kiloUserId: userId, requestClaim: claim },
    ]);
    expect(rows.requestLabels).toEqual([
      expect.objectContaining({ kiloUserId: userId, requestClaim: claim, status: 'labelled' }),
    ]);

    const window = turnReadWindow(PERIOD);
    const explained = await db.transaction(async tx => {
      // Small fixtures plan hash or merge joins over every partition, so the nested-loop plan this
      // checks is forced; the planner chooses the plan of a real read.
      await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
      await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
      return tx.execute<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
        sql`EXPLAIN (ANALYZE, FORMAT JSON) ${turnUsageSql(orgId, window, 'cost')}`
      );
    });
    const scanned = executedPartitions(explained.rows[0]['QUERY PLAN'][0].Plan);
    expect(scanned.filter(name => name.startsWith('manual_request_label_attempts_'))).toHaveLength(
      1
    );
    expect(scanned.filter(name => name.startsWith('manual_request_labels_'))).toHaveLength(1);
  });

  test('passes a label attempt of another user and unlabelled claims through as stored', async () => {
    const other = (await insertTestUser()).id;
    const claimed = await usage({ sessionId: 's1', clientRequestId: 'msg_a' });
    const foreign = await usage({ sessionId: 's1', clientRequestId: 'msg_b' });
    await label({ usageIds: [claimed], sessionId: 's1', status: 'claimed' });
    await label({ usageIds: [foreign], sessionId: 's1', kiloUserId: other, attemptUserId: other });

    const rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);

    expect(rows.labelAttempts.find(attempt => attempt.usageId === foreign)?.kiloUserId).toBe(other);
    expect(
      rows.requestLabels.map(row => [row.kiloUserId, row.status, row.taskTypeCode]).sort()
    ).toEqual(
      [
        [other, 'labelled', TASK_TYPE_CODES.refactoring],
        [userId, 'claimed', null],
      ].sort()
    );
  });

  test('reads in one snapshot, so commits between its statements are not seen', async () => {
    await closeTurn({ sessionId: 's1', turnMessageId: 'msg_a' });
    const before = await usage({ sessionId: 's1', clientRequestId: 'msg_a' });
    // A widened pair: its continuation closed days before the period, so its older usage is read
    // by the widened usage statement.
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_wc',
      closedAt: '2026-12-04T10:00:00.000Z',
    });
    await closeTurn({
      sessionId: 's2',
      turnMessageId: 'msg_wt',
      continuationMessageIds: ['msg_wc'],
    });
    const widenedBefore = await usage({
      sessionId: 's2',
      clientRequestId: 'msg_wc',
      createdAt: '2026-12-04T09:00:00.000Z',
    });
    const transaction = readDb.transaction.bind(readDb);
    let statements = 0;
    let lateTurnCommitted = false;
    let lateUsage: string | undefined;
    let lateWidenedUsage: string | undefined;
    const spy = jest.spyOn(readDb, 'transaction').mockImplementation(((
      run: Parameters<typeof transaction>[0],
      config: Parameters<typeof transaction>[1]
    ) =>
      transaction(async tx => {
        const execute = tx.execute.bind(tx);
        tx.execute = (async (query: Parameters<typeof execute>[0]) => {
          const result = await execute(query);
          statements++;
          // Statements: the timeout, the availability start, the closed turns, the usage, then
          // the widened usage.
          if (statements === 2) {
            await closeTurn({ sessionId: 's1', turnMessageId: 'msg_late', closedAt: PERIOD.start });
            lateTurnCommitted = true;
          }
          if (statements === 3) {
            lateUsage = await usage({ sessionId: 's1', clientRequestId: 'msg_a' });
          }
          if (statements === 4) {
            lateWidenedUsage = await usage({
              sessionId: 's2',
              clientRequestId: 'msg_wc',
              createdAt: '2026-12-04T09:30:00.000Z',
            });
          }
          return result;
        }) as typeof tx.execute;
        return run(tx);
      }, config)) as unknown as typeof readDb.transaction);

    let rows;
    try {
      rows = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    } finally {
      spy.mockRestore();
    }

    expect(lateTurnCommitted).toBe(true);
    expect(lateUsage).toBeDefined();
    expect(lateWidenedUsage).toBeDefined();
    expect(rows.closedTurns.map(turn => turn.turnMessageId).sort()).toEqual(['msg_a', 'msg_wt']);
    expect(rows.closedTurns.find(turn => turn.turnMessageId === 'msg_wt')?.usageStartAt).toBe(
      '2026-12-03T10:00:00.000Z'
    );
    expect(rows.usage.map(row => row.id).sort()).toEqual([before, widenedBefore].sort());
    const after = await readTurnRows({ organizationId: orgId, period: PERIOD }, ROUTE);
    expect(after.closedTurns.map(turn => turn.turnMessageId).sort()).toEqual([
      'msg_a',
      'msg_late',
      'msg_wt',
    ]);
    expect(after.usage.map(row => row.id).sort()).toEqual(
      [before, lateUsage, widenedBefore, lateWidenedUsage].sort()
    );
  });
});
