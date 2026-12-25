import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { CreditTransactionForBlocks } from '@kilocode/web-shared/lib/creditExpiration';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { buildCreditDeductions, getCreditBlocks } from '@/lib/getCreditBlocks';
import {
  computeCreditBlocksFromOpenLots,
  hasPersonalPaidCreditPurchase,
  isPersonalFirstCreditPurchase,
  loadOpenPositivePersonalCreditTransactions,
  loadPersonalCreditDeductionsPage,
} from './personal-credit-queries';

type SqlBuilder = {
  toSQL(): { sql: string; params: unknown[] };
};

/** Intercepts db.select calls, captures SQL, and returns the next result rows. */
function captureSelect(results: unknown[][] = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  let call = 0;
  const originalSelect = db.select.bind(db) as unknown as (...args: unknown[]) => object;
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, property, receiver) {
        if (property === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
            const compiled = (t as SqlBuilder).toSQL();
            queries.push({ sql: compiled.sql, params: compiled.params });
            const rows = results[call] ?? results.at(-1) ?? [];
            call += 1;
            return Promise.resolve(rows).then(resolve, reject);
          };
        }
        const value = Reflect.get(t, property, receiver) as unknown;
        if (typeof value === 'function') {
          return (...methodArgs: unknown[]) => {
            const result = (value as (...args: unknown[]) => object).apply(t, methodArgs);
            return result === t ? receiver : wrap(result);
          };
        }
        return value;
      },
    });
  const spy = jest
    .spyOn(db, 'select')
    .mockImplementation(((...args: unknown[]) => wrap(originalSelect(...args))) as never);
  return { spy, queries };
}

const makeTransaction = (
  id: string,
  amount: number,
  opts: Partial<CreditTransactionForBlocks> = {}
): CreditTransactionForBlocks => ({
  id,
  amount_microdollars: amount,
  expiration_baseline_microdollars_used: opts.expiration_baseline_microdollars_used ?? 0,
  expiry_date: opts.expiry_date ?? null,
  description: opts.description ?? 'Test credits',
  is_free: opts.is_free ?? false,
  credit_category: opts.credit_category ?? null,
  original_transaction_id: opts.original_transaction_id ?? null,
  created_at: opts.created_at ?? '2024-01-01T00:00:00.000Z',
  consumed_microdollars: opts.consumed_microdollars ?? 0,
  retired_microdollars: opts.retired_microdollars ?? 0,
  paid_credit_policy: opts.paid_credit_policy ?? null,
  credit_source: opts.credit_source ?? null,
  source_transaction_id: opts.source_transaction_id ?? null,
});

const ENTITY_ID = 'user-1';
const makeEntity = (microdollars_used: number, total_microdollars_acquired: number) => ({
  id: ENTITY_ID,
  microdollars_used,
  total_microdollars_acquired,
});

