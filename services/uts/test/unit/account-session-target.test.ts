import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createUtsDb } from '../../src/db/client';
import { accountSessionTarget } from '../../src/sso-authority/prefetch';

/**
 * `accountSessionTarget` resolves a browser session or refresh grant's original WorkOS
 * connection in one primary-key `UNION ALL` query, with browser sessions taking precedence.
 */

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ACCOUNT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GRANT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type TargetRow = {
  id: string;
  accountId: string;
  connection: string | null;
  organization: string | null;
};

function fakeDb(seed: { browser?: TargetRow[]; grants?: TargetRow[] } = {}) {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (
      config: string | { text: string; values?: unknown[] },
      maybeValues?: unknown[]
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values = maybeValues ?? (typeof config === 'string' ? [] : (config.values ?? []));
      queries.push({ text, values });
      const matches = (rows: TargetRow[], id: unknown, accountId: unknown) =>
        rows.filter(row => row.id === id && row.accountId === accountId);
      let rows: unknown[] = [];
      if (text.includes('union all')) {
        const [browserId, browserAccount, grantId, grantAccount] = values;
        type Ranked = [string | null, string | null, number];
        const browserRows: Ranked[] = matches(seed.browser ?? [], browserId, browserAccount).map(
          row => [row.connection, row.organization, 0]
        );
        const grantRows: Ranked[] = matches(seed.grants ?? [], grantId, grantAccount).map(row => [
          row.connection,
          row.organization,
          1,
        ]);
        const [best] = [...browserRows, ...grantRows].sort((left, right) => left[2] - right[2]);
        rows = best === undefined ? [] : [{ connection: best[0], organization: best[1] }];
      } else {
        const [id, accountId] = values;
        const source = text.includes('browser_sessions')
          ? (seed.browser ?? [])
          : (seed.grants ?? []);
        rows = matches(source, id, accountId).map(row => [row.connection, row.organization]);
      }
      return { rows, fields: [], rowCount: rows.length, command: 'SELECT' };
    },
  };
  return { db: createUtsDb(client as unknown as pg.Client), queries };
}

function target(
  overrides: Partial<TargetRow> = {},
  connection: string | null = 'conn_browser',
  organization: string | null = 'org_browser'
): TargetRow {
  return {
    id: GRANT,
    accountId: ACCOUNT,
    connection,
    organization,
    ...overrides,
  };
}

describe('accountSessionTarget', () => {
  it('resolves a browser session in one query', async () => {
    const { db, queries } = fakeDb({ browser: [target()] });
    await expect(accountSessionTarget(db, { accountId: ACCOUNT, grantId: GRANT })).resolves.toEqual(
      { connection: 'conn_browser', organization: 'org_browser' }
    );
    expect(queries).toHaveLength(1);
  });

  it('resolves a refresh grant in the same single query', async () => {
    const { db, queries } = fakeDb({
      grants: [target({}, 'conn_grant', 'org_grant')],
    });
    await expect(accountSessionTarget(db, { accountId: ACCOUNT, grantId: GRANT })).resolves.toEqual(
      { connection: 'conn_grant', organization: 'org_grant' }
    );
    expect(queries).toHaveLength(1);
  });

  it('returns null for an unknown or other-account session in one query', async () => {
    const { db, queries } = fakeDb({
      browser: [target()],
      grants: [target({}, 'conn_grant', 'org_grant')],
    });
    await expect(
      accountSessionTarget(db, { accountId: OTHER_ACCOUNT, grantId: GRANT })
    ).resolves.toBeNull();
    expect(queries).toHaveLength(1);
  });

  it('prefers browser_sessions over refresh_grants, including null SSO fields', async () => {
    const { db, queries } = fakeDb({
      browser: [target({}, null, null)],
      grants: [target({}, 'conn_grant', 'org_grant')],
    });
    await expect(accountSessionTarget(db, { accountId: ACCOUNT, grantId: GRANT })).resolves.toEqual(
      {
        connection: null,
        organization: null,
      }
    );
    expect(queries).toHaveLength(1);
  });

  it('sends one scoped UNION ALL query ordered by precedence and limited to one row', async () => {
    const { db, queries } = fakeDb();
    await accountSessionTarget(db, { accountId: ACCOUNT, grantId: GRANT });
    expect(queries).toHaveLength(1);
    const [{ text, values }] = queries;
    expect(text).toMatch(/union all/i);
    expect(text).toContain('"browser_sessions"."id"');
    expect(text).toContain('"browser_sessions"."account_id"');
    expect(text).toContain('"refresh_grants"."id"');
    expect(text).toContain('"refresh_grants"."account_id"');
    expect(text).toMatch(/order by priority asc/i);
    expect(text).toMatch(/limit 1/i);
    expect(values).toEqual([GRANT, ACCOUNT, GRANT, ACCOUNT]);
  });
});
