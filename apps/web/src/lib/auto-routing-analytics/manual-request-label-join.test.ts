import { createHash, randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  auto_model,
  manual_request_label_attempts,
  manual_request_labels,
  microdollar_usage,
  microdollar_usage_metadata,
} from '@kilocode/db/schema';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { manualRequestLabelJoinSql } from '@/lib/auto-routing-analytics/manual-request-label-join';
import { anonymizeCloudUserData } from '@/lib/user';

const START = '2026-11-10T08:00:00.000Z';
const END = '2026-11-10T09:00:00.000Z';
const AT = '2026-11-10T08:10:00.000Z';

type Usage = {
  userId: string;
  organizationId?: string | null;
  cost?: number;
  createdAt?: string;
  autoModelId?: number | null;
  model?: string;
};

async function insertUsage({
  userId,
  organizationId = null,
  cost = 100,
  createdAt = AT,
  autoModelId = null,
  model = 'acme/model',
}: Usage): Promise<string> {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: userId,
    organization_id: organizationId,
    cost,
    input_tokens: 10,
    output_tokens: 5,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: createdAt,
    provider: 'openrouter',
    requested_model: model,
    model,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: createdAt,
    session_id: 'shared-session',
    auto_model_id: autoModelId,
  });
  return id;
}

function claim(name: string): string {
  return createHash('sha256').update(name).digest('base64url');
}

type TestUser = Awaited<ReturnType<typeof insertTestUser>>;

async function insertLabel(
  user: TestUser,
  name: string,
  firstUsageId: string,
  {
    status = MANUAL_REQUEST_LABEL_STATUS_CODES.labelled,
    taskType = TASK_TYPE_CODES.debugging,
    subtaskType = SUBTASK_TYPE_CODES.bug_fixing,
  }: { status?: number; taskType?: number; subtaskType?: number } = {}
) {
  const labelled = status === MANUAL_REQUEST_LABEL_STATUS_CODES.labelled;
  await db.insert(manual_request_labels).values({
    request_claim: claim(name),
    user_numeric_id: user.user_numeric_id,
    step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES.tool_follow_up,
    first_usage_id: firstUsageId,
    task_type: labelled ? taskType : null,
    subtask_type: labelled ? subtaskType : null,
    requested_model_id: 1,
    status,
    labelled_at: labelled ? AT : null,
  });
}

async function insertAttempt(user: TestUser, name: string, usageId: string) {
  await db.insert(manual_request_label_attempts).values({
    usage_id: usageId,
    user_numeric_id: user.user_numeric_id,
    request_claim: claim(name),
  });
}

async function labelledRows(scope?: SQL) {
  const { rows } = await db.execute<{
    usage_id: string;
    cost_microdollars: string;
    label_task_type: number;
    label_subtask_type: number | null;
  }>(sql`SELECT usage_id, cost_microdollars, label_task_type, label_subtask_type
    FROM (${manualRequestLabelJoinSql(START, END, { scope })}) AS joined`);
  const byUsageId = new Map(rows.map(row => [row.usage_id, row]));
  expect(rows).toHaveLength(byUsageId.size);
  return byUsageId;
}

beforeEach(async () => {
  await cleanupDbForTest();
});

test('labels every attempt of a labelled manual request with the label codes', async () => {
  const user = await insertTestUser();
  const first = await insertUsage({ userId: user.id, cost: 7 });
  const retry = await insertUsage({ userId: user.id, cost: 11 });
  await insertLabel(user, 'request', first);
  await insertAttempt(user, 'request', first);
  await insertAttempt(user, 'request', retry);
  const unlabelled = await insertUsage({ userId: user.id });

  const rows = await labelledRows();

  expect([...rows.keys()].sort()).toEqual([first, retry].sort());
  expect(rows.has(unlabelled)).toBe(false);
  for (const row of rows.values()) {
    expect(row.label_task_type).toBe(TASK_TYPE_CODES.debugging);
    expect(row.label_subtask_type).toBe(SUBTASK_TYPE_CODES.bug_fixing);
  }
  expect([...rows.values()].reduce((sum, row) => sum + Number(row.cost_microdollars), 0)).toBe(18);
});

