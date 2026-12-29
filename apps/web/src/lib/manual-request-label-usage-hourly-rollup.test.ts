import { createHash, randomUUID } from 'node:crypto';
import { eq, gte, sql } from 'drizzle-orm';
import { v7 } from 'uuid';
import {
  MANUAL_REQUEST_LABEL_STATUS_CODES,
  MANUAL_REQUEST_LABEL_STEP_KIND_CODES,
  api_kind,
  auto_model,
  kilocode_users,
  manual_request_label_attempts,
  manual_request_label_usage_hourly,
  manual_request_label_usage_hourly_hours,
  manual_request_labels,
  microdollar_usage,
  microdollar_usage_metadata,
  usage_model,
} from '@kilocode/db/schema';
import { computeDatabaseUrl, USAGE_HOURLY_SETTLE_MS } from '@kilocode/db';
import { createDrizzleClient } from '@kilocode/db/client';
import { usageIdTime } from '@kilocode/db/manual-request-label-time';
import { SUBTASK_TYPE_CODES, TASK_TYPE_CODES } from '@kilocode/usage-contracts';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  buildManualRequestLabelUsageHours,
  buildScheduledManualRequestLabelUsageHours,
  rebuildManualRequestLabelUsageHour,
} from '@/lib/manual-request-label-usage-hourly-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { anonymizeCloudUserData } from '@/lib/user';
import { lockAccountErasure } from '@/lib/user/account-erasure-lock';

const HOUR = '2026-12-10T14:00:00.000Z';
const AT = '2026-12-10T14:10:00.000Z';

async function insertUsage({
  userId,
  organizationId = null,
  cost = 100,
  createdAt = AT,
  autoModelId = null,
  apiKindId = null,
  model = 'acme/model',
  latency = 12.4,
}: {
  latency?: number | null;
  userId: string;
  organizationId?: string | null;
  cost?: number;
  createdAt?: string;
  autoModelId?: number | null;
  apiKindId?: number | null;
  model?: string;
}): Promise<string> {
  const id = v7();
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
    session_id: 'session',
    auto_model_id: autoModelId,
    api_kind_id: apiKindId,
    latency,
  });
  return id;
}

async function label(
  userId: string,
  usageId: string,
  taskType: number = TASK_TYPE_CODES.implementation
) {
  const claim = createHash('sha256').update(usageId).digest();
  const mintedAt = new Date(usageIdTime(usageId)).toISOString();
  const [{ userNumericId }] = await db
    .select({ userNumericId: kilocode_users.user_numeric_id })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  await db.insert(manual_request_labels).values({
    request_claim: claim,
    created_at: mintedAt,
    user_numeric_id: userNumericId,
    step_kind: MANUAL_REQUEST_LABEL_STEP_KIND_CODES.tool_follow_up,
    first_usage_id: usageId,
    task_type: taskType,
    subtask_type: SUBTASK_TYPE_CODES.code_generation,
    requested_model_id: 1,
    status: MANUAL_REQUEST_LABEL_STATUS_CODES.labelled,
    labelled_at: mintedAt,
  });
  await db.insert(manual_request_label_attempts).values({
    usage_id: usageId,
    user_numeric_id: userNumericId,
    request_claim: claim,
    created_at: mintedAt,
    label_created_at: mintedAt,
  });
}

async function rollupRows() {
  return db
    .select()
    .from(manual_request_label_usage_hourly)
    .orderBy(manual_request_label_usage_hourly.user_numeric_id);
}

async function marker() {
  const [row] = await db
    .select()
    .from(manual_request_label_usage_hourly_hours)
    .where(eq(manual_request_label_usage_hourly_hours.hour, HOUR));
  return row;
}

async function generalManualRequestCount() {
  const { rows } = await db.execute<{ count: number }>(sql`
    SELECT COALESCE(sum(request_count), 0)::integer AS count FROM usage_hourly
    WHERE hour = ${HOUR}::timestamptz AND auto_model_id IS NULL
  `);
  return rows[0].count;
}

