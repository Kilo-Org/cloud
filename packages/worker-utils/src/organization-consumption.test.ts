import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  credit_transactions,
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
  organizations,
} from '@kilocode/db/schema';
import { KiloPassOrgBonusMode } from '@kilocode/db/schema-types';
import { recordOrganizationConsumption } from './organization-consumption';
import { mutateOrganizationUsage, type OrganizationTransaction } from './organization-usage';
import type * as OrganizationUsageModule from './organization-usage';

vi.mock('./organization-usage', async importOriginal => {
  const actual = await importOriginal<typeof OrganizationUsageModule>();
  return {
    ...actual,
    mutateOrganizationUsage: vi.fn(async () => ({
      crossedMinimumBalance: false,
      recipients: [],
      minimumBalanceMicrodollars: null,
    })),
  };
});

type SnapshotRow = {
  id: string;
  agreement_id: string;
  window_end: string;
  bonus_mode: KiloPassOrgBonusMode;
  bonus_unlocked_at: string | null;
  qualifying_spend_microdollars: number;
  unlock_spend_microdollars: number;
  bonus_credit_microdollars: number;
};

type OrganizationRow = {
  microdollarsUsed: number;
  totalMicrodollarsAcquired: number;
};

type InsertCall = { table: unknown; values: unknown };
type UpdateCall = { table: unknown; set: Record<string, unknown>; where?: SQL };
type SelectCall = { table: unknown; selection?: unknown; where?: SQL };

function makeSnapshot(overrides: Partial<SnapshotRow> & { id: string }): SnapshotRow {
  return {
    agreement_id: '33333333-3333-4333-8333-333333333333',
    window_end: '2099-01-01T00:00:00.000Z',
    bonus_mode: KiloPassOrgBonusMode.Upfront,
    bonus_unlocked_at: null,
    qualifying_spend_microdollars: 0,
    unlock_spend_microdollars: 1_000,
    bonus_credit_microdollars: 500,
    ...overrides,
  };
}

function isBonusCreditInsert(values: unknown): boolean {
  return (
    typeof values === 'object' &&
    values !== null &&
    'description' in values &&
    values.description === 'Kilo Pass organization earned bonus'
  );
}

function createMockTx(options: {
  snapshots: SnapshotRow[];
  insertedEventSnapshotIds?: string[];
  updatedSnapshots?: SnapshotRow[];
  organizationRows?: OrganizationRow[];
}) {
  const insertCalls: InsertCall[] = [];
  const updateCalls: UpdateCall[] = [];
  const selectCalls: SelectCall[] = [];
  const insertedEventSnapshotIds =
    options.insertedEventSnapshotIds ?? options.snapshots.map(snapshot => snapshot.id);
  const updatedSnapshots = options.updatedSnapshots ?? options.snapshots;
  const organizationRows = [...(options.organizationRows ?? [])];
  let bonusInsertCount = 0;

  const insertReturning = async (table: unknown, values: unknown) => {
    if (table === credit_transactions) {
      if (isBonusCreditInsert(values)) {
        bonusInsertCount += 1;
        return [{ id: `bonus-${bonusInsertCount}` }];
      }
      return [{ id: 'credit-1' }];
    }
    if (table === kilo_pass_org_qualifying_spend_events) {
      return insertedEventSnapshotIds.map(issuance_snapshot_id => ({ issuance_snapshot_id }));
    }
    return [];
  };

  const tx = {
    execute: async () => ({ rows: [{ has_kilo_pass_agreement: true }] }),
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        insertCalls.push({ table, values });
        const terminal = {
          returning: () => insertReturning(table, values),
          then: (resolve: (value: unknown) => void) => resolve(undefined),
        };
        return { onConflictDoNothing: () => terminal };
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        const call: UpdateCall = { table, set };
        updateCalls.push(call);
        return {
          where: (where: SQL) => {
            call.where = where;
            return {
              returning: async () =>
                table === kilo_pass_org_issuance_snapshots ? updatedSnapshots : [],
              then: (resolve: (value: unknown) => void) => resolve(undefined),
            };
          },
        };
      },
    }),
    select: (selection?: unknown) => ({
      from: (table: unknown) => ({
        where: (where: SQL) => ({
          for: async () => {
            selectCalls.push({ table, selection, where });
            if (table === kilo_pass_org_issuance_snapshots) return options.snapshots;
            if (table === organizations) {
              const row = organizationRows.shift();
              return row ? [row] : [];
            }
            return [];
          },
        }),
      }),
    }),
  } as unknown as OrganizationTransaction;

  return { tx, insertCalls, updateCalls, selectCalls };
}

