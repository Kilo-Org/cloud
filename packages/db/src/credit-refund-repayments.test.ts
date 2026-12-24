import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CreditTransaction } from './schema';
import {
  computeOutstandingRefundDebtsByOwner,
  creditOwnerKey,
  outstandingRefundDebts,
  outstandingRefundDebtsForOwners,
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

function fakeTransaction(results: unknown[][]) {
  const calls: { where: unknown; orderBy: unknown[] }[] = [];
  let resultIndex = 0;
  const tx = {
    select() {
      const call = { where: undefined as unknown, orderBy: [] as unknown[] };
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
    const userReversedRefund = row({
      id: 'refund-user-reversed',
      amount_microdollars: -30,
      refund_principal_microdollars: -30,
    });
    const orgAllocation = row({
      id: 'allocation-org',
      kilo_user_id: 'actor-1',
      organization_id: 'org-abc',
      credit_category: refundDebtAllocationCategory('refund-org'),
      retired_microdollars: 30,
      consumed_microdollars: 10,
    });
    const userAllocation = row({
      id: 'allocation-user',
      credit_category: refundDebtAllocationCategory('refund-user'),
      consumed_microdollars: 15,
    });
    const userReversal = row({
      id: 'reversal-user',
      source_transaction_id: 'refund-user-reversed',
      refund_principal_microdollars: 30,
    });

    const orgOwner = { type: 'organization' as const, id: 'ORG-ABC' };
    const userOwner = { type: 'user' as const, id: 'user-1' };

    const singleOrg = fakeTransaction([[orgRefund], [orgAllocation], []]);
    const singleOrgDebts = await outstandingRefundDebts(singleOrg.tx, orgOwner);
    expect(singleOrgDebts.map(debt => [debt.refund.id, debt.amount])).toEqual([['refund-org', 60]]);
    expect(singleOrg.calls).toHaveLength(3);

    const singleUser = fakeTransaction([
      [userRefund, userReversedRefund],
      [userAllocation],
      [userReversal],
    ]);
    const singleUserDebts = await outstandingRefundDebts(singleUser.tx, userOwner);

    const batch = fakeTransaction([
      [orgRefund],
      [orgAllocation],
      [],
      [userRefund, userReversedRefund],
      [userAllocation],
      [userReversal],
    ]);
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

    const dialect = new PgDialect();
    const organizationScan = dialect.sqlToQuery(batch.calls[0]!.where as never);
    const userScan = dialect.sqlToQuery(batch.calls[3]!.where as never);
    expect(organizationScan.sql).toMatch(/"credit_transactions"\."organization_id" in/i);
    expect(organizationScan.sql).toMatch(/"credit_transactions"\."organization_id" is not null/i);
    expect(userScan.sql).toMatch(/"credit_transactions"\."kilo_user_id" in/i);
    expect(userScan.sql).toMatch(/"credit_transactions"\."organization_id" is null/i);
    expect(batch.calls).toHaveLength(6);
  });
});