async function waitForAdvisoryWait(blockerPid: number, deadline: number) {
  while (Date.now() < deadline) {
    const { rows } = await db.execute<{ waiting: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event = 'advisory'
          AND ${blockerPid} = ANY(pg_blocking_pids(pid))
      ) AS waiting
    `);
    if (rows[0].waiting) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Build did not wait on the expected advisory lock');
}

beforeEach(async () => {
  await cleanupDbForTest();
});

test('rolls up only the labelled manual rows of the hour by their label', async () => {
  const org = await createOrganization('Labelled org');
  const user = await insertTestUser();
  const first = await insertUsage({ userId: user.id, organizationId: org.id, cost: 7 });
  const second = await insertUsage({ userId: user.id, organizationId: org.id, cost: 11 });
  await insertUsage({ userId: user.id, organizationId: org.id, cost: 13 });
  await label(user.id, first);
  await label(user.id, second);
  await insertUsage({ userId: user.id, organizationId: org.id, createdAt: '2026-12-10T15:00:00Z' });

  expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
    rows: 1,
    matches: false,
  });

  const [model] = await db
    .select({ id: usage_model.usage_model_id })
    .from(usage_model)
    .where(eq(usage_model.usage_model, 'acme/model'));
  expect(await rollupRows()).toEqual([
    expect.objectContaining({
      hour: expect.stringMatching(/^2026-12-10 14:00:00/),
      user_numeric_id: user.user_numeric_id,
      organization_numeric_id: org.organization_numeric_id,
      model_id: model.id,
      requested_model_id: model.id,
      auto_model_id: null,
      task_type: TASK_TYPE_CODES.implementation,
      subtask_type: SUBTASK_TYPE_CODES.code_generation,
      request_count: 2,
      cost_microdollars: 18,
      input_tokens: 20,
      output_tokens: 10,
      latency_ms_sum: 24,
      latency_count: 2,
      error_count: 0,
    }),
  ]);
  expect(await marker()).toMatchObject({
    rows: 1,
    general_usage_built_at: null,
    general_usage_matches: false,
  });
});

test('leaves out sales demo usage and usage of an unknown organization', async () => {
  const demo = await createOrganization('Demo org');
  await db.execute(
    sql`UPDATE organizations SET settings = '{"is_sales_demo": true}'::jsonb WHERE id = ${demo.id}`
  );
  const user = await insertTestUser();
  await label(user.id, await insertUsage({ userId: user.id, organizationId: demo.id }));
  await label(user.id, await insertUsage({ userId: user.id, organizationId: randomUUID() }));

  expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toMatchObject({ rows: 0 });
  expect(await rollupRows()).toEqual([]);
});

test('a rebuild after a late label replaces the hour instead of adding to it', async () => {
  const user = await insertTestUser();
  const usage = [];
  // The last row sits in another slice of the hour, so slices merge into one row.
  usage.push(await insertUsage({ userId: user.id }));
  usage.push(await insertUsage({ userId: user.id }));
  usage.push(
    await insertUsage({ userId: user.id, createdAt: '2026-12-10T14:40:00.000Z', latency: null })
  );
  await label(user.id, usage[0]);
  await label(user.id, usage[1]);
  await rebuildManualRequestLabelUsageHour(HOUR, { db });
  const before = await marker();

  await label(user.id, usage[2]);
  await rebuildManualRequestLabelUsageHour(HOUR, { db });

  const rows = await rollupRows();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ request_count: 3, cost_microdollars: 300, latency_count: 2 });
  expect(Date.parse((await marker()).built_at)).toBeGreaterThan(Date.parse(before.built_at));
});

test('an hour of only Auto and classifier rows writes no rows but is recorded', async () => {
  const user = await insertTestUser();
  const [efficient] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning();
  const auto = await insertUsage({ userId: user.id, autoModelId: efficient.auto_model_id });
  const classifier = await insertUsage({ userId: user.id, model: 'auto-routing/classifier' });
  await label(user.id, auto);
  await label(user.id, classifier);
  await db.insert(manual_request_label_usage_hourly).values({
    ...(await stubRow(user.user_numeric_id)),
  });

  expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
    rows: 0,
    matches: false,
  });

  expect(await rollupRows()).toEqual([]);
  expect(await marker()).toMatchObject({ rows: 0 });
});

test('erasure deletes the erased user’s rollup rows and keeps another user’s', async () => {
  const erased = await insertTestUser();
  const kept = await insertTestUser();
  await label(erased.id, await insertUsage({ userId: erased.id }));
  await label(kept.id, await insertUsage({ userId: kept.id }));
  await rebuildManualRequestLabelUsageHour(HOUR, { db });
  expect(await rollupRows()).toHaveLength(2);
  const labelTables = [manual_request_labels, manual_request_label_attempts];
  const labelRowCounts = (userNumericId: number) =>
    Promise.all(
      labelTables.map(
        async table =>
          (await db.select().from(table).where(eq(table.user_numeric_id, userNumericId))).length
      )
    );
  expect(await labelRowCounts(erased.user_numeric_id)).toEqual([1, 1]);
  expect(await labelRowCounts(kept.user_numeric_id)).toEqual([1, 1]);

  await withWebAuthorityWriter(tx => anonymizeCloudUserData(tx, erased.id));

  expect(await labelRowCounts(erased.user_numeric_id)).toEqual([0, 0]);
  expect(await labelRowCounts(kept.user_numeric_id)).toEqual([1, 1]);
  expect((await rollupRows()).map(row => row.user_numeric_id)).toEqual([kept.user_numeric_id]);
  await rebuildManualRequestLabelUsageHour(HOUR, { db });
  expect((await rollupRows()).map(row => row.user_numeric_id)).toEqual([kept.user_numeric_id]);
});

test('a build waits for an account erasure in progress and then sees its deletions', async () => {
  const erased = await insertTestUser();
  await label(erased.id, await insertUsage({ userId: erased.id }));
  let build: Promise<unknown> | undefined;
  let finished = false;

  await withWebAuthorityWriter(async tx => {
    await lockAccountErasure(tx);
    build = rebuildManualRequestLabelUsageHour(HOUR, { db }).finally(() => {
      finished = true;
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(finished).toBe(false);
    await anonymizeCloudUserData(tx, erased.id);
  });
  await build;

  expect(await rollupRows()).toEqual([]);
  expect(await marker()).toMatchObject({ rows: 0 });
});

test('a build blocked by an account erasure gives up by its deadline and writes nothing', async () => {
  const user = await insertTestUser();
  await label(user.id, await insertUsage({ userId: user.id }));

  await db.transaction(async tx => {
    await lockAccountErasure(tx);
    const {
      rows: [{ pid }],
    } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    const deadline = Date.now() + 2_000;
    const build = rebuildManualRequestLabelUsageHour(HOUR, { db, deadline });
    const outcome = expect(build).rejects.toMatchObject({ cause: { code: '57014' } });
    await Promise.all([waitForAdvisoryWait(pid, deadline), outcome]);
  });

  expect(await rollupRows()).toEqual([]);
  expect(await marker()).toBeUndefined();
});

test('two concurrent rebuilds of an hour leave one set of rows and one marker', async () => {
  const user = await insertTestUser();
  for (const taskType of [
    TASK_TYPE_CODES.implementation,
    TASK_TYPE_CODES.debugging,
    TASK_TYPE_CODES.refactoring,
  ]) {
    await label(user.id, await insertUsage({ userId: user.id }), taskType);
  }
  await rebuildManualRequestLabelUsageHour(HOUR, { db });

  // Holding the marker row stops each rebuild at its last write, so both overlap: without the
  // per-hour lock, both delete the old rows before either inserts.
  let builds: Promise<unknown>[] = [];
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT 1 FROM ${manual_request_label_usage_hourly_hours} FOR UPDATE`);
    builds = [1, 2].map(() => rebuildManualRequestLabelUsageHour(HOUR, { db }));
    for (let waiting = 0; waiting < 2;) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const { rows } = await db.execute<{ waiting: number }>(sql`
        SELECT count(*)::integer AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `);
      waiting = rows[0].waiting;
    }
  });
  await Promise.all(builds);

  expect((await rollupRows()).map(row => row.request_count)).toEqual([1, 1, 1]);
  expect(await db.select().from(manual_request_label_usage_hourly_hours)).toHaveLength(1);
});

