import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  hasPersonalPaidCreditTransaction,
  loadOpenPersonalCreditLots,
  loadPersonalCreditDeductionsPage,
} from './personal-credit-blocks';

type SqlBuilder = {
  toSQL(): { sql: string; params: unknown[] };
};

/** Intercepts db.select calls, captures SQL, and returns `rows` without touching a database. */
function captureSelect(rows: unknown[] = []) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const originalSelect = db.select.bind(db) as unknown as (...args: unknown[]) => object;
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, property, receiver) {
        if (property === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
            const compiled = (t as SqlBuilder).toSQL();
            queries.push({ sql: compiled.sql, params: compiled.params });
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

describe('personal credit block loaders', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads only open positive personal lots with remaining exposure and a lateral closure lookup', async () => {
    const { spy, queries } = captureSelect([]);

    await loadOpenPersonalCreditLots('00000000-0000-4000-8000-000000000001', db);

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('left join lateral');
    expect(lower).toContain('from "credit_transactions" "closures"');
    expect(lower).toContain('"closures"."original_transaction_id" = "credit_transactions"."id"');
    expect(lower).toContain('limit');
    expect(lower).toContain('"credit_transactions"."amount_microdollars" > 0');
    expect(lower).toContain(
      '"credit_transactions"."amount_microdollars" > "credit_transactions"."consumed_microdollars" + "credit_transactions"."retired_microdollars"'
    );
    expect(lower).toContain('"credit_transactions"."organization_id" is null');
    expect(lower).toContain('"closed_credit_lots"."original_transaction_id" is null');
    expect(params).toContain('00000000-0000-4000-8000-000000000001');
    expect(params).toEqual(
      expect.arrayContaining(['credits_expired', 'orb_credit_expired', 'orb_credit_voided'])
    );
  });

  it('probes paid credit with a LIMIT 1 query matching the first-purchase predicate', async () => {
    const { spy, queries } = captureSelect([{ id: 'paid-1' }]);

    const result = await hasPersonalPaidCreditTransaction(
      '00000000-0000-4000-8000-000000000001',
      db
    );

    spy.mockRestore();
    expect(result).toBe(true);
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('limit');
    expect(lower).toContain('"is_free" = ');
    expect(params).toContain(false);
    expect(lower).toContain('"paid_credit_policy" is not null');
    expect(lower).toContain('"paid_credit_policy" is distinct from \'settlement\'');
    expect(lower).toContain('"source_transaction_id" is null');
    expect(params).toContain('00000000-0000-4000-8000-000000000001');
  });

  it('pages deductions with an index-friendly keyset predicate, ordering, and limit + 1', async () => {
    const cursor = {
      createdAt: '2026-12-24 10:11:12.123456+00',
      id: '00000000-0000-4000-8000-000000000002',
    };
    const { spy, queries } = captureSelect([]);

    await loadPersonalCreditDeductionsPage(
      { kiloUserId: '00000000-0000-4000-8000-000000000001', cursor, limit: 2 },
      db
    );

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('"credit_transactions"."amount_microdollars" < 0');
    expect(lower).toContain('"credit_transactions"."organization_id" is null');
    expect(lower).toContain('"credit_transactions"."created_at" <= ');
    expect(lower).toContain('"credit_transactions"."created_at" < ');
    expect(lower).toContain('"credit_transactions"."id" < ');
    expect(lower).toContain(
      'order by "deduction_page"."created_at" desc, "deduction_page"."id" desc'
    );
    expect(lower).toContain('limit');
    expect(params).toContain(cursor.createdAt);
    expect(params).toContain(cursor.id);
    expect(params).toContain(3);
    expect(lower).toContain(
      'left join "credit_transactions" "source_credit_transaction" on "source_credit_transaction"."id" = "deduction_page"."original_transaction_id"'
    );
  });

  it('preserves full cursor precision and resolves source grant metadata for page rows', async () => {
    const rows = [
      {
        id: '00000000-0000-4000-8000-000000000003',
        created_at: '2026-12-24 10:11:12.123456+00',
        description: 'Expired: Promotional credits',
        credit_category: 'credits_expired',
        amount_microdollars: -1_000_000,
        original_transaction_id: '00000000-0000-4000-8000-000000000010',
        source_id: '00000000-0000-4000-8000-000000000010',
        source_created_at: '2026-11-01 00:00:00.000001+00',
        source_description: 'Promotional credits',
        source_credit_category: 'influencer',
        source_amount_microdollars: 1_000_000,
        source_is_free: true,
        source_credit_source: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        created_at: '2026-12-23 09:10:11.654321+00',
        description: 'Usage charge',
        credit_category: null,
        amount_microdollars: -500_000,
        original_transaction_id: null,
        source_id: null,
        source_created_at: null,
        source_description: null,
        source_credit_category: null,
        source_amount_microdollars: null,
        source_is_free: null,
        source_credit_source: null,
      },
      {
        id: '00000000-0000-4000-8000-000000000001',
        created_at: '2026-12-22 08:09:10.000000+00',
        description: 'Older charge',
        credit_category: null,
        amount_microdollars: -100_000,
        original_transaction_id: null,
        source_id: null,
        source_created_at: null,
        source_description: null,
        source_credit_category: null,
        source_amount_microdollars: null,
        source_is_free: null,
        source_credit_source: null,
      },
    ];
    const { spy } = captureSelect(rows);

    const page = await loadPersonalCreditDeductionsPage(
      { kiloUserId: '00000000-0000-4000-8000-000000000099', limit: 2 },
      db
    );

    spy.mockRestore();
    expect(page.entries.map(entry => entry.transaction.id)).toEqual([rows[0]!.id, rows[1]!.id]);
    expect(page.entries[0]!.source).toEqual({
      id: rows[0]!.source_id,
      created_at: '2026-11-01 00:00:00.000001+00',
      description: 'Promotional credits',
      credit_category: 'influencer',
      amount_microdollars: 1_000_000,
      is_free: true,
      credit_source: null,
    });
    expect(page.entries[1]!.source).toBeNull();
    expect(page.nextCursor).toEqual({
      createdAt: '2026-12-23 09:10:11.654321+00',
      id: rows[1]!.id,
    });
  });
});
