import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import {
  api_kind,
  enkrypt_usage,
  enkrypt_usage_decision,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  microdollar_usage,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { migrateEnkryptUsage, migrateEnkryptUsageBatch } from './enkrypt-usage-v2-migration';

async function lookupId(table: 'api_kind' | 'decision' | 'guardrail', value: string) {
  if (table === 'api_kind') {
    await db
      .insert(api_kind)
      .values({ api_kind: value as 'messages' })
      .onConflictDoNothing();
    const [row] = await db
      .select({ id: api_kind.api_kind_id })
      .from(api_kind)
      .where(eq(api_kind.api_kind, value as 'messages'));
    return row.id;
  }
  if (table === 'decision') {
    await db
      .insert(enkrypt_usage_decision)
      .values({ decision: value as 'blocked' })
      .onConflictDoNothing();
    const [row] = await db
      .select({ id: enkrypt_usage_decision.decision_id })
      .from(enkrypt_usage_decision)
      .where(eq(enkrypt_usage_decision.decision, value as 'blocked'));
    return row.id;
  }
  await db
    .insert(enkrypt_usage_guardrail)
    .values({ guardrail: value as 'input' })
    .onConflictDoNothing();
  const [row] = await db
    .select({ id: enkrypt_usage_guardrail.guardrail_id })
    .from(enkrypt_usage_guardrail)
    .where(eq(enkrypt_usage_guardrail.guardrail, value as 'input'));
  return row.id;
}

async function setup() {
  const user = await insertTestUser();
  const organization = await createTestOrganization(
    `enkrypt-migration-${randomUUID()}`,
    user.id,
    0
  );
  return {
    user,
    organization,
    apiKindId: await lookupId('api_kind', 'messages'),
    decisionId: await lookupId('decision', 'blocked'),
  };
}

function uuid(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

async function insertRequest(
  userId: string,
  values: { requested_model?: string | null; project_id?: string | null } = {}
) {
  const [row] = await db
    .insert(microdollar_usage)
    .values({
      kilo_user_id: userId,
      cost: 1,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
      ...values,
    })
    .returning({ id: microdollar_usage.id });
  return row.id;
}

async function legacyIds() {
  const rows = await db.select({ id: enkrypt_usage.id }).from(enkrypt_usage);
  return rows.map(row => row.id).sort();
}

describe('migrateEnkryptUsageBatch', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  afterAll(cleanupDbForTest);

  test('moves a row with every column mapped and deletes the legacy row', async () => {
    const { user, organization, apiKindId, decisionId } = await setup();
    const outputGuardrailId = await lookupId('guardrail', 'output');
    const requestId = await insertRequest(user.id, {
      requested_model: 'anthropic/claude-sonnet-4.5',
      project_id: 'project-a',
    });
    const createdAt = new Date().toISOString();
    await db.insert(enkrypt_usage).values({
      id: uuid(1),
      organization_id: organization.id,
      kilo_user_id: user.id,
      session_id: 'ses_migrate',
      microdollar_usage_id: requestId,
      api_kind_id: apiKindId,
      decision_id: decisionId,
      enkrypt_credits_cost: 7,
      charged_microdollars: 1234,
      added_latency_ms: 212,
      guardrail_id: outputGuardrailId,
      fired_detector_ids: [3, 5],
      scanned_characters: 2400,
      total_characters: 10_000,
      created_at: createdAt,
    });

    const result = await migrateEnkryptUsageBatch({ db, readDb: db, after: null });

    expect(result).toEqual({ read: 1, moved: 1, last: expect.objectContaining({ id: uuid(1) }) });
    expect(await legacyIds()).toEqual([]);
    const [model] = await db
      .select()
      .from(usage_model)
      .where(eq(usage_model.usage_model, 'anthropic/claude-sonnet-4.5'));
    const [project] = await db
      .select()
      .from(usage_project)
      .where(eq(usage_project.usage_project, 'project-a'));
    const [session] = await db
      .select()
      .from(usage_session)
      .where(eq(usage_session.session_id, 'ses_migrate'));
    const rows = await db.select().from(enkrypt_usage_v2);
    expect(rows.map(row => new Date(row.created_at).toISOString())).toEqual([createdAt]);
    expect(rows).toEqual([
      {
        id: uuid(1),
        created_at: expect.any(String),
        charged_microdollars: 1234,
        session_numeric_id: session.session_numeric_id,
        microdollar_usage_id: requestId,
        organization_numeric_id: organization.organization_numeric_id,
        user_numeric_id: user.user_numeric_id,
        requested_model_id: model.usage_model_id,
        project_id: project.usage_project_id,
        enkrypt_credits_cost: 7,
        latency_ms: 212,
        scanned_characters: 2400,
        decision_id: decisionId,
        guardrail_id: outputGuardrailId,
        fired_detector_ids: [3, 5],
      },
    ]);
  });

  test('copies legacy nulls through and leaves a request without usage with null dimensions', async () => {
    const { user, organization, apiKindId, decisionId } = await setup();
    const inputGuardrailId = await lookupId('guardrail', 'input');
    const requestId = await insertRequest(user.id, { requested_model: null, project_id: null });
    await db.insert(enkrypt_usage).values([
      {
        id: uuid(1),
        organization_id: organization.id,
        kilo_user_id: user.id,
        session_id: null,
        microdollar_usage_id: requestId,
        api_kind_id: apiKindId,
        decision_id: decisionId,
        enkrypt_credits_cost: null,
        charged_microdollars: 0,
        added_latency_ms: null,
        guardrail_id: null,
        fired_detector_ids: null,
        scanned_characters: null,
        total_characters: null,
      },
      {
        id: uuid(2),
        organization_id: organization.id,
        kilo_user_id: user.id,
        session_id: 'ses_blocked',
        microdollar_usage_id: null,
        api_kind_id: apiKindId,
        decision_id: decisionId,
        charged_microdollars: 5,
      },
      {
        id: uuid(3),
        organization_id: organization.id,
        kilo_user_id: user.id,
        microdollar_usage_id: randomUUID(),
        api_kind_id: apiKindId,
        decision_id: decisionId,
        charged_microdollars: 5,
      },
      {
        id: uuid(4),
        organization_id: organization.id,
        kilo_user_id: user.id,
        microdollar_usage_id: requestId,
        api_kind_id: apiKindId,
        decision_id: decisionId,
        charged_microdollars: 5,
        fired_detector_ids: [],
      },
    ]);

    const result = await migrateEnkryptUsageBatch({ db, readDb: db, after: null });

    expect(result).toMatchObject({ read: 4, moved: 4 });
    const rows = await db.select().from(enkrypt_usage_v2).orderBy(asc(enkrypt_usage_v2.id));
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      id: uuid(1),
      microdollar_usage_id: requestId,
      session_numeric_id: null,
      requested_model_id: null,
      project_id: null,
      enkrypt_credits_cost: null,
      latency_ms: null,
      scanned_characters: null,
      guardrail_id: inputGuardrailId,
      fired_detector_ids: null,
    });
    expect(rows[1]).toMatchObject({
      id: uuid(2),
      microdollar_usage_id: null,
      requested_model_id: null,
      project_id: null,
    });
    expect(rows[1].session_numeric_id).toBeGreaterThan(0);
    expect(rows[2]).toMatchObject({
      id: uuid(3),
      requested_model_id: null,
      project_id: null,
    });
    expect(rows[3]).toMatchObject({
      id: uuid(4),
      microdollar_usage_id: requestId,
      fired_detector_ids: null,
    });
    expect(await legacyIds()).toEqual([]);
  });

  test('does not duplicate a row already in enkrypt_usage_v2 and deletes the legacy copy', async () => {
    const { user, organization, apiKindId, decisionId } = await setup();
    const createdAt = new Date().toISOString();
    await db.insert(enkrypt_usage).values({
      id: uuid(1),
      organization_id: organization.id,
      kilo_user_id: user.id,
      api_kind_id: apiKindId,
      decision_id: decisionId,
      charged_microdollars: 10,
      created_at: createdAt,
    });
    await db.insert(enkrypt_usage_v2).values({
      id: uuid(1),
      created_at: createdAt,
      charged_microdollars: 10,
      session_numeric_id: null,
      microdollar_usage_id: null,
      organization_numeric_id: organization.organization_numeric_id,
      user_numeric_id: user.user_numeric_id,
      requested_model_id: null,
      project_id: null,
      enkrypt_credits_cost: null,
      latency_ms: 99,
      scanned_characters: null,
      decision_id: decisionId,
      guardrail_id: 1,
      fired_detector_ids: null,
    });

    const result = await migrateEnkryptUsageBatch({ db, readDb: db, after: null });

    expect(result).toEqual({ read: 1, moved: 1, last: expect.objectContaining({ id: uuid(1) }) });
    expect(await legacyIds()).toEqual([]);
    const rows = await db.select().from(enkrypt_usage_v2);
    expect(rows).toHaveLength(1);
    expect(rows[0].latency_ms).toBe(99);
  });

  test('leaves a row whose user does not resolve in the legacy table and counts it as skipped', async () => {
    const { user, organization, apiKindId, decisionId } = await setup();
    const base = {
      organization_id: organization.id,
      api_kind_id: apiKindId,
      decision_id: decisionId,
      charged_microdollars: 1,
    };
    await db.insert(enkrypt_usage).values([
      { ...base, id: uuid(1), kilo_user_id: user.id },
      { ...base, id: uuid(2), kilo_user_id: 'deleted-user' },
      { ...base, id: uuid(3), kilo_user_id: user.id, organization_id: randomUUID() },
    ]);

    const run = await migrateEnkryptUsage({ db, readDb: db, deadline: Date.now() + 60_000 });

    expect(run).toEqual({ moved: 1, skipped: 2, batches: 1, remaining: false });
    expect(await legacyIds()).toEqual([uuid(2), uuid(3)]);
    const rows = await db.select({ id: enkrypt_usage_v2.id }).from(enkrypt_usage_v2);
    expect(rows).toEqual([{ id: uuid(1) }]);
  });

  describe('batching', () => {
    async function insertRows(count: number) {
      const { user, organization, apiKindId, decisionId } = await setup();
      await db.insert(enkrypt_usage).values(
        Array.from({ length: count }, (_, index) => ({
          id: uuid(index + 1),
          organization_id: organization.id,
          kilo_user_id: user.id,
          api_kind_id: apiKindId,
          decision_id: decisionId,
          charged_microdollars: index,
        }))
      );
    }

    test('moves everything in batches and reports nothing remaining', async () => {
      await insertRows(5);

      const run = await migrateEnkryptUsage({
        db,
        readDb: db,
        deadline: Date.now() + 60_000,
        batchSize: 2,
      });

      expect(run).toEqual({ moved: 5, skipped: 0, batches: 3, remaining: false });
      expect(await legacyIds()).toEqual([]);
      expect(await db.select().from(enkrypt_usage_v2)).toHaveLength(5);
    });

    test('does nothing and reports remaining when the deadline has passed', async () => {
      await insertRows(3);

      const run = await migrateEnkryptUsage({ db, readDb: db, deadline: Date.now() - 1 });

      expect(run).toEqual({ moved: 0, skipped: 0, batches: 0, remaining: true });
      expect(await legacyIds()).toHaveLength(3);
      expect(await db.select().from(enkrypt_usage_v2)).toHaveLength(0);
    });

    async function cursorOf(id: string) {
      const [row] = await db
        .select({
          organizationId: enkrypt_usage.organization_id,
          createdAt: enkrypt_usage.created_at,
          id: enkrypt_usage.id,
        })
        .from(enkrypt_usage)
        .where(eq(enkrypt_usage.id, id));
      return row;
    }

    test('pages after the given row, breaking timestamp ties by id', async () => {
      await insertRows(5);
      const second = await cursorOf(uuid(2));
      const fifth = await cursorOf(uuid(5));

      const first = await migrateEnkryptUsageBatch({
        db,
        readDb: db,
        after: second,
        batchSize: 2,
      });

      expect(first).toEqual({ read: 2, moved: 2, last: expect.objectContaining({ id: uuid(4) }) });
      expect(await legacyIds()).toEqual([uuid(1), uuid(2), uuid(5)]);

      const empty = await migrateEnkryptUsageBatch({
        db,
        readDb: db,
        after: fifth,
        batchSize: 2,
      });
      expect(empty).toEqual({ read: 0, moved: 0, last: null });
    });

    test('moves rows in time order across organizations', async () => {
      const { user, organization, apiKindId, decisionId } = await setup();
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      const at = (minutes: number) =>
        new Date(monthStart.getTime() + minutes * 60_000).toISOString();
      await db.insert(enkrypt_usage).values(
        [
          { id: uuid(9), created_at: at(1) },
          { id: uuid(1), created_at: at(3) },
          { id: uuid(5), created_at: at(2) },
        ].map(row => ({
          ...row,
          organization_id: organization.id,
          kilo_user_id: user.id,
          api_kind_id: apiKindId,
          decision_id: decisionId,
          charged_microdollars: 0,
        }))
      );

      const first = await migrateEnkryptUsageBatch({ db, readDb: db, after: null, batchSize: 2 });

      expect(first.last?.id).toBe(uuid(5));
      expect(await legacyIds()).toEqual([uuid(1)]);
    });
  });

  test('reuses one lookup row for rows sharing a session, model and project', async () => {
    const { user, organization, apiKindId, decisionId } = await setup();
    const requestA = await insertRequest(user.id, { requested_model: 'm-1', project_id: 'p-1' });
    const requestB = await insertRequest(user.id, { requested_model: 'm-1', project_id: 'p-1' });
    const base = {
      organization_id: organization.id,
      kilo_user_id: user.id,
      session_id: 'ses_shared',
      api_kind_id: apiKindId,
      decision_id: decisionId,
      charged_microdollars: 1,
    };
    await db.insert(enkrypt_usage).values([
      { ...base, id: uuid(1), microdollar_usage_id: requestA },
      { ...base, id: uuid(2), microdollar_usage_id: requestB },
    ]);

    await migrateEnkryptUsageBatch({ db, readDb: db, after: null });

    expect(await db.select().from(usage_model)).toHaveLength(1);
    expect(await db.select().from(usage_project)).toHaveLength(1);
    expect(await db.select().from(usage_session)).toHaveLength(1);
    const rows = await db.select().from(enkrypt_usage_v2);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(row => row.requested_model_id)).size).toBe(1);
    expect(new Set(rows.map(row => row.project_id)).size).toBe(1);
    expect(new Set(rows.map(row => row.session_numeric_id)).size).toBe(1);
  });
});
