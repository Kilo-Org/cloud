import { afterEach, describe, expect, test } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getProfileOrganizations, profileOrganizationsFromRows } from './organizations';

type SqlBuilder = {
  toSQL(): { sql: string };
};

/** Intercepts db.select calls, captures SQL, and returns `rows` without touching a database. */
function captureSelect(rows: unknown[] = []) {
  const queries: string[] = [];
  const originalSelect = db.select.bind(db) as unknown as (...args: unknown[]) => object;
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, property, receiver) {
        if (property === 'then') {
          return (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
            const { sql } = (t as unknown as SqlBuilder).toSQL();
            queries.push(sql);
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

describe('getProfileOrganizations', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('default path selects only narrow columns without the billing self-join', async () => {
    const { spy, queries } = captureSelect();

    await getProfileOrganizations('user-1');

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    const sql = queries[0];
    const lower = sql.toLowerCase();
    const projection = lower.slice(
      lower.indexOf('select ') + 'select '.length,
      lower.indexOf(' from ')
    );

    expect(lower).not.toContain('billing_organization');
    expect(projection).toContain('"organizations"."id"');
    expect(projection).toContain('"organizations"."name"');
    expect(projection).toContain('"organizations"."parent_organization_id"');
    expect(projection).toContain('"organization_memberships"."role"');
    expect(projection).not.toContain('"settings"');
    expect(lower).toContain('"organizations"."deleted_at" is null');
    const orderBy = lower.slice(lower.indexOf('order by'));
    const createdAtIndex = orderBy.indexOf('"organizations"."created_at" asc');
    expect(orderBy).toContain('is_sales_demo');
    expect(orderBy.indexOf('is_sales_demo')).toBeLessThan(createdAtIndex);
    expect(createdAtIndex).toBeLessThan(orderBy.indexOf('"organizations"."id" asc'));
  });

  test('hides a parent organization when the user is also a member of its child', async () => {
    const { spy } = captureSelect([
      { id: 'parent', name: 'Parent', parent_organization_id: null, role: 'owner' },
      { id: 'child', name: 'Child', parent_organization_id: 'parent', role: 'member' },
      { id: 'other', name: 'Other', parent_organization_id: null, role: 'owner' },
    ]);

    const result = await getProfileOrganizations('user-1');

    spy.mockRestore();
    expect(result).toEqual([
      { id: 'child', name: 'Child', role: 'member' },
      { id: 'other', name: 'Other', role: 'owner' },
    ]);
  });

  test('excludeAccessBlocked still evaluates billing entitlements', async () => {
    const { spy, queries } = captureSelect([]);

    await getProfileOrganizations('user-1', { excludeAccessBlocked: true });

    spy.mockRestore();
    expect(queries).toHaveLength(1);
    expect(queries[0].toLowerCase()).toContain('billing_organization');
    expect(queries[0].toLowerCase()).toContain('"organizations"."settings"');
  });
});

describe('profileOrganizationsFromRows', () => {
  test('includes access-blocked organizations when excludeAccessBlocked is omitted', () => {
    const row = {
      organization: {
        id: 'blocked',
        name: 'Blocked',
        parent_organization_id: null,
      },
      membership: { role: 'owner' },
      billingEntitlement: {
        created_at: '2020-01-01T00:00:00.000Z',
        free_trial_end_at: '2020-01-02T00:00:00.000Z',
        require_seats: true,
        settings: {},
      },
      latestSeatPurchaseStatus: null,
    };

    expect(
      profileOrganizationsFromRows([row as never], {}, new Date('2026-01-01T00:00:00.000Z'))
    ).toEqual([{ id: 'blocked', name: 'Blocked', role: 'owner' }]);
    expect(
      profileOrganizationsFromRows(
        [row as never],
        { excludeAccessBlocked: true },
        new Date('2026-01-01T00:00:00.000Z')
      )
    ).toEqual([]);
  });
});
