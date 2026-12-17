import { beforeEach, describe, expect, it } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { readPats } from '../../src/account/credential-reads';
import type { OrgAuthority } from '../../src/sso-authority/ports';

type Row = Record<string, unknown>;

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INPUT = { accountId: ACCOUNT, grantId: GRANT, kid: 'kid_1', orgId: null };

const LIVE_AUTHORITY: OrgAuthority = {
  kind: 'ok',
  appOrganizationId: 'app_org',
  orgName: 'Org',
  workosOrganizationId: 'org_1',
  workosConnectionIds: ['conn_1'],
  workosConnectionId: 'conn_1',
  verifiedDomains: [],
  enforcement: 'required',
};

const state = {
  rows: [] as Row[],
  holderRows: [] as Row[],
  queries: 0,
};

function selectBuilder(fields: Record<string, unknown> | undefined) {
  const builder = {
    _fields: fields,
    from() {
      return builder;
    },
    innerJoin() {
      return builder;
    },
    leftJoin() {
      return builder;
    },
    where() {
      return builder;
    },
    limit() {
      return builder;
    },
    unionAll() {
      return builder;
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      state.queries++;
      const rows = fields && 'pats' in fields ? state.rows : state.holderRows;
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const db = {
  select(fields?: Record<string, unknown>) {
    return selectBuilder(fields);
  },
  $with(_name: string) {
    return {
      as(query: { _fields?: Record<string, unknown> }) {
        const cte: Record<string, unknown> = {};
        for (const key of Object.keys(query._fields ?? {})) cte[key] = { key };
        return cte;
      },
    };
  },
  with(_session: unknown) {
    return {
      select(fields?: Record<string, unknown>) {
        return selectBuilder(fields);
      },
    };
  },
} as unknown as UtsDb;

beforeEach(() => {
  state.rows = [];
  state.holderRows = [];
  state.queries = 0;
});

describe('readPats', () => {
  it('runs one query and returns the PAT list for a live SSO proof', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        pats: [{ id: 'pat_1' }],
      },
    ];
    state.holderRows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1' }];

    const result = await readPats(db, INPUT, LIVE_AUTHORITY);

    expect(result).toEqual({ pats: [{ id: 'pat_1' }] });
    expect(state.queries).toBe(1);
  });

  it('runs one query when no session SSO proof is passed', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        pats: [{ id: 'pat_1' }],
      },
    ];

    const result = await readPats(db, INPUT);

    expect(result).toEqual({ pats: [{ id: 'pat_1' }] });
    expect(state.queries).toBe(1);
  });

  it('returns undefined without an SSO error when the holder has no row', async () => {
    const result = await readPats(db, INPUT, null);

    expect(result).toBeUndefined();
    expect(state.queries).toBe(1);
  });

  it('returns undefined when the projected SSO connection mismatches', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_other',
        selectedSsoOrganization: 'org_1',
        pats: [{ id: 'pat_1' }],
      },
    ];
    state.holderRows = [{ selectedSsoConnection: 'conn_other', selectedSsoOrganization: 'org_1' }];

    const result = await readPats(db, INPUT, LIVE_AUTHORITY);

    expect(result).toBeUndefined();
  });

  it('raises orgAuthorityUnavailable for an SSO-bound session with no authority', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        pats: [{ id: 'pat_1' }],
      },
    ];
    state.holderRows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1' }];

    await expect(readPats(db, INPUT, null)).rejects.toThrow();
  });

  it('returns the PAT list for a session with no bound SSO connection', async () => {
    state.rows = [
      {
        selectedSsoConnection: null,
        selectedSsoOrganization: null,
        pats: [{ id: 'pat_1' }],
      },
    ];

    const result = await readPats(db, INPUT, null);

    expect(result).toEqual({ pats: [{ id: 'pat_1' }] });
    expect(state.queries).toBe(1);
  });
});
