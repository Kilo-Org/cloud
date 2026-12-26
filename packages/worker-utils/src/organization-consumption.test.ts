import { credit_transactions } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN,
  ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX,
  excludeOrganizationConsumptionTransactionsSql,
  isOrganizationConsumptionCreditCategory,
  recordOrganizationConsumption,
} from './organization-consumption';
import type { OrganizationTransaction } from './organization-usage';

const dialect = new PgDialect();
const compiledSql = (query: SQL) => dialect.sqlToQuery(query).sql;

describe('organization consumption credit category filter', () => {
  it('exposes one canonical prefix for source identities and category matching', () => {
    expect(ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX).toBe('kpo:consumption:');
    expect(ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN).toBe(
      `${ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX}%`
    );
    expect(isOrganizationConsumptionCreditCategory('kpo:consumption:models')).toBe(true);
    expect(
      isOrganizationConsumptionCreditCategory(
        `${ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_PREFIX}ai-gateway:request`
      )
    ).toBe(true);
    expect(isOrganizationConsumptionCreditCategory('purchase')).toBe(false);
    expect(isOrganizationConsumptionCreditCategory(null)).toBe(false);
    expect(isOrganizationConsumptionCreditCategory(undefined)).toBe(false);
  });

  it('excludes consumption categories in SQL while keeping NULL categories visible', () => {
    const query = excludeOrganizationConsumptionTransactionsSql();
    const rendered = dialect.sqlToQuery(query);

    expect(rendered.sql).toBe('(credit_category is null or credit_category not like $1)');
    expect(rendered.params).toEqual([ORGANIZATION_CONSUMPTION_CREDIT_CATEGORY_LIKE_PATTERN]);
  });

  it('matches the partial index predicate for the visible organization ledger', () => {
    const ledgerIndex = getTableConfig(credit_transactions).indexes.find(
      candidate => candidate.config.name === 'IDX_credit_transactions_org_visible_created_id'
    );
    expect(ledgerIndex).toBeDefined();
    const where = ledgerIndex?.config.where;
    if (!where) throw new Error('missing visible organization ledger index predicate');
    const indexPredicate = dialect.sqlToQuery(where);

    const queryPredicate = excludeOrganizationConsumptionTransactionsSql(
      credit_transactions.credit_category
    );
    const renderedQuery = dialect.sqlToQuery(queryPredicate);
    const queryPredicateSql = renderedQuery.sql.replace(
      '$1',
      `'${String(renderedQuery.params[0])}'`
    );
    const normalize = (query: string) =>
      query
        .split(/('(?:[^']|'')*')/)
        .map((part, index) => (index % 2 === 1 ? part : part.replace(/\s+/g, ' ').toLowerCase()))
        .join('');
    expect(normalize(indexPredicate.sql)).toBe(
      normalize(`"credit_transactions"."organization_id" IS NOT NULL AND ${queryPredicateSql}`)
    );
  });
});

const baseInput = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  kiloUserId: '22222222-2222-4222-8222-222222222222',
  amountMicrodollars: 100,
  occurredAt: '2027-07-15T12:00:00.000Z',
  source: 'ai-gateway' as const,
  sourceId: 'single-probe',
};

const mutationRow = {
  recorded: true,
  has_kilo_pass_agreement: false,
  credit_transaction_id: null,
  organization_row_exists: true,
  total_microdollars_acquired: 1_000,
  previous_microdollars_used: 0,
  new_microdollars_used: 100,
  settings: null,
  auto_top_up_enabled: false,
};