test('returns only labelled requests with a known task code, inside the slice', async () => {
  const user = await insertTestUser();
  const claimed = await insertUsage({ userId: user.id });
  const failed = await insertUsage({ userId: user.id });
  const unknownTask = await insertUsage({ userId: user.id });
  const unknownSubtask = await insertUsage({ userId: user.id });
  const outside = await insertUsage({ userId: user.id, createdAt: END });
  const cases: [string, Parameters<typeof insertLabel>[3]][] = [
    [claimed, { status: MANUAL_REQUEST_LABEL_STATUS_CODES.claimed }],
    [failed, { status: MANUAL_REQUEST_LABEL_STATUS_CODES.failed }],
    [unknownTask, { taskType: 999 }],
    [unknownSubtask, { subtaskType: 999 }],
    [outside, {}],
  ];
  for (const [usageId, options] of cases) {
    await insertLabel(user, usageId, usageId, options);
    await insertAttempt(user, usageId, usageId);
  }

  const rows = await labelledRows();

  expect([...rows.keys()]).toEqual([unknownSubtask]);
  expect(rows.get(unknownSubtask)?.label_subtask_type).toBeNull();
});

test('keeps Auto, empty-alias and classifier rows out even when they carry a label', async () => {
  const user = await insertTestUser();
  const [efficient, empty] = await db
    .insert(auto_model)
    .values([{ auto_model: 'kilo-auto/efficient' }, { auto_model: '' }])
    .returning();
  const auto = await insertUsage({ userId: user.id, autoModelId: efficient.auto_model_id });
  const emptyAlias = await insertUsage({ userId: user.id, autoModelId: empty.auto_model_id });
  const classifier = await insertUsage({ userId: user.id, model: 'auto-routing/classifier' });
  for (const usageId of [auto, emptyAlias, classifier]) {
    await insertLabel(user, usageId, usageId);
    await insertAttempt(user, usageId, usageId);
  }

  expect((await labelledRows()).size).toBe(0);
});

test('never crosses users or the caller scope', async () => {
  const org = await createOrganization('Labelled org');
  const otherOrg = await createOrganization('Other org');
  const member = await insertTestUser();
  const other = await insertTestUser();
  const memberUsage = await insertUsage({ userId: member.id, organizationId: org.id });
  const otherUsage = await insertUsage({ userId: other.id, organizationId: otherOrg.id });
  await insertLabel(member, 'member', memberUsage);
  await insertLabel(other, 'other', otherUsage, { taskType: TASK_TYPE_CODES.refactoring });
  await insertAttempt(member, 'member', memberUsage);
  await insertAttempt(other, 'other', otherUsage);
  // An attempt recorded under another user does not attach that user's label to this usage row.
  const strayUsage = await insertUsage({ userId: other.id, organizationId: otherOrg.id });
  await insertAttempt(member, 'member', strayUsage);
  // Nor does an attempt whose claim belongs to another user's label.
  const crossedUsage = await insertUsage({ userId: other.id, organizationId: otherOrg.id });
  await db.insert(manual_request_label_attempts).values({
    usage_id: crossedUsage,
    user_numeric_id: other.user_numeric_id,
    request_claim: claim('member'),
  });

  const all = await labelledRows();
  expect([...all.keys()].sort()).toEqual([memberUsage, otherUsage].sort());
  expect(all.get(memberUsage)?.label_task_type).toBe(TASK_TYPE_CODES.debugging);
  expect(all.get(otherUsage)?.label_task_type).toBe(TASK_TYPE_CODES.refactoring);

  const scoped = await labelledRows(sql`source.organization_id = ${org.id}`);
  expect([...scoped.keys()]).toEqual([memberUsage]);
});

test('an erased user has no labelled rows, while the usage remains', async () => {
  const user = await insertTestUser();
  const usageId = await insertUsage({ userId: user.id });
  await insertLabel(user, 'request', usageId);
  await insertAttempt(user, 'request', usageId);
  expect((await labelledRows()).size).toBe(1);

  await db.transaction(tx => anonymizeCloudUserData(tx, user.id));

  expect((await labelledRows()).size).toBe(0);
  const { rows } = await db.execute<{ count: number }>(
    sql`SELECT count(*)::integer AS count FROM ${microdollar_usage} WHERE id = ${usageId}`
  );
  expect(rows[0].count).toBe(1);
});