describe('personal credit queries', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads only open positive personal lots with remaining exposure and a lateral closure check', async () => {
    const rows = [{ id: 'grant-1' }];
    const { spy, queries } = captureSelect([rows]);

    const result = await loadOpenPositivePersonalCreditTransactions('user-1', db);

    spy.mockRestore();
    expect(result).toBe(rows);
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('left join lateral');
    expect(lower).toContain('from "credit_transactions" "closures"');
    expect(lower).toContain('"closures"."original_transaction_id" = "credit_transactions"."id"');
    expect(lower).toContain('"closed_personal_credit_lots"."original_transaction_id" is null');
    expect(lower).toContain('"credit_transactions"."kilo_user_id" =');
    expect(lower).toContain('"credit_transactions"."organization_id" is null');
    expect(lower).toContain('"credit_transactions"."amount_microdollars" > 0');
    expect(lower).toContain(
      '"credit_transactions"."amount_microdollars" > "credit_transactions"."consumed_microdollars" + "credit_transactions"."retired_microdollars"'
    );
    expect(params).toContain('user-1');
    expect(params).toEqual(
      expect.arrayContaining(['credits_expired', 'orb_credit_expired', 'orb_credit_voided'])
    );
  });

  it('checks for a paid personal purchase with a bounded NULL-safe predicate', async () => {
    const { spy, queries } = captureSelect([[{ id: 'paid-1' }]]);

    const paid = await hasPersonalPaidCreditPurchase('user-1', db);

    spy.mockRestore();
    expect(paid).toBe(true);
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('"credit_transactions"."kilo_user_id" =');
    expect(lower).toContain('"credit_transactions"."organization_id" is null');
    expect(lower).toContain('"credit_transactions"."amount_microdollars" > 0');
    expect(lower).toContain('"credit_transactions"."is_free" = false');
    expect(lower).toContain('"credit_transactions"."paid_credit_policy" is not null');
    expect(lower).toContain(
      '"credit_transactions"."paid_credit_policy" is distinct from \'settlement\''
    );
    expect(lower).toContain('"credit_transactions"."source_transaction_id" is null');
    expect(lower).toContain('limit');
    expect(params).toContain('user-1');
  });

  it('returns false when no paid personal purchase exists', async () => {
    const { spy } = captureSelect([[]]);

    await expect(hasPersonalPaidCreditPurchase('user-1', db)).resolves.toBe(false);
    spy.mockRestore();
  });

  it('answers first-purchase in memory from an open paid lot or falls back to LIMIT 1', async () => {
    const shortCircuit = captureSelect([]);
    const paidLot = makeTransaction('paid-lot', 1000, {
      is_free: false,
      paid_credit_policy: 'one_year',
    });

    await expect(isPersonalFirstCreditPurchase([paidLot], 'user-1', db)).resolves.toBe(false);
    expect(shortCircuit.queries).toHaveLength(0);
    shortCircuit.spy.mockRestore();

    const fallback = captureSelect([[{ id: 'paid-closed-lot' }]]);
    const settlementOnly = makeTransaction('settlement-lot', 1000, {
      is_free: false,
      paid_credit_policy: 'settlement',
    });

    await expect(isPersonalFirstCreditPurchase([settlementOnly], 'user-1', db)).resolves.toBe(
      false
    );
    expect(fallback.queries).toHaveLength(1);
    expect(fallback.queries[0]!.sql.toLowerCase()).toContain(
      '"credit_transactions"."paid_credit_policy" is distinct from \'settlement\''
    );
    fallback.spy.mockRestore();
  });

  it('pages negative personal rows with keyset ordering and loads page sources only by primary key', async () => {
    const sourceA = '00000000-0000-4000-8000-000000000011';
    const sourceB = '00000000-0000-4000-8000-000000000012';
    const overflowSource = '00000000-0000-4000-8000-000000000013';
    const rows = [
      makeTransaction('00000000-0000-4000-8000-000000000101', -1000, {
        original_transaction_id: sourceA,
        created_at: '2026-03-05 00:00:00+00',
      }),
      makeTransaction('00000000-0000-4000-8000-000000000102', -2000, {
        original_transaction_id: sourceB,
        created_at: '2026-03-04 00:00:00+00',
      }),
      makeTransaction('00000000-0000-4000-8000-000000000103', -3000, {
        original_transaction_id: overflowSource,
        created_at: '2026-03-03 00:00:00+00',
      }),
    ];
    const sources = [makeTransaction(sourceA, 1000), makeTransaction(sourceB, 2000)];
    const { spy, queries } = captureSelect([rows, sources]);

    const page = await loadPersonalCreditDeductionsPage('user-1', { limit: 2 }, db);

    spy.mockRestore();
    expect(page.rows.map(row => row.id)).toEqual([rows[0]!.id, rows[1]!.id]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe(`2026-03-04 00:00:00+00|${rows[1]!.id}`);
    expect(page.sourceTransactions).toBe(sources);
    expect(queries).toHaveLength(2);

    const first = queries[0]!;
    const firstSql = first.sql.toLowerCase();
    expect(firstSql).toContain('"credit_transactions"."kilo_user_id" =');
    expect(firstSql).toContain('"credit_transactions"."organization_id" is null');
    expect(firstSql).toContain('"credit_transactions"."amount_microdollars" < 0');
    expect(firstSql).not.toContain(
      '("credit_transactions"."created_at", "credit_transactions"."id") <'
    );
    expect(firstSql).toContain('order by "credit_transactions"."created_at" desc');
    expect(firstSql).toContain('"credit_transactions"."id" desc');
    expect(firstSql).toContain('limit');
    expect(first.params).toContain(3);

    const second = queries[1]!;
    const secondSql = second.sql.toLowerCase();
    expect(secondSql).toContain('"credit_transactions"."kilo_user_id" =');
    expect(secondSql).toContain('"credit_transactions"."organization_id" is null');
    expect(secondSql).toContain('"credit_transactions"."id" in');
    expect(second.params).toEqual(expect.arrayContaining([sourceA, sourceB]));
    expect(second.params).not.toContain(overflowSource);
  });

  it('applies the keyset cursor predicate for the next page', async () => {
    const cursor = '2026-03-04 00:00:00+00|00000000-0000-4000-8000-000000000102';
    const { spy, queries } = captureSelect([[]]);

    const page = await loadPersonalCreditDeductionsPage('user-1', { cursor, limit: 1 }, db);

    spy.mockRestore();
    expect(page).toEqual({ rows: [], sourceTransactions: [], nextCursor: null, hasMore: false });
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('("credit_transactions"."created_at", "credit_transactions"."id") <');
    expect(lower).toContain('::timestamptz,');
    expect(lower).toContain('::uuid)');
    expect(params).toEqual(
      expect.arrayContaining([
        'user-1',
        '2026-03-04 00:00:00+00',
        '00000000-0000-4000-8000-000000000102',
      ])
    );
    expect(params).toContain(2);
  });

  it('skips the source lookup when no page row references a grant', async () => {
    const rows = [
      makeTransaction('00000000-0000-4000-8000-000000000201', -1000, {
        created_at: '2026-03-05 00:00:00+00',
      }),
    ];
    const { spy, queries } = captureSelect([rows]);

    const page = await loadPersonalCreditDeductionsPage('user-1', { limit: 25 }, db);

    spy.mockRestore();
    expect(page.sourceTransactions).toEqual([]);
    expect(page.nextCursor).toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('computes the same credit blocks and total balance as a full-history read', async () => {
    const now = new Date('2024-01-15T00:00:00.000Z');
    const entity = makeEntity(200, 2500);
    const transactions: CreditTransactionForBlocks[] = [
      makeTransaction('g-closed', 500, {
        expiry_date: '2024-01-10',
        created_at: '2024-01-01',
        is_free: true,
      }),
      makeTransaction('expiry-closed', -500, {
        credit_category: 'credits_expired',
        original_transaction_id: 'g-closed',
        created_at: '2024-01-10',
      }),
      makeTransaction('g-expired', 1000, {
        expiry_date: '2024-01-10',
        created_at: '2024-01-02',
        is_free: true,
      }),
      makeTransaction('g-future', 500, {
        expiration_baseline_microdollars_used: 1000,
        expiry_date: '2024-02-01',
        created_at: '2024-01-03',
        is_free: true,
      }),
      makeTransaction('g-nonexpiring', 1000, {
        is_free: false,
        credit_source: 'stripe',
        created_at: '2024-01-04',
      }),
      makeTransaction('g-consumed', 300, {
        consumed_microdollars: 300,
        created_at: '2024-01-05',
      }),
      makeTransaction('g-settlement', 100, {
        paid_credit_policy: 'settlement',
        retired_microdollars: 100,
        created_at: '2024-01-06',
      }),
      makeTransaction('spend', -200, {
        original_transaction_id: 'g-nonexpiring',
        created_at: '2024-01-07',
      }),
    ];
    const openLots = transactions.filter(
      transaction =>
        transaction.amount_microdollars > 0 &&
        transaction.amount_microdollars >
          (transaction.consumed_microdollars ?? 0) + (transaction.retired_microdollars ?? 0) &&
        transaction.id !== 'g-closed'
    );

    const full = await getCreditBlocks(transactions, now, entity, ENTITY_ID);
    const fromOpenLots = computeCreditBlocksFromOpenLots(openLots, now, entity, ENTITY_ID);
    const fromFullInput = computeCreditBlocksFromOpenLots(transactions, now, entity, ENTITY_ID);

    expect(fromOpenLots.creditBlocks).toEqual(full.creditBlocks);
    expect(fromOpenLots.totalBalance_mUsd).toBe(full.totalBalance_mUsd);
    expect(fromFullInput).toEqual(fromOpenLots);
    // The open subset itself is bounded to lots that still expose balance.
    expect(openLots.map(lot => lot.id)).toEqual(['g-expired', 'g-future', 'g-nonexpiring']);
  });

  it('builds the same deductions from a page of negative rows and their source grants', async () => {
    const now = new Date('2024-01-15T00:00:00.000Z');
    const source = makeTransaction('00000000-0000-4000-8000-000000000301', 1_000_000, {
      description: 'Top-up via stripe',
      is_free: false,
      credit_source: 'stripe',
      created_at: '2024-01-01T00:00:00.000Z',
    });
    const deduction = makeTransaction('00000000-0000-4000-8000-000000000302', -1_000_000, {
      description: 'Deducting credits',
      original_transaction_id: source.id,
      created_at: '2024-01-02T00:00:00.000Z',
      expiry_date: '2024-01-02T00:00:00.000Z',
    });

    const full = await getCreditBlocks(
      [source, deduction],
      now,
      makeEntity(1_000_000, 1_000_000),
      ENTITY_ID
    );
    const pageDeductions = await buildCreditDeductions([deduction, source]);

    expect(pageDeductions).toEqual(full.deductions);
    expect(pageDeductions[0]).toMatchObject({
      id: deduction.id,
      amount_mUsd: -1_000_000,
      purchase: { id: source.id, is_free: false, credit_source: 'stripe' },
    });
  });
});