describe('recordOrganizationConsumption', () => {
  it('folds the agreement probe and charge into one CTE statement', async () => {
    const execute = vi.fn(async (_query: SQL) => ({ rows: [mutationRow] }));
    const tx = { execute } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, baseInput);

    expect(result.recorded).toBe(true);
    expect(result.organizationUsage).toEqual({
      crossedMinimumBalance: false,
      recipients: [],
      minimumBalanceMicrodollars: null,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const compiled = compiledSql(execute.mock.calls[0][0] as SQL);
    const agreementProbe = compiled.slice(
      compiled.indexOf('agreement_probe AS'),
      compiled.indexOf('consumption_credit AS')
    );
    expect(agreementProbe.match(/EXISTS/g)).toHaveLength(2);
    expect(compiled).toContain('agreement_probe AS');
    expect(compiled).toContain('consumption_credit AS');
    expect(compiled).toContain('apply_charge AS');
    expect(compiled).toContain('member_usage AS');
    expect(compiled).toContain('updated_organization AS');
  });

  it('returns recorded false without charging when a Kilo Pass debit conflicts', async () => {
    const execute = vi.fn(async (_query: SQL) => ({
      rows: [
        {
          ...mutationRow,
          recorded: false,
          has_kilo_pass_agreement: true,
          organization_row_exists: false,
          total_microdollars_acquired: null,
          previous_microdollars_used: null,
          new_microdollars_used: null,
        },
      ],
    }));
    const select = vi.fn();
    const tx = { execute, select } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, baseInput);

    expect(result.recorded).toBe(false);
    expect(result.organizationUsage).toEqual({
      crossedMinimumBalance: false,
      recipients: [],
      minimumBalanceMicrodollars: null,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const compiled = compiledSql(execute.mock.calls[0][0] as SQL);
    expect(compiled).toContain('INSERT INTO "credit_transactions"');
    expect(compiled).toContain('ON CONFLICT DO NOTHING');
    expect(compiled).toContain('NOT agreement_probe.has_kilo_pass_agreement');
    expect(compiled).toContain('EXISTS (SELECT 1 FROM consumption_credit)');
    const memberUsage = compiled.slice(
      compiled.indexOf('member_usage AS'),
      compiled.indexOf('updated_organization AS')
    );
    const updatedOrganization = compiled.slice(compiled.indexOf('updated_organization AS'));
    expect(memberUsage).toContain('EXISTS (SELECT 1 FROM apply_charge WHERE should_apply)');
    expect(updatedOrganization).toContain('EXISTS (SELECT 1 FROM apply_charge WHERE should_apply)');
    expect(select).not.toHaveBeenCalled();
  });

  it('batches qualifying spend writes and expired repairs in O(1) statements', async () => {
    const snapshots = [1, 2, 3].map(index => ({
      id: `33333333-3333-4333-8333-00000000000${index}`,
    }));
    const expiredRows = snapshots.map(snapshot => ({
      id: snapshot.id,
      agreement_id: '44444444-4444-4444-8444-444444444444',
      window_end: '2025-06-01T00:00:00.000Z',
      bonus_mode: 'after_base',
      bonus_unlocked_at: null,
      qualifying_spend_microdollars: 100,
      unlock_spend_microdollars: 100,
      bonus_credit_microdollars: 1_000_000,
    }));

    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            ...mutationRow,
            has_kilo_pass_agreement: true,
            credit_transaction_id: '55555555-5555-4555-8555-555555555555',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: expiredRows })
      .mockResolvedValueOnce({ rows: [] });

    const forMock = vi.fn(async () => snapshots);
    const whereMock = vi.fn(() => ({ for: forMock }));
    const fromMock = vi.fn(() => ({ where: whereMock }));
    const select = vi.fn(() => ({ from: fromMock }));
    const tx = { execute, select } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, baseInput);

    expect(result.recorded).toBe(true);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(select).toHaveBeenCalledTimes(1);
    expect(whereMock).toHaveBeenCalledTimes(1);
    expect(forMock).toHaveBeenCalledWith('update');

    const spendSql = compiledSql(execute.mock.calls[1][0] as SQL);
    expect(spendSql).toContain('inserted_events AS');
    expect(spendSql.match(/INSERT INTO/g)).toHaveLength(1);
    expect(spendSql.match(/UPDATE /g)).toHaveLength(1);
    expect(spendSql).toContain('"kilo_pass_org_issuance_snapshots"."id" IN');

    const repairSql = compiledSql(execute.mock.calls[2][0] as SQL);
    expect(repairSql).toContain('repaired AS');
    expect(repairSql.match(/UPDATE /g)).toHaveLength(1);
    expect(repairSql.match(/INSERT INTO/g)).toHaveLength(1);
    expect(repairSql).toContain('jsonb_build_object');
  });

  it('unlocks bonuses in locked snapshot order even when RETURNING rows are reversed', async () => {
    const snapshotA = { id: '33333333-3333-4333-8333-000000000001' };
    const snapshotB = { id: '33333333-3333-4333-8333-000000000002' };
    const bonusRow = (id: string, windowEnd: string) => ({
      id,
      agreement_id: '44444444-4444-4444-8444-444444444444',
      window_end: windowEnd,
      bonus_mode: 'after_base',
      bonus_unlocked_at: null,
      qualifying_spend_microdollars: 100,
      unlock_spend_microdollars: 100,
      bonus_credit_microdollars: 1_000_000,
    });
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            ...mutationRow,
            has_kilo_pass_agreement: true,
            credit_transaction_id: '55555555-5555-4555-8555-555555555555',
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          bonusRow(snapshotB.id, '2027-09-01T00:00:00.000Z'),
          bonusRow(snapshotA.id, '2027-08-01T00:00:00.000Z'),
        ],
      });
    const organizationsSeen = [
      { microdollarsUsed: 100, totalMicrodollarsAcquired: 1_000 },
      { microdollarsUsed: 250, totalMicrodollarsAcquired: 1_000 },
    ];
    let selectCall = 0;
    const select = vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          for: vi.fn(async () => {
            const call = selectCall++;
            return call === 0 ? [snapshotA, snapshotB] : [organizationsSeen[call - 1]];
          }),
        })),
      })),
    }));
    const insertedValues: Array<{
      credit_category?: string;
      expiration_baseline_microdollars_used?: number;
      original_baseline_microdollars_used?: number;
    }> = [];
    const insert = vi.fn(() => ({
      values: vi.fn(
        (values: {
          credit_category?: string;
          expiration_baseline_microdollars_used?: number;
          original_baseline_microdollars_used?: number;
        }) => {
          insertedValues.push(values);
          return {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(async () => [{ id: `bonus-${insertedValues.length}` }]),
            })),
          };
        }
      ),
    }));
    const update = vi.fn(() => ({
      set: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
    }));
    const tx = { execute, select, insert, update } as unknown as OrganizationTransaction;

    const result = await recordOrganizationConsumption(tx, baseInput);

    expect(result.recorded).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insertedValues.map(values => values.credit_category)).toEqual([
      `kpo:bonus-unlock:${snapshotA.id}`,
      `kpo:bonus-unlock:${snapshotB.id}`,
    ]);
    expect(insertedValues.map(values => values.expiration_baseline_microdollars_used)).toEqual([
      100, 250,
    ]);
    expect(insertedValues.map(values => values.original_baseline_microdollars_used)).toEqual([
      100, 250,
    ]);
  });

  it('checks expiry as each locked snapshot is reached', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-07-15T12:00:00.000Z'));
    try {
      const snapshotA = { id: '33333333-3333-4333-8333-000000000001' };
      const snapshotB = { id: '33333333-3333-4333-8333-000000000002' };
      const bonusRow = (id: string, windowEnd: string) => ({
        id,
        agreement_id: '44444444-4444-4444-8444-444444444444',
        window_end: windowEnd,
        bonus_mode: 'after_base',
        bonus_unlocked_at: null,
        qualifying_spend_microdollars: 100,
        unlock_spend_microdollars: 100,
        bonus_credit_microdollars: 1_000_000,
      });
      const execute = vi
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              ...mutationRow,
              has_kilo_pass_agreement: true,
              credit_transaction_id: '55555555-5555-4555-8555-555555555555',
            },
          ],
        })
        .mockResolvedValueOnce({
          rows: [
            bonusRow(snapshotA.id, '2027-09-01T00:00:00.000Z'),
            bonusRow(snapshotB.id, '2027-08-01T00:00:00.000Z'),
          ],
        })
        .mockResolvedValueOnce({ rows: [] });
      let selectCall = 0;
      const select = vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            for: vi.fn(async () => {
              const call = selectCall++;
              return call === 0
                ? [snapshotA, snapshotB]
                : [{ microdollarsUsed: 100, totalMicrodollarsAcquired: 1_000 }];
            }),
          })),
        })),
      }));
      const insertedCategories: string[] = [];
      const insert = vi.fn(() => ({
        values: vi.fn((values: { credit_category?: string }) => {
          if (values.credit_category) insertedCategories.push(values.credit_category);
          if (values.credit_category === `kpo:bonus-unlock:${snapshotA.id}`) {
            vi.setSystemTime(new Date('2027-08-15T12:00:00.000Z'));
          }
          return {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(async () => [{ id: `bonus-${insertedCategories.length}` }]),
            })),
          };
        }),
      }));
      const update = vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn(async () => undefined) })),
      }));
      const tx = { execute, select, insert, update } as unknown as OrganizationTransaction;

      const result = await recordOrganizationConsumption(tx, baseInput);

      expect(result.recorded).toBe(true);
      expect(insertedCategories).toEqual([`kpo:bonus-unlock:${snapshotA.id}`]);
      expect(execute).toHaveBeenCalledTimes(3);
      const repairSql = compiledSql(execute.mock.calls[2][0] as SQL);
      expect(repairSql).toContain('repaired AS');
      expect(repairSql).toContain('bonus_missed_after_expiry');
    } finally {
      vi.useRealTimers();
    }
  });
});
