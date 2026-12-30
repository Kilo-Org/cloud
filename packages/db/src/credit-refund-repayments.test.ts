import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CreditTransaction } from './schema';
import {
  computeOutstandingRefundDebtsByOwner,
  creditOwnerKey,
  outstandingRefundDebts,
  outstandingRefundDebtsForOwners,
  recordRefundDebtRepayment,
  refundDebtAllocationCategory,
} from './credit-refund-repayments';

function row(
  overrides: Partial<CreditTransaction> & Pick<CreditTransaction, 'id'>
): CreditTransaction {
  return {
    kilo_user_id: 'user-1',
    organization_id: null,
    amount_microdollars: 0,
    retired_microdollars: 0,
    consumed_microdollars: 0,
    credit_category: 'refund',
    source_transaction_id: null,
    refund_principal_microdollars: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as CreditTransaction;
}

function outstandingRow(refund: CreditTransaction, outstanding_microdollars: number) {
  return { ...refund, outstanding_microdollars };
}

function fakeTransaction(results: unknown[][]) {
  const calls: {
    selection: Record<string, unknown> | undefined;
    where: unknown;
    orderBy: unknown[];
  }[] = [];
  let resultIndex = 0;
  const tx = {
    select(selection?: Record<string, unknown>) {
      const call = { selection, where: undefined as unknown, orderBy: [] as unknown[] };
      const index = resultIndex++;
      calls.push(call);
      const builder = {
        from() {
          return builder;
        },
        where(condition: unknown) {
          call.where = condition;
          return builder;
        },
        orderBy(...columns: unknown[]) {
          call.orderBy = columns;
          return builder;
        },
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
          return Promise.resolve(results[index] ?? []).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return { tx: tx as never, calls };
}

function fakeRepaymentTransaction(results: unknown[][]) {
  const insertCalls: unknown[][] = [];
  let resultIndex = 0;
  const tx = {
    select() {
      const result = results[resultIndex++] ?? [];
      const builder = {
        from() {
          return builder;
        },
        where() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit() {
          return builder;
        },
        then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
    insert() {
      return {
        values(rows: unknown[]) {
          insertCalls.push(rows);
          return Promise.resolve();
        },
      };
    },
  };
  return { tx: tx as never, insertCalls };
}

describe('recordRefundDebtRepayment', () => {
  const grant = row({
    id: 'grant-1',
    amount_microdollars: 1000,
    is_free: false,
    paid_credit_policy: null,
    credit_source: 'purchase',
    expiry_date: '2027-01-01T00:00:00.000Z',
    created_at: '2026-02-01T00:00:00.000Z',
  });

  const refund = (id: string, amount: number, createdAt: string) =>
    row({
      id,
      amount_microdollars: -amount,
      refund_principal_microdollars: -amount,
      created_at: createdAt,
    });

  it('batches oldest-first allocations in one insert and stops when exhausted', async () => {
    const first = refund('refund-1', 40, '2026-01-01T00:00:00.000Z');
    const second = refund('refund-2', 30, '2026-01-02T00:00:00.000Z');
    const third = refund('refund-3', 50, '2026-01-03T00:00:00.000Z');
    const { tx, insertCalls } = fakeRepaymentTransaction([
      [outstandingRow(first, 40), outstandingRow(second, 30), outstandingRow(third, 50)],
      [grant],
    ]);

    await recordRefundDebtRepayment(tx, {
      owner: { type: 'user', id: 'user-1' },
      transactionId: 'grant-1',
      priorAcquired: 0,
      priorUsed: 70,
      amountMicrodollars: 1000,
    });

    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toEqual([
      {
        kilo_user_id: 'user-1',
        organization_id: null,
        source_transaction_id: 'grant-1',
        amount_microdollars: 0,
        consumed_microdollars: 40,
        is_free: true,
        credit_category: refundDebtAllocationCategory('refund-1'),
        description: 'Refund debt absorbed by credit grant',
        paid_credit_policy: 'legacy',
        credit_source: 'purchase',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-02-01T00:00:00.000Z',
        original_baseline_microdollars_used: 70,
      },
      {
        kilo_user_id: 'user-1',
        organization_id: null,
        source_transaction_id: 'grant-1',
        amount_microdollars: 0,
        consumed_microdollars: 30,
        is_free: true,
        credit_category: refundDebtAllocationCategory('refund-2'),
        description: 'Refund debt absorbed by credit grant',
        paid_credit_policy: 'legacy',
        credit_source: 'purchase',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-02-01T00:00:00.000Z',
        original_baseline_microdollars_used: 70,
      },
    ]);
  });

  it('skips zero-amount debts while still batching positive allocations', async () => {
    const zero = refund('refund-zero', 20, '2026-01-01T00:00:00.000Z');
    const positive = refund('refund-positive', 25, '2026-01-02T00:00:00.000Z');
    const { tx, insertCalls } = fakeRepaymentTransaction([
      [outstandingRow(zero, 0), outstandingRow(positive, 25)],
      [grant],
    ]);

    await recordRefundDebtRepayment(tx, {
      owner: { type: 'user', id: 'user-1' },
      transactionId: 'grant-1',
      priorAcquired: 0,
      priorUsed: 30,
      amountMicrodollars: 1000,
    });

    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toHaveLength(1);
    expect(insertCalls[0]![0]).toMatchObject({
      consumed_microdollars: 25,
      credit_category: refundDebtAllocationCategory('refund-positive'),
    });
  });

  it('does not insert when no allocation rows are computed', async () => {
    const zero = refund('refund-zero', 20, '2026-01-01T00:00:00.000Z');
    const { tx, insertCalls } = fakeRepaymentTransaction([[outstandingRow(zero, 0)]]);

    await recordRefundDebtRepayment(tx, {
      owner: { type: 'user', id: 'user-1' },
      transactionId: 'grant-1',
      priorAcquired: 0,
      priorUsed: 20,
      amountMicrodollars: 1000,
    });

    expect(insertCalls).toHaveLength(0);
  });

  it('throws without inserting when the repayment grant does not exist', async () => {
    const outstanding = refund('refund-1', 40, '2026-01-01T00:00:00.000Z');
    const { tx, insertCalls } = fakeRepaymentTransaction([[outstandingRow(outstanding, 40)], []]);

    await expect(
      recordRefundDebtRepayment(tx, {
        owner: { type: 'user', id: 'user-1' },
        transactionId: 'missing-grant',
        priorAcquired: 0,
        priorUsed: 40,
        amountMicrodollars: 1000,
      })
    ).rejects.toThrow('Refund debt repayment grant not found');
    expect(insertCalls).toHaveLength(0);
  });
});

describe('outstanding refund debt computation', () => {
  it('normalizes organization keys to lowercase while preserving user ids', () => {
    expect(creditOwnerKey({ type: 'organization', id: 'ABC-UUID' })).toBe('organization:abc-uuid');
    expect(creditOwnerKey({ type: 'user', id: 'User-ABC' })).toBe('user:User-ABC');
  });

  it('excludes reversed refunds and absorbs retired and consumed allocations', () => {
    const firstRefund = row({
      id: 'refund-1',
      amount_microdollars: -100,
      retired_microdollars: 10,
      refund_principal_microdollars: -100,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    const secondRefund = row({
      id: 'refund-2',
      amount_microdollars: -80,
      retired_microdollars: 0,
      refund_principal_microdollars: -80,
      created_at: '2026-01-02T00:00:00.000Z',
    });
    const reversedRefund = row({
      id: 'refund-3',
      amount_microdollars: -50,
      refund_principal_microdollars: -50,
      created_at: '2026-01-03T00:00:00.000Z',
    });
    const owner = { type: 'user' as const, id: 'user-1' };

    const debts = computeOutstandingRefundDebtsByOwner({
      refunds: [firstRefund, secondRefund, reversedRefund],
      allocations: [
        row({
          id: 'allocation-1',
          credit_category: refundDebtAllocationCategory('refund-1'),
          retired_microdollars: 20,
          consumed_microdollars: 25,
        }),
        row({
          id: 'allocation-2',
          credit_category: refundDebtAllocationCategory('refund-2'),
          retired_microdollars: 0,
          consumed_microdollars: 90,
        }),
      ],
      reversals: [
        row({
          id: 'reversal-3',
          source_transaction_id: 'refund-3',
          refund_principal_microdollars: 50,
        }),
      ],
    });

    const ownerDebts = debts.get(creditOwnerKey(owner));
    expect(ownerDebts?.map(debt => [debt.refund.id, debt.amount])).toEqual([
      ['refund-1', 45],
      ['refund-2', 0],
    ]);
  });

  it('keys organization debts case-insensitively across refunds and allocations', () => {
    const debts = computeOutstandingRefundDebtsByOwner({
      refunds: [
        row({
          id: 'refund-org',
          kilo_user_id: 'actor-1',
          organization_id: 'org-abc',
          amount_microdollars: -40,
          refund_principal_microdollars: -40,
        }),
      ],
      allocations: [
        row({
          id: 'allocation-org',
          kilo_user_id: 'actor-1',
          organization_id: 'ORG-ABC',
          credit_category: refundDebtAllocationCategory('refund-org'),
          consumed_microdollars: 15,
        }),
      ],
      reversals: [],
    });

    expect(debts.get('organization:org-abc')?.map(debt => debt.amount)).toEqual([25]);
  });

  it('keeps single-owner and batched calculations in parity with partitioned scans', async () => {
    const orgRefund = row({
      id: 'refund-org',
      kilo_user_id: 'actor-1',
      organization_id: 'org-abc',
      amount_microdollars: -100,
      refund_principal_microdollars: -100,
    });
    const userRefund = row({
      id: 'refund-user',
      amount_microdollars: -60,
      refund_principal_microdollars: -60,
    });

    const orgOwner = { type: 'organization' as const, id: 'ORG-ABC' };
    const userOwner = { type: 'user' as const, id: 'user-1' };

    const orgDebt = outstandingRow(orgRefund, 60);
    const userDebt = outstandingRow(userRefund, 45);

    const singleOrg = fakeTransaction([[orgDebt]]);
    const singleOrgDebts = await outstandingRefundDebts(singleOrg.tx, orgOwner);
    expect(singleOrgDebts.map(debt => [debt.refund.id, debt.amount])).toEqual([['refund-org', 60]]);
    expect(singleOrg.calls).toHaveLength(1);

    const singleUser = fakeTransaction([[userDebt]]);
    const singleUserDebts = await outstandingRefundDebts(singleUser.tx, userOwner);

    const ownerDialect = new PgDialect();
    const singleOrgScan = ownerDialect.sqlToQuery(singleOrg.calls[0]!.where as never);
    expect(singleOrgScan.sql).toContain('"credit_transactions"."organization_id" = $');
    expect(singleOrgScan.sql).not.toContain('"credit_transactions"."kilo_user_id" = $');
    expect(singleOrgScan.params).toContain('ORG-ABC');
    const singleUserScan = ownerDialect.sqlToQuery(singleUser.calls[0]!.where as never);
    expect(singleUserScan.sql).toContain('"credit_transactions"."kilo_user_id" = $');
    expect(singleUserScan.sql).toContain('"credit_transactions"."organization_id" is null');
    expect(singleUserScan.params).toContain('user-1');

    const batch = fakeTransaction([[orgDebt, userDebt]]);
    const batched = await outstandingRefundDebtsForOwners(batch.tx, [orgOwner, userOwner]);
    expect(
      batched.get(creditOwnerKey(orgOwner))?.map(debt => [debt.refund.id, debt.amount])
    ).toEqual(singleOrgDebts.map(debt => [debt.refund.id, debt.amount]));
    expect(
      batched.get(creditOwnerKey(userOwner))?.map(debt => [debt.refund.id, debt.amount])
    ).toEqual(singleUserDebts.map(debt => [debt.refund.id, debt.amount]));
    expect(singleUserDebts.map(debt => [debt.refund.id, debt.amount])).toEqual([
      ['refund-user', 45],
    ]);
    expect(batch.calls).toHaveLength(1);

    const empty = fakeTransaction([]);
    expect((await outstandingRefundDebtsForOwners(empty.tx, [])).size).toBe(0);
    expect(empty.calls).toHaveLength(0);

    const usersOnly = fakeTransaction([[userDebt]]);
    const usersOnlyDebts = await outstandingRefundDebtsForOwners(usersOnly.tx, [userOwner]);
    expect(usersOnlyDebts.get(creditOwnerKey(userOwner))?.map(debt => debt.refund.id)).toEqual([
      'refund-user',
    ]);
    expect(usersOnly.calls).toHaveLength(1);

    const dialect = new PgDialect();
    const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
    const combinedWhere = batch.calls[0]!.where;
    const combinedScan = dialect.sqlToQuery(combinedWhere as never);
    const combinedSql = normalize(combinedScan.sql);
    expect(combinedSql).toContain('"credit_transactions"."organization_id" in');
    expect(combinedSql).toContain('"credit_transactions"."organization_id" is not null');
    expect(combinedSql).toContain('"credit_transactions"."kilo_user_id" in');
    expect(combinedSql).toContain('"credit_transactions"."organization_id" is null');
    expect(combinedSql).toMatch(
      /"credit_transactions"\."organization_id" in \(.*?\)\s+and\s+"credit_transactions"\."organization_id" is not null\)?\s+or\s+\(?\s*"credit_transactions"\."kilo_user_id" in \(.*?\)\s+and\s+"credit_transactions"\."organization_id" is null/i
    );
    expect(combinedScan.params).toEqual(['org-abc', 'user-1', 0, 0]);

    const selection = batch.calls[0]!.selection?.outstanding_microdollars;
    expect(selection).toBeDefined();
    const selectionSql = normalize(dialect.sqlToQuery(selection as never).sql);
    expect(selectionSql).toMatch(
      /greatest\(\s*0,\s*-"credit_transactions"\."amount_microdollars"\s*-\s*"credit_transactions"\."retired_microdollars"\s*-\s*coalesce\(/
    );
    expect(selectionSql).toContain(
      'select sum("refund_allocation"."retired_microdollars" + "refund_allocation"."consumed_microdollars")'
    );
    expect(selectionSql).toContain(
      `"refund_allocation"."credit_category" = 'refund_debt_absorbed:' || "credit_transactions"."id"::text`
    );
    expect(selectionSql).toContain(
      '"refund_allocation"."organization_id" = "credit_transactions"."organization_id"'
    );
    expect(selectionSql).toContain(
      '"refund_allocation"."kilo_user_id" = "credit_transactions"."kilo_user_id"'
    );

    const whereSql = normalize(combinedScan.sql);
    expect(whereSql).toContain('not exists (');
    expect(whereSql).toContain(
      '"refund_reversal"."source_transaction_id" = "credit_transactions"."id"'
    );
    expect(whereSql).toContain('"refund_reversal"."refund_principal_microdollars" is not null');
    expect(whereSql).toContain('"refund_reversal"."refund_principal_microdollars" > 0');
    expect(whereSql).toContain(
      '"refund_reversal"."organization_id" = "credit_transactions"."organization_id"'
    );
    expect(whereSql).toContain(
      '"refund_reversal"."kilo_user_id" = "credit_transactions"."kilo_user_id"'
    );
  });
});