describe('parity with the general rollup', () => {
  test('a general build published after the labelled slices leaves the hour pending', async () => {
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id }));
    await rebuildUsageHourlyHour(HOUR, { db });

    let build: Promise<{ rows: number; matches: boolean }> | undefined;
    await db.transaction(async tx => {
      const {
        rows: [{ pid }],
      } = await tx.execute<{ pid: number }>(sql`
        SELECT pg_backend_pid() AS pid,
          pg_advisory_xact_lock(hashtext('manual_request_label_usage_hourly'), (extract(epoch FROM ${HOUR}::timestamptz) / 3600)::int)
      `);
      build = rebuildManualRequestLabelUsageHour(HOUR, { db });
      await waitForAdvisoryWait(pid, Date.now() + 5_000);
      await label(user.id, await insertUsage({ userId: user.id }));
      await rebuildUsageHourlyHour(HOUR, { db });
    });

    expect(await build).toEqual({ rows: 1, matches: false });
    expect(await marker()).toMatchObject({ general_usage_matches: false });
    expect((await rollupRows()).map(row => row.request_count)).toEqual([1]);
    expect(await generalManualRequestCount()).toBe(2);

    const { built } = await buildManualRequestLabelUsageHours({
      db,
      now: new Date('2026-12-13T00:00:00.000Z'),
      deadline: Date.now() + 200_000,
      window: { start: HOUR, end: '2026-12-10T15:00:00.000Z' },
    });
    expect(built).toEqual([HOUR]);
    expect((await rollupRows()).map(row => row.request_count)).toEqual([2]);
    expect(await marker()).toMatchObject({ general_usage_matches: true });
  });

  test('matches a labelled direct request whose stored Auto alias is blank', async () => {
    const user = await insertTestUser();
    const [blankAlias] = await db.insert(auto_model).values({ auto_model: '' }).returning();
    const [chat] = await db.insert(api_kind).values({ api_kind: 'chat_completions' }).returning();
    const usageId = await insertUsage({
      userId: user.id,
      autoModelId: blankAlias.auto_model_id,
      apiKindId: chat.api_kind_id,
    });
    await label(user.id, usageId);
    await rebuildUsageHourlyHour(HOUR, { db });

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 1,
      matches: true,
    });
  });

  test('labelled requests never exceed the general manual requests of the hour', async () => {
    const org = await createOrganization('Parity org');
    const user = await insertTestUser();
    const other = await insertTestUser();
    const [efficient] = await db
      .insert(auto_model)
      .values({ auto_model: 'kilo-auto/efficient' })
      .returning();
    for (const userId of [user.id, other.id]) {
      for (let i = 0; i < 3; i++) {
        const usageId = await insertUsage({ userId, organizationId: org.id });
        if (i < 2) await label(userId, usageId, TASK_TYPE_CODES.debugging - i);
      }
      await label(userId, await insertUsage({ userId, autoModelId: efficient.auto_model_id }));
    }
    await rebuildUsageHourlyHour(HOUR, { db });

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 4,
      matches: true,
    });

    const labelled = (await rollupRows()).reduce((sum, row) => sum + row.request_count, 0);
    expect(labelled).toBe(4);
    expect(await generalManualRequestCount()).toBe(6);
    const recorded = await marker();
    expect(recorded.general_usage_matches).toBe(true);
    expect(recorded.general_usage_built_at).not.toBeNull();
  });

  test('a labelled group above its general group fails parity', async () => {
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id }));
    await rebuildUsageHourlyHour(HOUR, { db });
    await rebuildManualRequestLabelUsageHour(HOUR, { db });
    expect((await marker()).general_usage_matches).toBe(true);

    await label(user.id, await insertUsage({ userId: user.id }));

    expect((await rebuildManualRequestLabelUsageHour(HOUR, { db })).matches).toBe(false);
  });

  test('a labelled request costing more than its group net of a refund passes parity', async () => {
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id, cost: 100 }));
    await insertUsage({ userId: user.id, cost: -30 });
    await rebuildUsageHourlyHour(HOUR, { db });

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 1,
      matches: true,
    });
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ request_count: 1, cost_microdollars: 100 }),
    ]);
  });

  test('a labelled group with more requests but less cost than its general group fails parity', async () => {
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id, cost: 100 }));
    await rebuildUsageHourlyHour(HOUR, { db });
    await label(user.id, await insertUsage({ userId: user.id, cost: -50 }));

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 1,
      matches: false,
    });
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ request_count: 2, cost_microdollars: 50 }),
    ]);
  });

  test('a labelled group missing from the general build fails parity', async () => {
    const user = await insertTestUser();
    await insertUsage({ userId: user.id });
    await rebuildUsageHourlyHour(HOUR, { db });
    await label(user.id, await insertUsage({ userId: user.id, model: 'acme/other' }));

    expect((await rebuildManualRequestLabelUsageHour(HOUR, { db })).matches).toBe(false);
  });

  test('a labelled group with more requests than its general group at equal cost fails parity', async () => {
    const user = await insertTestUser();
    const first = await insertUsage({ userId: user.id, cost: 10 });
    const second = await insertUsage({ userId: user.id, cost: 0, model: 'acme/other' });
    await label(user.id, first);
    await label(user.id, second);
    await rebuildUsageHourlyHour(HOUR, { db });
    // Same hour totals, regrouped: one general group of 1 request now holds 2 labelled ones.
    await db
      .update(microdollar_usage)
      .set({ model: 'acme/model', requested_model: 'acme/model' })
      .where(eq(microdollar_usage.id, second));

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 1,
      matches: false,
    });
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ request_count: 2, cost_microdollars: 10 }),
    ]);
  });

  test('Auto usage in the general build does not cover a manual deficit', async () => {
    const user = await insertTestUser();
    const [efficient] = await db
      .insert(auto_model)
      .values({ auto_model: 'kilo-auto/efficient' })
      .returning();
    await insertUsage({ userId: user.id, autoModelId: efficient.auto_model_id });
    await insertUsage({ userId: user.id, model: 'auto-routing/classifier' });
    await rebuildUsageHourlyHour(HOUR, { db });
    await label(user.id, await insertUsage({ userId: user.id }));

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db })).toEqual({
      rows: 1,
      matches: false,
    });
  });
});

