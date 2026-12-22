import { eq } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_snapshots,
  microdollar_usage,
  microdollar_usage_metadata,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { emptySummary } from './store';
import { BRIEFING_CHARGE_BATCH_SIZE, reconcileBriefingCharges } from './summary';
import { BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE, sweepAgentBriefings } from './sweep';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const emptyFacts = {
  scorecard: { sessions: 0, pullRequests: 0, blockers: 0 },
  sessions: [],
  sources: [],
  coverage: { activity: 'partial', blockers: 'partial', pullRequests: 'partial' },
  truncated: false,
};

function snapshotValues(
  userId: string,
  overrides: Partial<typeof agent_briefing_snapshots.$inferInsert> = {}
): typeof agent_briefing_snapshots.$inferInsert {
  const now = new Date().toISOString();
  return {
    kilo_user_id: userId,
    context_key: 'personal',
    organization_id: null,
    timezone: 'UTC',
    language: 'en',
    local_date: `local-${crypto.randomUUID()}`,
    night_start_at: now,
    cutoff_at: now,
    morning_end_at: new Date(Date.now() + 3_600_000).toISOString(),
    captured_at: now,
    published_at: now,
    expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    facts: emptyFacts,
    summary: { ...emptySummary },
    ...overrides,
  };
}

beforeEach(cleanupDbForTest);
afterEach(() => jest.restoreAllMocks());

it('discovers only charge ids and reconciles one grouped batch across personal and organization scopes', async () => {
  const user = await insertTestUser();
  const otherUser = await insertTestUser();
  const organization = await createTestOrganization('Briefing organization', user.id, 0);
  const otherOrganization = await createTestOrganization('Other organization', user.id, 0);
  const generationId = `agent-briefing:${crypto.randomUUID()}`;
  const personalUsageId = crypto.randomUUID();
  const organizationUsageId = crypto.randomUUID();
  const otherOrganizationUsageId = crypto.randomUUID();
  const otherUserPersonalUsageId = crypto.randomUUID();
  const otherUserOrganizationUsageId = crypto.randomUUID();
  const now = new Date();
  const due = new Date(now.getTime() - 60_000).toISOString();
  const deadline = new Date(now.getTime() + 3_600_000).toISOString();

  await db.insert(microdollar_usage).values([
    {
      id: personalUsageId,
      kilo_user_id: user.id,
      cost: 10,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    },
    {
      id: organizationUsageId,
      kilo_user_id: user.id,
      organization_id: organization.id,
      cost: 20,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    },
    {
      id: otherOrganizationUsageId,
      kilo_user_id: user.id,
      organization_id: otherOrganization.id,
      cost: 999,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    },
    {
      id: otherUserPersonalUsageId,
      kilo_user_id: otherUser.id,
      cost: 777,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    },
    {
      id: otherUserOrganizationUsageId,
      kilo_user_id: otherUser.id,
      organization_id: organization.id,
      cost: 777,
      input_tokens: 1,
      output_tokens: 1,
      cache_write_tokens: 0,
      cache_hit_tokens: 0,
    },
  ]);
  await db.insert(microdollar_usage_metadata).values([
    { id: personalUsageId, session_id: generationId },
    { id: organizationUsageId, session_id: generationId },
    { id: otherOrganizationUsageId, session_id: generationId },
    { id: otherUserPersonalUsageId, session_id: generationId },
    { id: otherUserOrganizationUsageId, session_id: generationId },
  ]);

  const chargeSummary = (usageId: string) => ({
    ...emptySummary,
    status: 'ready',
    chargeStatus: 'pending',
    chargeAccounting: {
      baselineCostMicrodollars: 0,
      generations: [{ id: generationId, usageId }],
    },
  });
  const inserted = await db
    .insert(agent_briefing_snapshots)
    .values([
      snapshotValues(user.id, {
        generation_id: generationId,
        generation_deadline_at: deadline,
        next_charge_check_at: due,
        summary: chargeSummary(personalUsageId),
      }),
      snapshotValues(user.id, {
        context_key: organization.id,
        organization_id: organization.id,
        generation_id: generationId,
        generation_deadline_at: deadline,
        next_charge_check_at: due,
        summary: chargeSummary(organizationUsageId),
      }),
    ])
    .returning({ id: agent_briefing_snapshots.id });
  const [personalId, organizationId] = inserted.map(row => row.id);

  const selectSpy = jest.spyOn(db, 'select');
  const transactionSelects: unknown[][][] = [];
  const realTransaction = db.transaction.bind(db) as typeof db.transaction;
  const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(((
    callback: (tx: Transaction) => Promise<unknown>
  ) =>
    realTransaction(async tx => {
      const selections: unknown[][] = [];
      transactionSelects.push(selections);
      const wrapped = new Proxy(tx, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          if (property === 'select') {
            return (...args: unknown[]) => {
              selections.push(args);
              return value.apply(target, args);
            };
          }
          return value.bind(target);
        },
      }) as Transaction;
      return callback(wrapped);
    })) as unknown as typeof db.transaction);

  await sweepAgentBriefings(now);

  const selectedOnlyIds = selectSpy.mock.calls.some(
    call =>
      typeof call[0] === 'object' && call[0] !== null && Object.keys(call[0]).join(',') === 'id'
  );
  expect(selectedOnlyIds).toBe(true);

  expect(transactionSpy).toHaveBeenCalledTimes(1);
  expect(transactionSelects).toHaveLength(1);
  const [claimCall, usageCall] = transactionSelects[0]!;
  const claimSelection = claimCall?.[0] as Record<string, unknown>;
  expect(Object.keys(claimSelection).sort()).toEqual([
    'generation_deadline_at',
    'generation_id',
    'id',
    'kilo_user_id',
    'next_charge_check_at',
    'organization_id',
    'summary',
  ]);
  expect(claimSelection.facts).toBeUndefined();
  const usageSelection = usageCall?.[0] as Record<string, unknown>;
  expect(Object.keys(usageSelection).sort()).toEqual([
    'cost',
    'generationId',
    'organizationId',
    'usageIds',
    'userId',
  ]);
  expect(transactionSelects[0]).toHaveLength(2);

  const reconciled = await db
    .select({
      id: agent_briefing_snapshots.id,
      summary: agent_briefing_snapshots.summary,
      nextChargeCheckAt: agent_briefing_snapshots.next_charge_check_at,
    })
    .from(agent_briefing_snapshots);
  const personal = reconciled.find(row => row.id === personalId);
  const org = reconciled.find(row => row.id === organizationId);
  expect(personal?.summary.costMicrodollars).toBe(10);
  expect(personal?.summary.chargeStatus).toBe('settled');
  expect(personal?.nextChargeCheckAt).toBeNull();
  expect(org?.summary.costMicrodollars).toBe(20);
  expect(org?.summary.chargeStatus).toBe('settled');
  expect(org?.nextChargeCheckAt).toBeNull();
});

