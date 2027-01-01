import { randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { v7 } from 'uuid';

import { usageIdTime } from '@kilocode/db/manual-request-label-time';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  api_kind,
  auto_model,
  manual_request_label_attempts,
  manual_request_labels,
  microdollar_usage,
  microdollar_usage_metadata,
} from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { ROUTING_CLASSIFIER_MODEL } from '@/lib/usage-analytics/auto-routing-usage-cohort';
import { anonymizeCloudUserData } from '@/lib/user';
import { manualRequestLabelJoinSql } from './manual-request-label-join';

const START = '2026-11-25T08:00:00.000Z';
const END = '2026-11-25T09:00:00.000Z';
const AT = '2026-11-25T08:10:00.000Z';

type User = Awaited<ReturnType<typeof insertTestUser>>;
type Usage = {
  id?: string;
  organizationId?: string;
  cost?: number;
  createdAt?: string;
  autoModelId?: number;
  apiKindId?: number | null;
  model?: string;
  requestedModel?: string | null;
  project?: string;
  noMetadata?: boolean;
};

let chat: number;
let empty: number;

beforeEach(async () => {
  await cleanupDbForTest();
  const [kind] = await db.insert(api_kind).values({ api_kind: 'chat_completions' }).returning();
  chat = kind.api_kind_id;
  empty = await alias('');
});

async function alias(value: string) {
  const [row] = await db.insert(auto_model).values({ auto_model: value }).returning();
  return row.auto_model_id;
}

async function usage(user: User, options: Usage = {}) {
  const { id = v7(), createdAt = AT, apiKindId = chat, requestedModel = 'acme/model' } = options;
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: user.id,
    organization_id: options.organizationId,
    cost: options.cost ?? 100,
    input_tokens: 10,
    output_tokens: 5,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: createdAt,
    provider: 'openrouter',
    project_id: options.project,
    requested_model: requestedModel,
    model: options.model ?? 'acme/model',
  });
  if (!options.noMetadata) {
    await db.insert(microdollar_usage_metadata).values({
      id,
      created_at: createdAt,
      session_id: 'shared-session',
      auto_model_id: options.autoModelId,
      api_kind_id: apiKindId,
    });
  }
  return id;
}

function minted(id: string) {
  return new Date(usageIdTime(id)).toISOString();
}

type LabelOptions = {
  claim?: Buffer;
  status?: number;
  taskType?: number;
  subtaskType?: number;
};

async function label(user: User, first: string, options: LabelOptions = {}) {
  const key = { request_claim: options.claim ?? randomBytes(32), label_created_at: minted(first) };
  const status = options.status ?? MANUAL_REQUEST_LABEL_STATUS_CODES.labelled;
  const labelled = status === MANUAL_REQUEST_LABEL_STATUS_CODES.labelled;
  await db.insert(manual_request_labels).values({
    request_claim: key.request_claim,
    created_at: key.label_created_at,
    user_numeric_id: user.user_numeric_id,
    step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES.tool_follow_up,
    first_usage_id: first,
    task_type: labelled ? (options.taskType ?? TASK_TYPE_CODES.debugging) : null,
    subtask_type: labelled ? (options.subtaskType ?? SUBTASK_TYPE_CODES.bug_fixing) : null,
    requested_model_id: 1,
    status,
    labelled_at: labelled ? key.label_created_at : null,
  });
  return key;
}

async function attempt(user: User, id: string, key: Awaited<ReturnType<typeof label>>) {
  await db.insert(manual_request_label_attempts).values({
    ...key,
    usage_id: id,
    created_at: minted(id),
    user_numeric_id: user.user_numeric_id,
  });
}

async function labelledUsage(user: User, inputs: Usage = {}, options?: LabelOptions) {
  const id = await usage(user, inputs);
  await attempt(user, id, await label(user, id, options));
  return id;
}

async function labelledRows(scope?: SQL, start = START, end = END) {
  const { rows } = await db.execute<{
    usage_id: string;
    cost_microdollars: string;
    label_task_type: number;
    label_subtask_type: number | null;
  }>(sql`SELECT usage_id, cost_microdollars, label_task_type, label_subtask_type
    FROM (${manualRequestLabelJoinSql(start, end, { scope })}) AS joined`);
  const byId = new Map(rows.map(row => [row.usage_id, row]));
  expect(rows).toHaveLength(byId.size);
  return byId;
}

