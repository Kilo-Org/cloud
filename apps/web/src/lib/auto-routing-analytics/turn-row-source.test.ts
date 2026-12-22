import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { eq, SQL, sql } from 'drizzle-orm';
import { v7 } from 'uuid';

import { usageIdTime } from '@kilocode/db/manual-request-label-time';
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
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import {
  canonicalOrganizationId,
  closedTurnsSql,
  getTurnComparison,
  InvalidOrganizationIdError,
  readTurnRows,
  turnCutOffRead,
  turnReadWindow,
  turnUsageCutOffSql,
  turnUsageSql,
} from './turn-row-source';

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
  id?: string;
  sessionId: string | null;
  clientRequestId: string | null;
  kiloUserId?: string;
  organizationId?: string | null;
  createdAt?: string;
  metadataCreatedAt?: string;
  cost?: number;
  marketCost?: number | null;
  hasError?: boolean;
  model?: string;
  alias?: string | null;
  taskType?: number | null;
}): Promise<string> {
  const id = input.id ?? v7();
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
    created_at: input.metadataCreatedAt ?? createdAt,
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
  claim?: Buffer;
  firstUsageId?: string;
}): Promise<string> {
  const kiloUserId = input.kiloUserId ?? userId;
  const claim = input.claim ?? randomBytes(32);
  const firstUsageId = input.firstUsageId ?? input.usageIds[0];
  const minted = usageIdTime(firstUsageId);
  const labelCreatedAt = new Date(minted).toISOString();
  const status = input.status ?? 'labelled';
  const labelled = status === 'labelled';
  await db.insert(manual_request_labels).values({
    request_claim: claim,
    user_numeric_id: await userNumericId(kiloUserId),
    session_numeric_id: await sessionNumericId(input.sessionId),
    step_kind: 2,
    first_usage_id: firstUsageId,
    created_at: labelCreatedAt,
    task_type: labelled ? (input.taskType ?? TASK_TYPE_CODES.refactoring) : null,
    requested_model_id: 1,
    status: MANUAL_REQUEST_LABEL_STATUS_CODES[status],
    labelled_at: labelled ? labelCreatedAt : null,
  });
  const attemptUserNumericId = await userNumericId(input.attemptUserId ?? kiloUserId);
  await db.insert(manual_request_label_attempts).values(
    input.usageIds.map(usageId => ({
      usage_id: usageId,
      created_at: new Date(usageIdTime(usageId)).toISOString(),
      label_created_at: labelCreatedAt,
      user_numeric_id: attemptUserNumericId,
      request_claim: claim,
    }))
  );
  return `${claim.toString('hex')}:${(minted / 1000).toFixed(6)}`;
}

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Subplan Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

function executedPartitions(node: PlanNode): string[] {
  const own =
    node['Relation Name'] !== undefined && (node['Actual Loops'] ?? 0) > 0
      ? [node['Relation Name']]
      : [];
  return [...own, ...(node.Plans ?? []).flatMap(executedPartitions)];
}

function findPlanNode(node: PlanNode, match: (node: PlanNode) => boolean): PlanNode | undefined {
  if (match(node)) return node;
  for (const child of node.Plans ?? []) {
    const found = findPlanNode(child, match);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The rows that enter the aggregate at the top of a plan node, below any sorts. */
function aggregatedRows(node: PlanNode): number {
  let input = node;
  while (['Aggregate', 'Sort', 'Incremental Sort'].includes(input['Node Type'] ?? '')) {
    const [child] = input.Plans ?? [];
    if (child === undefined) break;
    input = child;
  }
  return (input['Actual Rows'] ?? 0) * (input['Actual Loops'] ?? 0);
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
    process.env.USAGE_QUERY_TIMEOUT_ORG_MS = '3000';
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
    // The setup inserts and analyzes 15,000 rows and the body reads twice under the 3s query
    // timeout above, so the default 5s test budget is exhausted by the fixture alone on a
    // loaded runner even when both reads stay within their timeout.
  }, 60_000);

  test('reads a 1000-close chain beside thousands of single-hop links within its timeout', async () => {
    const sessions = 3000;
    const closesPerSession = 40;
    const chainRows = 1000;
    const periodEnd = PERIOD.end;
    // Each of 3,000 sessions has 40 closes over the 35 days up to the period end, one in the
    // period. Every close lists three message ids without a close, and every tenth also lists
    // the close before it, which gives 12,000 single-hop links.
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
    const read = async (period: { start: string; end: string }) => {
      const started = performance.now();
      const rows = await readTurnRows({ organizationId: orgId, period }, ROUTE);
      console.log(
        `read of a 1000-close chain and 12,000 links, ${period.start}/${period.end}: ${performance.now() - started} ms`
      );
      return rows.closedTurns;
    };
    // The reads take most of the 10s production org budget as plain database time (about 9s
    // for the week read on a 4-core box), so on a shard runner sharing Postgres with three
    // other workers a statement crosses that budget from contention alone, not from the
    // sorted-per-step regression above. 20s keeps the failure mode the test guards — reads
    // blowing far past their budget — while absorbing runner load.
    const timeout = process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
    process.env.USAGE_QUERY_TIMEOUT_ORG_MS = '20000';
    let day: Awaited<ReturnType<typeof read>>;
    let week: Awaited<ReturnType<typeof read>>;
    try {
      day = await read(PERIOD);
      week = await read({
        start: new Date(Date.parse(periodEnd) - SEVEN_DAYS_MS).toISOString(),
        end: periodEnd,
      });
    } finally {
      if (timeout === undefined) delete process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
      else process.env.USAGE_QUERY_TIMEOUT_ORG_MS = timeout;
    }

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
  }, 60_000);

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
    const read = async (period: { start: string; end: string }) => {
      const started = performance.now();
      const rows = await readTurnRows({ organizationId: orgId, period }, ROUTE);
      console.log(
        `cut-off check of 1,000 shortened turns, ${period.start}/${period.end}: ${performance.now() - started} ms`
      );
      return rows;
    };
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
        await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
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
      const comparison = await getTurnComparison(
        { organizationId: orgId, period, rules: { minimumGroupTurns: 0 } },
        ROUTE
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
  }, 120_000);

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