test('rejects an hour that is not an explicit UTC hour', async () => {
  for (const hour of ['2026-12-10T14:30:00.000Z', '2026-12-10T14:00:00+01:00', 'nope']) {
    await expect(rebuildManualRequestLabelUsageHour(hour, { db })).rejects.toThrow(
      'explicit, valid UTC hour'
    );
  }
  expect(await marker()).toBeUndefined();
});

test('restores the statement timeout of its connection after a build', async () => {
  const single = createDrizzleClient({
    connectionString: computeDatabaseUrl(),
    poolConfig: { max: 1 },
    ssl: false,
  });
  const statementTimeout = async () => {
    const { rows } = await single.db.execute<{ timeout: string }>(
      sql`SELECT current_setting('statement_timeout') AS timeout`
    );
    return rows[0].timeout;
  };
  try {
    const before = await statementTimeout();
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id }));

    expect(await rebuildManualRequestLabelUsageHour(HOUR, { db: single.db })).toEqual({
      rows: 1,
      matches: false,
    });

    expect(await statementTimeout()).toBe(before);
  } finally {
    await single.pool.end();
  }
});

test('an hour past its deadline writes nothing', async () => {
  const user = await insertTestUser();
  await label(user.id, await insertUsage({ userId: user.id }));

  await expect(
    rebuildManualRequestLabelUsageHour(HOUR, { db, deadline: Date.now() - 1 })
  ).rejects.toThrow('exceeded its budget');

  expect(await rollupRows()).toEqual([]);
  expect(await marker()).toBeUndefined();
});

