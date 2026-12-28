import { afterEach, beforeEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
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
  organization_memberships,
  organizations,
  session_closed_turns,
  type SessionClosedTurnReason,
  usage_session,
} from '@kilocode/db/schema';
import { TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

export const TURN_PERIOD = { start: '2026-12-08T00:00:00.000Z', end: '2026-12-09T00:00:00.000Z' };
export const CONTINUATION_PERIOD = {
  start: '2026-12-05T00:00:00.000Z',
  end: '2026-12-06T00:00:00.000Z',
};

export const ROUTE = 'test.turnRowSource';
export const PERIOD = {
  start: '2026-12-07T00:00:00.000Z',
  end: '2026-12-08T00:00:00.000Z',
};
export const IN_PERIOD = '2026-12-07T10:00:00.000Z';
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
// CI runs several Jest workers against one Postgres. The scale tests below assert bounded plans
// on hundreds of thousands of rows; under that contention the production 10s budget is too tight,
// while a query plan that scales per turn or per chain step still exceeds this budget.
export const SCALE_TEST_USAGE_TIMEOUT_MS = 30_000;

export async function withUsageQueryTimeout<T>(fn: () => Promise<T>): Promise<T> {
  const original = process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
  process.env.USAGE_QUERY_TIMEOUT_ORG_MS = String(SCALE_TEST_USAGE_TIMEOUT_MS);
  try {
    return await fn();
  } finally {
    if (original === undefined) delete process.env.USAGE_QUERY_TIMEOUT_ORG_MS;
    else process.env.USAGE_QUERY_TIMEOUT_ORG_MS = original;
  }
}

export let orgId: string;
export let otherOrgId: string;
export let userId: string;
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

export async function session(sessionId: string, kiloUserId = userId) {
  await db
    .insert(cli_sessions_v2)
    .values({ session_id: sessionId, kilo_user_id: kiloUserId, created_on_platform: 'cli' })
    .onConflictDoNothing();
}

export async function closeTurn(turn: {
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

export async function usage(input: {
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

export async function userNumericId(kiloUserId: string): Promise<number> {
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

export async function label(input: {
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

export type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Subplan Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

export function executedPartitions(node: PlanNode): string[] {
  const own =
    node['Relation Name'] !== undefined && (node['Actual Loops'] ?? 0) > 0
      ? [node['Relation Name']]
      : [];
  return [...own, ...(node.Plans ?? []).flatMap(executedPartitions)];
}

export function findPlanNode(
  node: PlanNode,
  match: (node: PlanNode) => boolean
): PlanNode | undefined {
  if (match(node)) return node;
  for (const child of node.Plans ?? []) {
    const found = findPlanNode(child, match);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The rows that enter the aggregate at the top of a plan node, below any sorts. */
export function aggregatedRows(node: PlanNode): number {
  let input = node;
  while (['Aggregate', 'Sort', 'Incremental Sort'].includes(input['Node Type'] ?? '')) {
    const [child] = input.Plans ?? [];
    if (child === undefined) break;
    input = child;
  }
  return (input['Actual Rows'] ?? 0) * (input['Actual Loops'] ?? 0);
}

export async function turnWithEarlyContinuation() {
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

export async function deepAndShallowShortenedTurns(kiloUserId = userId) {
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

// Only the tables these suites write or read. The global cleanup locks every application
// table, restarts every sequence, and vacuums every emptied heap; doing that twice per test
// put whole-database maintenance inside each hook's budget, so under CI load the hooks, not
// the queries under test, timed out. `session_replication_role = replica` skips foreign-key
// actions, as in `cleanupDbForTest`, which the worker setup still runs at the end of the
// file. Sequences keep increasing: no test here reads a sequence-assigned id as a value.
const turnRowTables = [
  manual_request_label_attempts,
  manual_request_labels,
  microdollar_usage_metadata,
  microdollar_usage,
  session_closed_turns,
  cli_sessions_v2,
  usage_session,
  auto_model,
  organization_memberships,
  organizations,
  kilocode_users,
];

export async function cleanupTurnRowTables(): Promise<void> {
  await db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const table of turnRowTables) {
      await tx.delete(table);
    }
  });
}

/**
 * The scale suites leave hundreds of thousands of rows behind. Emptying only
 * this family's tables after each test (under the normal hook budget) keeps
 * the worker setup's file-end global cleanup — which has a much smaller
 * budget — from inheriting that delete work: it finds these tables already
 * empty. This cannot be an `afterAll` here: the worker setup's `afterAll`
 * is registered first and runs first, ending the pool before a file-level
 * `afterAll` could use it.
 */
afterEach(async () => {
  await cleanupTurnRowTables();
});

beforeEach(async () => {
  await cleanupTurnRowTables();
  autoModelIds.clear();
  userId = (await insertTestUser()).id;
  orgId = (await createOrganization('Turn Org', userId)).id;
  otherOrgId = (await createOrganization('Other Org', userId)).id;
});