test('counts covered empty and absent aliases once each, without unproved spend', async () => {
  const user = await insertTestUser();
  const direct = await labelledUsage(user, { autoModelId: empty, cost: 100 });
  const absent = await labelledUsage(user, { cost: 50 });
  await labelledUsage(user, { autoModelId: empty, apiKindId: null });

  const rows = await labelledRows();
  expect([...rows.keys()].sort()).toEqual([direct, absent].sort());
  for (const row of rows.values()) {
    expect(row.label_task_type).toBe(TASK_TYPE_CODES.debugging);
    expect(row.label_subtask_type).toBe(SUBTASK_TYPE_CODES.bug_fixing);
  }
  expect([...rows.values()].reduce((sum, row) => sum + Number(row.cost_microdollars), 0)).toBe(150);
});

test('allows plain spaces and preserves absent aliases even without API kind or metadata', async () => {
  const user = await insertTestUser();
  const spaces = await labelledUsage(user, { autoModelId: await alias('   ') });
  const noKind = await labelledUsage(user, { apiKindId: null });
  const noMetadata = await labelledUsage(user, { noMetadata: true });
  expect([...(await labelledRows()).keys()].sort()).toEqual([spaces, noKind, noMetadata].sort());
});

test('accepts four covered answer kinds but excludes FIM for blank aliases at the boundary', async () => {
  const user = await insertTestUser();
  const start = '2026-11-24T00:00:00.000Z';
  const kinds = await db
    .insert(api_kind)
    .values([{ api_kind: 'messages' }, { api_kind: 'responses' }, { api_kind: 'generate_content' }])
    .returning();
  const blank = { autoModelId: empty, createdAt: start };
  const expected = [await labelledUsage(user, { ...blank, apiKindId: chat })];
  for (const kind of kinds) {
    expected.push(await labelledUsage(user, { ...blank, apiKindId: kind.api_kind_id }));
  }
  const [fim] = await db.insert(api_kind).values({ api_kind: 'fim_completions' }).returning();
  const excluded = await labelledUsage(user, { ...blank, apiKindId: fim.api_kind_id });

  const rows = await labelledRows(undefined, start);
  expect(rows.has(excluded)).toBe(false);
  expect([...rows.keys()].sort()).toEqual(expected.sort());
});

test('rejects classifiers, real and unresolved aliases, and blank aliases without direct evidence', async () => {
  const user = await insertTestUser();
  const [embedding] = await db.insert(api_kind).values({ api_kind: 'embeddings' }).returning();
  for (const autoModelId of [undefined, empty]) {
    await labelledUsage(user, { autoModelId, model: ROUTING_CLASSIFIER_MODEL });
  }
  for (const value of ['kilo-auto/efficient', 'kilo-auto/custom/a', '\t', '\u00a0']) {
    await labelledUsage(user, { autoModelId: await alias(value) });
  }
  await labelledUsage(user, { autoModelId: -1 });
  const rejected: Usage[] = [
    { apiKindId: embedding.api_kind_id },
    { apiKindId: -1 },
    { project: 'Auto-routing benchmarks / platform' },
    { createdAt: '2026-11-23T23:59:59.999Z' },
    ...[
      null,
      '',
      'openrouter/auto',
      '~a/latest',
      'kilo-auto/efficient',
      'typesafe/jev-router',
      'nvidia/switchyard',
    ].map(requestedModel => ({ requestedModel })),
  ];
  for (const input of rejected) await labelledUsage(user, { ...input, autoModelId: empty });
  expect((await labelledRows(undefined, '2026-11-23T23:00:00Z')).size).toBe(0);
});

test('follows the exact label across months, even with a reused claim and delayed billing', async () => {
  const user = await insertTestUser();
  const now = new Date();
  const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const createdAt = new Date(boundary + 1000).toISOString();
  const first = await usage(user, { id: v7({ msecs: boundary - 1 }), createdAt, cost: 7 });
  const retry = await usage(user, { id: v7({ msecs: boundary + 1 }), createdAt, cost: 11 });
  const key = await label(user, first);
  await attempt(user, first, key);
  await attempt(user, retry, key);
  const later = await labelledUsage(
    user,
    { id: v7({ msecs: boundary + 2 }), createdAt },
    {
      claim: key.request_claim,
      taskType: TASK_TYPE_CODES.refactoring,
    }
  );
  await attempt(user, await usage(user, { createdAt }), {
    ...key,
    label_created_at: new Date(boundary - 2).toISOString(),
  });
  await attempt(user, await usage(user, { createdAt }), { ...key, request_claim: randomBytes(32) });
  await label(user, await usage(user, { createdAt }));

  const rows = await labelledRows(undefined, createdAt, new Date(boundary + 2000).toISOString());
  expect([...rows.keys()].sort()).toEqual([first, retry, later].sort());
  expect(rows.get(first)?.label_task_type).toBe(TASK_TYPE_CODES.debugging);
  expect(rows.get(retry)?.label_task_type).toBe(TASK_TYPE_CODES.debugging);
  expect(rows.get(later)?.label_task_type).toBe(TASK_TYPE_CODES.refactoring);
});

