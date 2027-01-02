import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadOpenExpiringCreditTransactions } from './open-expiring-credits';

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

describe('loadOpenExpiringCreditTransactions', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads only open positive expiring personal grants with one lateral closure lookup', async () => {
    const rows = [{ id: 'grant-1' }];
    const { spy, queries } = captureSelect(rows);

    const result = await loadOpenExpiringCreditTransactions({ type: 'user', id: 'user-1' }, db);

    spy.mockRestore();
    expect(result).toBe(rows);
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();
    const projection = lower.slice(
      lower.indexOf('select ') + 'select '.length,
      lower.indexOf(' from "credit_transactions"')
    );

    expect(projection).not.toContain('credit_category');
    expect(projection).not.toContain('created_at');
    expect(lower).toContain('left join lateral');
    expect(lower).toContain('from "credit_transactions" "closures"');
    expect(lower).toContain('"closures"."original_transaction_id" = "credit_transactions"."id"');
    expect(lower).toContain('limit');
    expect(lower).toContain(') "closed_credit_lots" on (');
    expect(lower).toContain('"closed_credit_lots"."kilo_user_id" =');
    expect(lower).toContain('"closed_credit_lots"."credit_category" in (');
    expect(lower).toContain('"credit_transactions"."kilo_user_id" =');
    expect(lower).toContain('"credit_transactions"."organization_id" is null');
    expect(lower).toContain('"credit_transactions"."amount_microdollars" > 0');
    expect(lower).toContain('"credit_transactions"."expiry_date" is not null');
    expect(lower).toContain('"closed_credit_lots"."original_transaction_id" is null');
    expect(params).toContain('user-1');
    expect(params).toEqual(
      expect.arrayContaining(['credits_expired', 'orb_credit_expired', 'orb_credit_voided'])
    );
  });

  it('uses the organization positive-expiry predicate for organization grants', async () => {
    const { spy, queries } = captureSelect([]);

    await loadOpenExpiringCreditTransactions({ type: 'organization', id: 'org-1' }, db);

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const { sql, params } = queries[0]!;
    const lower = sql.toLowerCase();

    expect(lower).toContain('"credit_transactions"."organization_id" =');
    expect(lower).not.toContain('kilo_user_id');
    expect(lower).toContain('"credit_transactions"."amount_microdollars" > 0');
    expect(lower).toContain('"credit_transactions"."expiry_date" is not null');
    expect(lower).toContain('left join lateral');
    expect(lower).toContain('from "credit_transactions" "closures"');
    expect(lower).toContain('"closures"."original_transaction_id" = "credit_transactions"."id"');
    expect(lower).toContain('limit');
    expect(lower).toContain(') "closed_credit_lots" on (');
    expect(lower).toContain('"closed_credit_lots"."organization_id" =');
    expect(lower).toContain('"closed_credit_lots"."credit_category" in (');
    expect(lower).toContain('"closed_credit_lots"."original_transaction_id" is null');
    expect(params.filter(param => param === 'org-1')).toHaveLength(2);
    expect(params).toEqual(
      expect.arrayContaining(['credits_expired', 'orb_credit_expired', 'orb_credit_voided'])
    );
  });
});