it('reconciles due charges in bounded chunks', async () => {
  const user = await insertTestUser();
  const now = new Date();
  const due = new Date(now.getTime() - 60_000).toISOString();
  const deadline = new Date(now.getTime() + 3_600_000).toISOString();
  const count = BRIEFING_CHARGE_BATCH_SIZE + 1;
  await db.insert(agent_briefing_snapshots).values(
    Array.from({ length: count }, (_, index) => {
      const generationId = `chunk-generation-${index}-${crypto.randomUUID()}`;
      return snapshotValues(user.id, {
        generation_id: generationId,
        generation_deadline_at: deadline,
        next_charge_check_at: due,
        summary: {
          ...emptySummary,
          status: 'ready',
          chargeStatus: 'pending',
          chargeAccounting: {
            baselineCostMicrodollars: 0,
            generations: [
              {
                id: generationId,
                usageId: null,
                settlementToken: `token-${index}`,
                deadlineAt: deadline,
              },
            ],
          },
        },
      });
    })
  );
  const transactionSpy = jest.spyOn(db, 'transaction');
  await sweepAgentBriefings(now);
  expect(transactionSpy).toHaveBeenCalledTimes(2);
  const rows = await db
    .select({
      nextChargeCheckAt: agent_briefing_snapshots.next_charge_check_at,
      summary: agent_briefing_snapshots.summary,
    })
    .from(agent_briefing_snapshots);
  expect(rows).toHaveLength(count);
  for (const row of rows) {
    expect(row.summary.chargeStatus).toBe('pending');
    expect(row.nextChargeCheckAt).not.toBeNull();
    expect(Date.parse(row.nextChargeCheckAt ?? '')).toBeGreaterThan(now.getTime());
  }
});