type Plan = {
  'Actual Loops': number;
  'Actual Rows': number;
  'Relation Name'?: string;
  Plans?: Plan[];
};

function scanned(plan: Plan): string[] {
  if (!plan['Actual Loops']) return [];
  return plan['Relation Name'] ? [plan['Relation Name']] : (plan.Plans ?? []).flatMap(scanned);
}

test('a selective cross-month lookup can prune both monthly tables', async () => {
  const user = await insertTestUser();
  const now = new Date();
  const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const retry = await usage(user, { id: v7({ msecs: boundary + 1 }), autoModelId: empty });
  await attempt(user, retry, await label(user, v7({ msecs: boundary - 1 })));
  // Give the planner a reason to probe the keys instead of scanning tiny partitions.
  const attempts = Array.from({ length: 5000 }, (_, i) => {
    const usage_id = v7({ msecs: boundary + i - 2500 });
    const created_at = minted(usage_id);
    return {
      usage_id,
      created_at,
      label_created_at: created_at,
      request_claim: randomBytes(32),
      user_numeric_id: user.user_numeric_id,
    };
  });
  await db.insert(manual_request_label_attempts).values(attempts);
  await db.insert(manual_request_labels).values(
    attempts.map(row => ({
      first_usage_id: row.usage_id,
      request_claim: row.request_claim,
      user_numeric_id: row.user_numeric_id,
      created_at: row.label_created_at,
      labelled_at: row.label_created_at,
      requested_model_id: 1,
      step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES.first_step,
      status: MANUAL_REQUEST_LABEL_STATUS_CODES.labelled,
      task_type: TASK_TYPE_CODES.debugging,
    }))
  );
  await db.execute(sql`ANALYZE manual_request_label_attempts`);
  await db.execute(sql`ANALYZE manual_request_labels`);
  const result = await db.execute<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
    sql`EXPLAIN (ANALYZE, FORMAT JSON) ${manualRequestLabelJoinSql(START, END)}`
  );
  const plan = result.rows[0]['QUERY PLAN'][0].Plan;
  const tables = scanned(plan);
  expect(plan['Actual Rows']).toBe(1);
  expect(tables.filter(name => name.startsWith('manual_request_label_attempts_'))).toHaveLength(1);
  expect(tables.filter(name => name.startsWith('manual_request_labels_'))).toHaveLength(1);
});

test('requires a labelled, known task within the half-open slice and nulls unknown subtasks', async () => {
  const user = await insertTestUser();
  for (const status of [
    MANUAL_REQUEST_LABEL_STATUS_CODES.claimed,
    MANUAL_REQUEST_LABEL_STATUS_CODES.failed,
  ]) {
    await labelledUsage(user, {}, { status });
  }
  await labelledUsage(user, {}, { taskType: 999 });
  await labelledUsage(user, { createdAt: END });
  const kept = await labelledUsage(user, { createdAt: START }, { subtaskType: 999 });
  const rows = await labelledRows();
  expect([...rows.keys()]).toEqual([kept]);
  expect(rows.get(kept)?.label_subtask_type).toBeNull();
});

test('requires the usage user on both hops and respects organization scope for the same user', async () => {
  const user = await insertTestUser();
  const other = await insertTestUser();
  const org = await createOrganization('Labelled org');
  const otherOrg = await createOrganization('Other org');
  const inputs = { organizationId: org.id, autoModelId: empty };
  const own = await labelledUsage(user, inputs);
  const outside = await labelledUsage(user, { organizationId: otherOrg.id });
  const foreign = await label(other, v7());
  await attempt(other, await usage(user, inputs), foreign);
  await attempt(user, await usage(user, inputs), foreign);

  expect([...(await labelledRows()).keys()].sort()).toEqual([own, outside].sort());
  const scoped = await labelledRows(sql`source.organization_id = ${org.id}`);
  expect([...scoped.keys()]).toEqual([own]);
});

test('an erased user has no labelled rows while usage remains', async () => {
  const user = await insertTestUser();
  const id = await labelledUsage(user);
  expect((await labelledRows()).size).toBe(1);
  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, user.id));
  expect((await labelledRows()).size).toBe(0);
  const { rows } = await db.execute(sql`SELECT id FROM ${microdollar_usage} WHERE id = ${id}`);
  expect(rows).toHaveLength(1);
});