describe('scheduled builds', () => {
  const NOW = new Date(Date.parse('2026-12-10T17:00:00.000Z') + USAGE_HOURLY_SETTLE_MS);

  async function setMarker(hour: string, builtAt: string, generalBuiltAt: string | null = null) {
    await db
      .update(manual_request_label_usage_hourly_hours)
      .set({ built_at: builtAt, general_usage_built_at: generalBuiltAt })
      .where(eq(manual_request_label_usage_hourly_hours.hour, hour));
  }

  test('build missing, replaced-general and late-window hours newest first, from capture start', async () => {
    // Every settled hour since capture start is recorded, built after its late-label window.
    await db.execute(sql`
      INSERT INTO manual_request_label_usage_hourly_hours (hour, rows, built_at)
      SELECT h, 0, LEAST(h + interval '50 hours', '2026-12-10T20:00:00Z'::timestamptz)
      FROM generate_series('2026-12-03T00:00:00Z'::timestamptz, '2026-12-10T16:00:00Z', '1 hour') h
    `);
    await db
      .delete(manual_request_label_usage_hourly_hours)
      .where(eq(manual_request_label_usage_hourly_hours.hour, '2026-12-10T16:00:00.000Z'));
    // Built inside the window: rebuilt once the window has passed, not before.
    await setMarker('2026-12-08T10:00:00.000Z', '2026-12-08T12:00:00.000Z');
    await setMarker('2026-12-09T10:00:00.000Z', '2026-12-09T12:00:00.000Z');
    // Built half an hour before its 48-hour window closed.
    await setMarker('2026-12-07T12:00:00.000Z', '2026-12-09T12:30:00.000Z');
    // The general build changed after the compared one, or matches it.
    await db.execute(sql`
      INSERT INTO usage_hourly_hours (hour, rows, built_at) VALUES
        ('2026-12-07T05:00:00Z', 0, '2026-12-09T00:00:00Z'),
        ('2026-12-06T05:00:00Z', 0, '2026-12-09T00:00:00Z'),
        ('2026-12-05T05:00:00Z', 0, '2026-12-09T00:00:00Z')
    `);
    await setMarker('2026-12-07T05:00:00.000Z', '2026-12-09T07:00:00.000Z', '2026-12-08T00:00:00Z');
    await setMarker('2026-12-06T05:00:00.000Z', '2026-12-09T07:00:00.000Z', '2026-12-09T00:00:00Z');
    await setMarker('2026-12-05T05:00:00.000Z', '2026-12-09T07:00:00.000Z');

    const result = await buildScheduledManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 200_000,
    });

    expect(result).toEqual({
      pending: 5,
      built: [
        '2026-12-10T16:00:00.000Z',
        '2026-12-08T10:00:00.000Z',
        '2026-12-07T12:00:00.000Z',
        '2026-12-07T05:00:00.000Z',
        '2026-12-05T05:00:00.000Z',
      ],
      failed: [],
    });
    const again = await buildScheduledManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 200_000,
    });
    expect(again).toEqual({ pending: 0, built: [], failed: [] });
  });

  test('stops before an hour that would start without its minimum budget', async () => {
    const result = await buildScheduledManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 1_000,
    });

    expect(result.pending).toBe(185);
    expect(result.built).toEqual([]);
    expect(await marker()).toBeUndefined();
  });
});

