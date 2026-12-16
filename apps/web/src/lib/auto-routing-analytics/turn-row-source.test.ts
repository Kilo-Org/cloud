import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';

import {
  auto_model,
  cli_sessions_v2,
  kilocode_users,
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  manual_request_label_attempts,
  manual_request_labels,
  microdollar_usage,
  microdollar_usage_metadata,
  session_closed_turns,
  type SessionClosedTurnReason,
  usage_session,
} from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { getTurnComparison, readTurnRows, turnReadWindow, turnUsageSql } from './turn-row-source';

const ROUTE = 'test.turnRowSource';
const PERIOD = { start: '2026-12-07T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' };
const IN_PERIOD = '2026-12-07T10:00:00.000Z';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

let orgId: string;
let otherOrgId: string;
let userId: string;
const autoModelIds = new Map<string, number>();

async function autoModelId(alias: string): Promise<number> {
  const cached = autoModelIds.get(alias);
  if (cached !== undefined) return cached;
  const [row] = await db
    .insert(auto_model)
    .values({ auto_model: alias })
    .returning({ id: auto_model.auto_model_id });
  autoModelIds.set(alias, row.id);
  return row.id;
}

async function session(sessionId: string, kiloUserId = userId) {
  await db
    .insert(cli_sessions_v2)
    .values({ session_id: sessionId, kilo_user_id: kiloUserId, created_on_platform: 'cli' })
    .onConflictDoNothing();
}

async function closeTurn(turn: {
  sessionId: string;
  turnMessageId: string;
  kiloUserId?: string;
  organizationId?: string | null;
  closedAt?: string;
  reason?: SessionClosedTurnReason;
  auto?: boolean | null;
  continuationMessageIds?: string[];
}) {
  const kiloUserId = turn.kiloUserId ?? userId;
  await session(turn.sessionId, kiloUserId);
  await db.insert(session_closed_turns).values({
    session_id: turn.sessionId,
    kilo_user_id: kiloUserId,
    turn_message_id: turn.turnMessageId,
    organization_id: turn.organizationId === undefined ? orgId : turn.organizationId,
    closed_at: turn.closedAt ?? IN_PERIOD,
    reason: turn.reason ?? 'completed',
    auto: turn.auto === undefined ? true : turn.auto,
    continuation_message_ids: turn.continuationMessageIds ?? [],
  });
}

async function usage(input: {
  sessionId: string | null;
  clientRequestId: string | null;
  kiloUserId?: string;
  organizationId?: string | null;
  createdAt?: string;
  cost?: number;
  marketCost?: number | null;
  hasError?: boolean;
  model?: string;
  alias?: string | null;
  taskType?: number | null;
}): Promise<string> {
  const id = randomUUID();
  const createdAt = input.createdAt ?? '2026-12-07T09:00:00.000Z';
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: input.kiloUserId ?? userId,
    organization_id: input.organizationId === undefined ? orgId : input.organizationId,
    cost: input.cost ?? 100,
    input_tokens: 10,
    output_tokens: 5,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: createdAt,
    model: input.model ?? 'acme/model',
    has_error: input.hasError ?? false,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: createdAt,
    session_id: input.sessionId,
    client_request_id: input.clientRequestId,
    auto_model_id: input.alias ? await autoModelId(input.alias) : null,
    task_type: input.taskType ?? null,
    market_cost: input.marketCost ?? null,
  });
  return id;
}

async function userNumericId(kiloUserId: string): Promise<number> {
  const [row] = await db
    .select({ id: kilocode_users.user_numeric_id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, kiloUserId));
  return row.id;
}

async function sessionNumericId(sessionId: string): Promise<number> {
  const [row] = await db
    .insert(usage_session)
    .values({ session_id: sessionId })
    .onConflictDoUpdate({ target: usage_session.session_id, set: { session_id: sessionId } })
    .returning({ id: usage_session.session_numeric_id });
  return row.id;
}

async function label(input: {
  usageIds: string[];
  status?: keyof typeof MANUAL_REQUEST_LABEL_STATUS_CODES;
  taskType?: number;
  sessionId: string;
  kiloUserId?: string;
  attemptUserId?: string;
  claim?: string;
}): Promise<string> {
  const kiloUserId = input.kiloUserId ?? userId;
  const claim = input.claim ?? randomUUID().replaceAll('-', '').padEnd(43, 'x');
  const status = input.status ?? 'labelled';
  const labelled = status === 'labelled';
  await db.insert(manual_request_labels).values({
    request_claim: claim,
    user_numeric_id: await userNumericId(kiloUserId),
    session_numeric_id: await sessionNumericId(input.sessionId),
    step_kind: 2,
    first_usage_id: input.usageIds[0] ?? randomUUID(),
    task_type: labelled ? (input.taskType ?? TASK_TYPE_CODES.refactoring) : null,
    requested_model_id: 1,
    status: MANUAL_REQUEST_LABEL_STATUS_CODES[status],
    labelled_at: labelled ? IN_PERIOD : null,
  });
  if (input.usageIds.length === 0) return claim;
  const attemptUserNumericId = await userNumericId(input.attemptUserId ?? kiloUserId);
  await db.insert(manual_request_label_attempts).values(
    input.usageIds.map(usageId => ({
      usage_id: usageId,
      user_numeric_id: attemptUserNumericId,
      request_claim: claim,
    }))
  );
  return claim;
}

type PlanNode = { 'Relation Name'?: string; 'Actual Loops'?: number; Plans?: PlanNode[] };

function executedPartitions(node: PlanNode): string[] {
  const own =
    node['Relation Name'] !== undefined && (node['Actual Loops'] ?? 0) > 0
      ? [node['Relation Name']]
      : [];
  return [...own, ...(node.Plans ?? []).flatMap(executedPartitions)];
}

beforeEach(async () => {
  await cleanupDbForTest();
  autoModelIds.clear();
  userId = (await insertTestUser()).id;
  orgId = (await createOrganization('Turn Org', userId)).id;
  otherOrgId = (await createOrganization('Other Org', userId)).id;
});

afterEach(async () => {
  await cleanupDbForTest();
});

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

  test("attaches the label of an attempt's claim, reading one partition of each label table", async () => {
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
    const explained = await db.execute<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${turnUsageSql(orgId, window, 'cost')}`
    );
    const scanned = executedPartitions(explained.rows[0]['QUERY PLAN'][0].Plan);
    expect(scanned.filter(name => name.startsWith('manual_request_label_attempts_p'))).toHaveLength(
      1
    );
    expect(scanned.filter(name => name.startsWith('manual_request_labels_p'))).toHaveLength(1);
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
});

describe('getTurnComparison', () => {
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