const input = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  kiloUserId: '22222222-2222-4222-8222-222222222222',
  amountMicrodollars: 100,
  occurredAt: '2026-12-20T12:00:00.000Z',
  source: 'ai-gateway' as const,
  sourceId: 'consumption-test',
};

describe('recordOrganizationConsumption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('checks parent agreements and child allocation containers in one SELECT', async () => {
    const execute = vi.fn(async (_query: SQL) => ({
      rows: [{ has_kilo_pass_agreement: false }],
    }));
    const tx = { execute } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, {
      organizationId: '11111111-1111-4111-8111-111111111111',
      kiloUserId: '22222222-2222-4222-8222-222222222222',
      amountMicrodollars: 100,
      occurredAt: '2027-07-15T12:00:00.000Z',
      source: 'ai-gateway',
      sourceId: 'single-probe',
    });

    expect(result.recorded).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    const compiled = new PgDialect().sqlToQuery(execute.mock.calls[0][0] as SQL);
    expect(compiled.sql.match(/EXISTS/g)).toHaveLength(2);
    expect(vi.mocked(mutateOrganizationUsage)).toHaveBeenCalledTimes(1);
  });

  it('writes no qualifying-spend rows when no active snapshot matches', async () => {
    const { tx, insertCalls, updateCalls } = createMockTx({ snapshots: [] });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    expect(insertCalls.map(call => call.table)).toEqual([credit_transactions]);
    expect(updateCalls).toHaveLength(0);
  });

  it('batches qualifying-spend event inserts and snapshot updates across snapshots', async () => {
    const first = makeSnapshot({ id: 's1' });
    const second = makeSnapshot({ id: 's2' });
    const { tx, insertCalls, updateCalls } = createMockTx({ snapshots: [first, second] });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    const eventInserts = insertCalls.filter(
      call => call.table === kilo_pass_org_qualifying_spend_events
    );
    expect(eventInserts).toHaveLength(1);
    expect(eventInserts[0]?.values).toEqual([
      {
        issuance_snapshot_id: 's1',
        allocation_container_organization_id: input.organizationId,
        credit_transaction_id: 'credit-1',
        spent_microdollars: input.amountMicrodollars,
        occurred_at: input.occurredAt,
      },
      {
        issuance_snapshot_id: 's2',
        allocation_container_organization_id: input.organizationId,
        credit_transaction_id: 'credit-1',
        spent_microdollars: input.amountMicrodollars,
        occurred_at: input.occurredAt,
      },
    ]);

    const snapshotUpdates = updateCalls.filter(
      call => call.table === kilo_pass_org_issuance_snapshots
    );
    expect(snapshotUpdates).toHaveLength(1);
    expect(snapshotUpdates[0]?.set).toHaveProperty('qualifying_spend_microdollars');
    const compiledWhere = new PgDialect().sqlToQuery(snapshotUpdates[0]?.where as SQL);
    expect(compiledWhere.params).toEqual(expect.arrayContaining(['s1', 's2']));
    expect(compiledWhere.params).toHaveLength(2);
  });

  it('increments only the snapshots whose qualifying-spend event was inserted', async () => {
    const first = makeSnapshot({ id: 's1' });
    const second = makeSnapshot({ id: 's2' });
    const { tx, insertCalls, updateCalls } = createMockTx({
      snapshots: [first, second],
      insertedEventSnapshotIds: ['s1'],
      updatedSnapshots: [first],
    });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    expect(
      insertCalls.filter(call => call.table === kilo_pass_org_qualifying_spend_events)
    ).toHaveLength(1);
    const snapshotUpdates = updateCalls.filter(
      call => call.table === kilo_pass_org_issuance_snapshots
    );
    expect(snapshotUpdates).toHaveLength(1);
    const compiledWhere = new PgDialect().sqlToQuery(snapshotUpdates[0]?.where as SQL);
    expect(compiledWhere.params).toEqual(['s1']);
  });

  it('skips the snapshot update when every qualifying-spend event conflicts', async () => {
    const first = makeSnapshot({ id: 's1' });
    const second = makeSnapshot({ id: 's2' });
    const { tx, insertCalls, updateCalls } = createMockTx({
      snapshots: [first, second],
      insertedEventSnapshotIds: [],
      updatedSnapshots: [],
    });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    const eventInserts = insertCalls.filter(
      call => call.table === kilo_pass_org_qualifying_spend_events
    );
    expect(eventInserts).toHaveLength(1);
    expect(eventInserts[0]?.values).toHaveLength(2);
    expect(
      updateCalls.filter(call => call.table === kilo_pass_org_issuance_snapshots)
    ).toHaveLength(0);
  });

  it('throws when a batch-updated snapshot disappears during consumption', async () => {
    const first = makeSnapshot({ id: 's1' });
    const second = makeSnapshot({ id: 's2' });
    const { tx } = createMockTx({
      snapshots: [first, second],
      updatedSnapshots: [first],
    });

    await expect(recordOrganizationConsumption(tx, input)).rejects.toThrow(
      'organization pass snapshot disappeared during consumption'
    );
  });

  it('batches expired missed-bonus repair updates and audit records', async () => {
    const first = makeSnapshot({
      id: 's1',
      bonus_mode: KiloPassOrgBonusMode.AfterBase,
      window_end: '2020-01-01T00:00:00.000Z',
      qualifying_spend_microdollars: 1_000,
    });
    const second = makeSnapshot({
      id: 's2',
      bonus_mode: KiloPassOrgBonusMode.AfterBase,
      window_end: '2020-01-01T00:00:00.000Z',
      qualifying_spend_microdollars: 1_000,
    });
    const { tx, insertCalls, updateCalls, selectCalls } = createMockTx({
      snapshots: [first, second],
      updatedSnapshots: [
        { ...first, qualifying_spend_microdollars: 1_100 },
        { ...second, qualifying_spend_microdollars: 1_100 },
      ],
    });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    const snapshotUpdates = updateCalls.filter(
      call => call.table === kilo_pass_org_issuance_snapshots
    );
    const repairUpdates = snapshotUpdates.filter(call =>
      Object.prototype.hasOwnProperty.call(call.set, 'repair_completed_at')
    );
    expect(repairUpdates).toHaveLength(1);
    expect(repairUpdates[0]?.set).toEqual({ repair_completed_at: input.occurredAt });
    const repairWhere = new PgDialect().sqlToQuery(repairUpdates[0]?.where as SQL);
    expect(repairWhere.params).toEqual(expect.arrayContaining(['s1', 's2']));
    expect(repairWhere.params).toHaveLength(2);

    const auditInserts = insertCalls.filter(call => call.table === kilo_pass_org_audit_records);
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0]?.values).toEqual([
      {
        agreement_id: first.agreement_id,
        action: 'bonus_missed_after_expiry',
        reason: 'qualifying_spend_repair',
        after_json: {
          issuanceSnapshotId: 's1',
          qualifyingSpendMicrodollars: 1_100,
        },
        idempotency_key: 'kpo:expired-bonus-miss:s1',
      },
      {
        agreement_id: second.agreement_id,
        action: 'bonus_missed_after_expiry',
        reason: 'qualifying_spend_repair',
        after_json: {
          issuanceSnapshotId: 's2',
          qualifyingSpendMicrodollars: 1_100,
        },
        idempotency_key: 'kpo:expired-bonus-miss:s2',
      },
    ]);
    expect(selectCalls.filter(call => call.table === organizations)).toHaveLength(0);
  });

  it('unlocks non-expired bonuses sequentially with fresh organization rows', async () => {
    const first = makeSnapshot({
      id: 's1',
      bonus_mode: KiloPassOrgBonusMode.AfterBase,
      qualifying_spend_microdollars: 1_000,
    });
    const second = makeSnapshot({
      id: 's2',
      bonus_mode: KiloPassOrgBonusMode.AfterBase,
      qualifying_spend_microdollars: 1_000,
    });
    const { tx, insertCalls, updateCalls, selectCalls } = createMockTx({
      snapshots: [first, second],
      organizationRows: [
        { microdollarsUsed: 10, totalMicrodollarsAcquired: 100 },
        { microdollarsUsed: 50, totalMicrodollarsAcquired: 100 },
      ],
    });

    const result = await recordOrganizationConsumption(tx, input);

    expect(result.recorded).toBe(true);
    expect(selectCalls.filter(call => call.table === organizations)).toHaveLength(2);

    const bonusInserts = insertCalls.filter(
      call => call.table === credit_transactions && isBonusCreditInsert(call.values)
    );
    expect(bonusInserts).toHaveLength(2);
    const baselineMicrodollars = bonusInserts.map(call => {
      const values = call.values as { expiration_baseline_microdollars_used: number };
      return values.expiration_baseline_microdollars_used;
    });
    expect(baselineMicrodollars).toEqual([10, 50]);

    const unlockUpdates = updateCalls.filter(
      call =>
        call.table === kilo_pass_org_issuance_snapshots &&
        Object.prototype.hasOwnProperty.call(call.set, 'bonus_unlocked_at')
    );
    expect(unlockUpdates.map(call => call.set.bonus_credit_transaction_id)).toEqual([
      'bonus-1',
      'bonus-2',
    ]);
  });
});