describe('backfill', () => {
  const WINDOW = { start: '2026-12-03T00:00:00.000Z', end: '2026-12-04T00:00:00.000Z' };
  // Scheduled builds cover exactly the settled day used by the backfill.
  const NOW = new Date(Date.parse(WINDOW.end) + USAGE_HOURLY_SETTLE_MS);

  async function seedDay() {
    const org = await createOrganization('Backfill org');
    const user = await insertTestUser();
    for (const createdAt of [
      '2026-12-03T00:05:00Z',
      '2026-12-03T09:30:00Z',
      '2026-12-03T23:55:00Z',
    ]) {
      await label(
        user.id,
        await insertUsage({ userId: user.id, organizationId: org.id, createdAt })
      );
      await insertUsage({ userId: user.id, createdAt });
    }
  }

  async function snapshot() {
    const rows = await db
      .select()
      .from(manual_request_label_usage_hourly)
      .orderBy(manual_request_label_usage_hourly.hour);
    const markers = await db
      .select({
        hour: manual_request_label_usage_hourly_hours.hour,
        rows: manual_request_label_usage_hourly_hours.rows,
      })
      .from(manual_request_label_usage_hourly_hours)
      .orderBy(manual_request_label_usage_hourly_hours.hour);
    return { rows, markers };
  }

  test('builds every hour of the range like a scheduled build, then nothing', async () => {
    await seedDay();

    const first = await buildManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 200_000,
      window: WINDOW,
    });

    expect(first).toMatchObject({ failed: [], remaining: [], resumeEnd: null });
    expect(first.built).toHaveLength(24);
    expect(first.built[0]).toBe('2026-12-03T23:00:00.000Z');
    const backfilled = await snapshot();
    expect(backfilled.markers).toHaveLength(24);
    expect(backfilled.rows.map(row => row.request_count)).toEqual([1, 1, 1]);

    const again = await buildManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 200_000,
      window: WINDOW,
    });
    expect(again).toEqual({ built: [], failed: [], remaining: [], resumeEnd: null });

    await db
      .delete(manual_request_label_usage_hourly)
      .where(gte(manual_request_label_usage_hourly.hour, WINDOW.start));
    await db
      .delete(manual_request_label_usage_hourly_hours)
      .where(gte(manual_request_label_usage_hourly_hours.hour, WINDOW.start));
    const scheduled = await buildScheduledManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 200_000,
    });
    expect(scheduled.built).toEqual(first.built);
    expect(await snapshot()).toEqual(backfilled);
  });

  test('returns a resume point when the budget ends before the range', async () => {
    const result = await buildManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 1_000,
      window: WINDOW,
    });

    expect(result.built).toEqual([]);
    expect(result.remaining).toHaveLength(24);
    expect(result.resumeEnd).toBe(WINDOW.end);
  });

  test.each([
    ['wider than 30 days', '2026-11-03T00:00:00.000Z', '2026-12-03T01:00:00.000Z'],
    ['ending after the settled hours', '2026-12-03T00:00:00.000Z', '2026-12-04T01:00:00.000Z'],
    ['empty', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z'],
    ['before usage rollups begin', '2025-03-31T23:00:00.000Z', '2025-04-01T01:00:00.000Z'],
  ])('rejects a range %s', async (_, start, end) => {
    await expect(
      buildManualRequestLabelUsageHours({
        db,
        now: NOW,
        deadline: Date.now() + 200_000,
        window: { start, end },
      })
    ).rejects.toThrow('at most 30 days of settled UTC hours');
    expect((await snapshot()).markers).toEqual([]);
  });

  test('a failed hour is attempted, not left for the resume point, and is the only rebuild', async () => {
    const user = await insertTestUser();
    const hours = ['2026-12-03T10:10:00Z', '2026-12-03T11:10:00Z', '2026-12-03T12:10:00Z'];
    const usage = [];
    for (const createdAt of hours) {
      usage.push(await insertUsage({ userId: user.id, createdAt }));
      await label(user.id, usage.at(-1)!);
    }
    // Overflows the bigint latency sum, so only 11:00 fails.
    await db
      .update(microdollar_usage_metadata)
      .set({ latency: 1e30 })
      .where(eq(microdollar_usage_metadata.id, usage[1]));
    const window = { start: '2026-12-03T10:00:00.000Z', end: '2026-12-03T13:00:00.000Z' };
    const build = () =>
      buildManualRequestLabelUsageHours({ db, now: NOW, deadline: Date.now() + 200_000, window });

    expect(await build()).toEqual({
      built: ['2026-12-03T12:00:00.000Z', '2026-12-03T10:00:00.000Z'],
      failed: ['2026-12-03T11:00:00.000Z'],
      remaining: [],
      resumeEnd: null,
    });

    await db
      .update(microdollar_usage_metadata)
      .set({ latency: 12 })
      .where(eq(microdollar_usage_metadata.id, usage[1]));
    expect(await build()).toEqual({
      built: ['2026-12-03T11:00:00.000Z'],
      failed: [],
      remaining: [],
      resumeEnd: null,
    });
    expect((await snapshot()).rows.map(row => row.request_count)).toEqual([1, 1, 1]);
  });

  test('accepts exactly 30 days', async () => {
    const result = await buildManualRequestLabelUsageHours({
      db,
      now: NOW,
      deadline: Date.now() + 1_000,
      window: { start: '2026-11-04T00:00:00.000Z', end: WINDOW.end },
    });
    expect(result.remaining).toHaveLength(720);
  });
});