it('quarantines an unreadable charge accounting row without failing valid rows in the chunk', async () => {
  const user = await insertTestUser();
  const now = new Date();
  const due = new Date(now.getTime() - 60_000).toISOString();
  const deadline = new Date(now.getTime() + 3_600_000).toISOString();
  const generationId = `readable-${crypto.randomUUID()}`;
  const usageId = crypto.randomUUID();
  await db.insert(microdollar_usage).values({
    id: usageId,
    kilo_user_id: user.id,
    cost: 17,
    input_tokens: 1,
    output_tokens: 1,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
  });
  await db.insert(microdollar_usage_metadata).values({ id: usageId, session_id: generationId });
  const inserted = await db
    .insert(agent_briefing_snapshots)
    .values([
      snapshotValues(user.id, {
        generation_id: generationId,
        generation_deadline_at: deadline,
        next_charge_check_at: due,
        summary: {
          ...emptySummary,
          status: 'ready',
          chargeStatus: 'pending',
          chargeAccounting: {
            baselineCostMicrodollars: 0,
            generations: [{ id: generationId, usageId }],
          },
        },
      }),
      snapshotValues(user.id, {
        next_charge_check_at: due,
        summary: {
          ...emptySummary,
          status: 'ready',
          chargeAccounting: { unreadable: true },
        },
      }),
    ])
    .returning({ id: agent_briefing_snapshots.id });

  await sweepAgentBriefings(now);

  const rows = await db
    .select({
      id: agent_briefing_snapshots.id,
      summary: agent_briefing_snapshots.summary,
      nextChargeCheckAt: agent_briefing_snapshots.next_charge_check_at,
    })
    .from(agent_briefing_snapshots);
  const readable = rows.find(row => row.id === inserted[0]!.id);
  const unreadable = rows.find(row => row.id === inserted[1]!.id);
  expect(readable?.summary.costMicrodollars).toBe(17);
  expect(readable?.summary.chargeStatus).toBe('settled');
  expect(readable?.nextChargeCheckAt).toBeNull();
  expect(unreadable?.nextChargeCheckAt).toBeNull();
});

it('reconciles a single due charge through the batched entry point', async () => {
  const user = await insertTestUser();
  const generationId = `single-${crypto.randomUUID()}`;
  const usageId = crypto.randomUUID();
  const now = new Date();
  const deadline = new Date(now.getTime() + 3_600_000).toISOString();
  await db.insert(microdollar_usage).values({
    id: usageId,
    kilo_user_id: user.id,
    cost: 42,
    input_tokens: 1,
    output_tokens: 1,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
  });
  await db.insert(microdollar_usage_metadata).values({ id: usageId, session_id: generationId });
  const [row] = await db
    .insert(agent_briefing_snapshots)
    .values(
      snapshotValues(user.id, {
        generation_id: generationId,
        generation_deadline_at: deadline,
        next_charge_check_at: new Date(now.getTime() - 60_000).toISOString(),
        summary: {
          ...emptySummary,
          status: 'ready',
          chargeStatus: 'pending',
          chargeAccounting: {
            baselineCostMicrodollars: 0,
            generations: [{ id: generationId, usageId }],
          },
        },
      })
    )
    .returning();
  if (!row) throw new Error('Missing briefing snapshot');
  const updated = await reconcileBriefingCharges([row.id], now.toISOString());
  expect(updated).toBe(1);
  const [settled] = await db
    .select()
    .from(agent_briefing_snapshots)
    .where(eq(agent_briefing_snapshots.id, row.id));
  if (!settled) throw new Error('Missing settled briefing snapshot');
  expect(settled.summary.costMicrodollars).toBe(42);
  expect(settled.summary.chargeStatus).toBe('settled');
  expect(settled.next_charge_check_at).toBeNull();
  await expect(reconcileBriefingCharges([], now.toISOString())).resolves.toBe(0);
});

it('deletes expired snapshots in capped batches and stops on the partial batch', async () => {
  const user = await insertTestUser();
  const now = new Date();
  const count = BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE + 1;
  await db.insert(agent_briefing_snapshots).values(
    Array.from({ length: count }, (_, index) =>
      snapshotValues(user.id, {
        notification_sent_at: now.toISOString(),
        next_charge_check_at: null,
        job_due_at: null,
        expires_at: new Date(now.getTime() - 60_000 - index * 1000).toISOString(),
      })
    )
  );
  const originalExecute = db.execute.bind(db);
  const rowCounts: number[] = [];
  jest.spyOn(db, 'execute').mockImplementation((async (
    statement: Parameters<typeof db.execute>[0]
  ) => {
    const result = await originalExecute(statement);
    const value = result as unknown as { rowCount?: number | null; rows: unknown[] };
    rowCounts.push(value.rowCount ?? value.rows.length);
    return result;
  }) as typeof db.execute);
  await sweepAgentBriefings(now);
  expect(rowCounts).toEqual([BRIEFING_EXPIRED_SNAPSHOT_BATCH_SIZE, 1]);
  expect(
    await db.select({ id: agent_briefing_snapshots.id }).from(agent_briefing_snapshots)
  ).toHaveLength(0);
});