describe.each([
  [
    'scheduled builds',
    (now: Date, deadline: number) =>
      buildScheduledManualRequestLabelUsageHours({ db, now, deadline }),
  ],
  [
    'backfill',
    (now: Date, deadline: number) =>
      buildManualRequestLabelUsageHours({
        db,
        now,
        deadline,
        window: { start: HOUR, end: '2026-12-10T15:00:00.000Z' },
      }),
  ],
])('choosing hours for %s', (_, buildPass) => {
  const FINAL_AT = Date.parse('2026-12-12T15:00:00.000Z');

  test('rebuilds an hour whose slices were read before its late-label window closed', async () => {
    // Every other hour since capture start was built long after its window closed.
    await db.execute(sql`
      INSERT INTO manual_request_label_usage_hourly_hours (hour, rows, built_at)
      SELECT h, 0, '2026-12-31T00:00:00Z'
      FROM generate_series('2026-12-03T00:00:00Z'::timestamptz, '2026-12-12T13:00:00Z', '1 hour') h
      WHERE h <> ${HOUR}::timestamptz
    `);
    const user = await insertTestUser();
    await label(user.id, await insertUsage({ userId: user.id }));
    const late = await insertUsage({ userId: user.id });
    const {
      rows: [{ startedAt }],
    } = await db.execute<{ startedAt: string }>(sql`SELECT clock_timestamp() AS "startedAt"`);

    // Holding the hour lock stops the build after its slice reads; the late label commits then.
    let build: Promise<unknown> | undefined;
    await db.transaction(async tx => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('manual_request_label_usage_hourly'), (extract(epoch FROM ${HOUR}::timestamptz) / 3600)::int)`
      );
      build = rebuildManualRequestLabelUsageHour(HOUR, { db });
      for (let waiting = 0; waiting < 1;) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const { rows } = await db.execute<{ waiting: number }>(sql`
          SELECT count(*)::integer AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event = 'advisory'
        `);
        waiting = rows[0].waiting;
      }
      await label(user.id, late);
      await new Promise(resolve => setTimeout(resolve, 2_000));
    });
    await build;
    expect((await rollupRows()).map(row => row.request_count)).toEqual([1]);

    // PostgreSQL's clock cannot be set, so the recorded time moves by the offset that puts the
    // build's start 1 s before the window closed; its commit, 2 s later, falls after it.
    await db.execute(sql`
      UPDATE manual_request_label_usage_hourly_hours
      SET built_at = built_at + (${new Date(FINAL_AT - 1_000).toISOString()}::timestamptz
        - ${startedAt}::timestamptz)
      WHERE hour = ${HOUR}::timestamptz
    `);

    const now = new Date(FINAL_AT + 60_000);
    expect((await buildPass(now, Date.now() + 200_000)).built).toEqual([HOUR]);
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ request_count: 2, cost_microdollars: 200 }),
    ]);
    expect((await buildPass(now, Date.now() + 200_000)).built).toEqual([]);
    expect(await rollupRows()).toEqual([
      expect.objectContaining({ request_count: 2, cost_microdollars: 200 }),
    ]);
  });

  test('reads no markers once the run has no budget left', async () => {
    await expect(buildPass(new Date(FINAL_AT), Date.now() - 1)).rejects.toThrow(
      'exceeded its budget'
    );
  });
});

async function stubRow(userNumericId: number) {
  return {
    hour: HOUR,
    user_numeric_id: userNumericId,
    task_type: TASK_TYPE_CODES.implementation,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    cost_microdollars: 0,
    market_cost_microdollars: 0,
    latency_ms_sum: 0,
    generation_time_ms_sum: 0,
    request_count: 1,
    error_count: 0,
    cancelled_count: 0,
    latency_count: 0,
    generation_time_count: 0,
  };
}
