import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  lockAccountSession,
  readBotKeys,
  readPats,
  validateOrgSession,
} from '../../src/account/credential-reads';
import { identityStoreAccount } from '../../src/account/store';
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

const OTHER_CONNECTION_AUTHORITY: OrgAuthority = {
  ...LIVE_AUTHORITY,
  workosConnectionIds: ['conn_other'],
  workosConnectionId: 'conn_other',
};

const dialect = new PgDialect();

function compiled(query: unknown): { sql: string; params: unknown[] } {
  const result = dialect.sqlToQuery(query as Parameters<typeof dialect.sqlToQuery>[0]);
  return { sql: result.sql.replace(/\s+/g, ' '), params: [...result.params] };
}

const state = {
  rows: [] as Row[],
  holderRows: [] as Row[],
  queries: 0,
  shareLocks: 0,
  executes: 0,
  executed: [] as { sql: string; params: unknown[] }[],
  selected: [] as Record<string, unknown>[],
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
    for(mode: string) {
      if (mode === 'share') state.shareLocks++;
      return builder;
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      state.queries++;
      if (fields) state.selected.push(fields);
      const rows = fields && ('pats' in fields || 'keys' in fields) ? state.rows : state.holderRows;
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const db = {
  select(fields?: Record<string, unknown>) {
    return selectBuilder(fields);
  },
  execute(query: unknown) {
    state.executes++;
    state.executed.push(compiled(query));
    return Promise.resolve({ rows: [{ keys: [] }] });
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
  state.shareLocks = 0;
  state.executes = 0;
  state.executed = [];
  state.selected = [];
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

describe('validateOrgSession', () => {
  it('validates a live session in one read without locking or scanning bot keys', async () => {
    state.holderRows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1' }];

    const result = await validateOrgSession(db, INPUT, LIVE_AUTHORITY, LIVE_AUTHORITY);

    expect(result).toEqual({ outcome: 'valid' });
    expect(state.queries).toBe(1);
    expect(state.shareLocks).toBe(0);
    expect(state.executes).toBe(0);
  });

  it('refuses a missing session row', async () => {
    const result = await validateOrgSession(db, INPUT, null, null);

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(state.queries).toBe(1);
  });

  it('refuses a session whose SSO proof does not match the organization authority', async () => {
    state.holderRows = [{ selectedSsoConnection: 'conn_other', selectedSsoOrganization: 'org_1' }];

    const result = await validateOrgSession(db, INPUT, LIVE_AUTHORITY, OTHER_CONNECTION_AUTHORITY);

    expect(result).toEqual({ outcome: 'org_sso_required' });
  });

  it('raises when the original connection authority is unavailable', async () => {
    state.holderRows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1' }];

    await expect(validateOrgSession(db, INPUT, null, null)).rejects.toThrow();
  });
});

describe('lockAccountSession', () => {
  it('locks refresh_grants and browser_sessions with for share in one statement', async () => {
    await lockAccountSession(db, { accountId: ACCOUNT, grantId: GRANT });

    expect(state.executes).toBe(1);
    expect(state.shareLocks).toBe(0);
    expect(state.executed).toHaveLength(1);
    const [{ sql, params }] = state.executed;
    const grantStart = sql.indexOf('grant_lock as materialized');
    const browserStart = sql.indexOf('browser_lock as materialized');
    expect(grantStart).toBeGreaterThanOrEqual(0);
    expect(browserStart).toBeGreaterThan(grantStart);
    const grantCte = sql.slice(grantStart, browserStart);
    const browserCte = sql.slice(browserStart);
    expect(grantCte).toContain('from "uts"."refresh_grants"');
    expect(grantCte).toContain('for share');
    expect(browserCte).toContain('from "uts"."browser_sessions"');
    expect(browserCte).toContain('for share');
    expect(params).toEqual([GRANT, ACCOUNT, GRANT, ACCOUNT]);
  });
});

describe('readBotKeys', () => {
  it('locks the session in one statement and reads holder and keys in one query', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        keys: [],
      },
    ];

    const result = await readBotKeys(
      db,
      { ...INPUT, orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      null,
      LIVE_AUTHORITY
    );

    expect(result).toEqual({ outcome: 'listed', keys: [] });
    expect(state.executes).toBe(1);
    expect(state.queries).toBe(1);
    expect(state.shareLocks).toBe(0);
  });

  it('filters revoked keys so the partial index predicate is implied', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        keys: [],
      },
    ];

    await readBotKeys(
      db,
      { ...INPUT, orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      null,
      LIVE_AUTHORITY
    );

    const { sql, params } = compiled(state.selected[0]?.keys);
    expect(sql).toContain('"org_bot_keys"."status" <> $');
    expect(params).toContain('revoked');
  });

  it('refuses a missing holder session without reading keys', async () => {
    const result = await readBotKeys(
      db,
      { ...INPUT, orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      null,
      LIVE_AUTHORITY
    );

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(state.executes).toBe(1);
    expect(state.queries).toBe(1);
  });

  it('refuses an organization SSO proof mismatch with org_sso_required', async () => {
    state.rows = [
      {
        selectedSsoConnection: 'conn_1',
        selectedSsoOrganization: 'org_1',
        keys: [],
      },
    ];

    const result = await readBotKeys(
      db,
      { ...INPUT, orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      OTHER_CONNECTION_AUTHORITY
    );

    expect(result).toEqual({ outcome: 'org_sso_required' });
    expect(state.executes).toBe(1);
    expect(state.queries).toBe(1);
  });
});

describe('OIDC policy session validation', () => {
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const BOT = 'bot-sa-test';
  const SESSION = { accountId: ACCOUNT, grantId: GRANT, kid: 'kid_1', orgId: ORG };

  function recordingStore() {
    const calls = { transactions: 0, shareLocks: 0, executes: 0 };
    let holderRows: Row[] = [];
    let policyRows: Row[] = [];
    let updateRows: Row[] = [];

    function queryBuilder(kind: 'holder' | 'policy' | 'update') {
      const builder = {
        from() {
          return builder;
        },
        innerJoin() {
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
        set() {
          return builder;
        },
        returning() {
          return Promise.resolve(updateRows);
        },
        unionAll() {
          return builder;
        },
        for(mode: string) {
          if (mode === 'share') calls.shareLocks++;
          return builder;
        },
        then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          const rows = kind === 'holder' ? holderRows : kind === 'policy' ? policyRows : updateRows;
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        return queryBuilder(fields === undefined ? 'policy' : 'holder');
      },
      update() {
        return queryBuilder('update');
      },
      execute() {
        calls.executes++;
        return Promise.resolve({
          rows: [{ connection: null, organization: null, keys: [] }],
        });
      },
    } as unknown as UtsDb;

    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        calls.transactions++;
        return Promise.resolve(work(fakeDb));
      },
    } as unknown as IdentityStore;

    const ports = {
      orgs: async () => ({
        outcome: 'ok' as const,
        organizations: [
          { id: ORG, name: 'Org', role: 'owner' as const, ssoEnforcement: 'off' as const },
        ],
      }),
      sso: async () => ({ outcome: 'retry' as const }),
    };

    return {
      store,
      ports,
      calls,
      setHolderRows(rows: Row[]) {
        holderRows = rows;
      },
      setPolicyRows(rows: Row[]) {
        policyRows = rows;
      },
      setUpdateRows(rows: Row[]) {
        updateRows = rows;
      },
    };
  }

  it('listOidcPolicies validates without a transaction, locks, or org_bot_keys scan', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ selectedSsoConnection: null, selectedSsoOrganization: null }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.listOidcPolicies(SESSION);

    expect(result).toEqual({ outcome: 'listed', policies: [] });
    expect(fake.calls.transactions).toBe(0);
    expect(fake.calls.shareLocks).toBe(0);
    expect(fake.calls.executes).toBe(1);
  });

  it('createOidcPolicy validates without a transaction, locks, or org_bot_keys scan', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ selectedSsoConnection: null, selectedSsoOrganization: null }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.createOidcPolicy({
      ...SESSION,
      botUserId: BOT,
      name: 'ci',
      issuer: 'http://not-https.example',
      subjectPattern: 'repo:acme/app',
    });

    expect(result.outcome).toBe('invalid_request');
    expect(fake.calls.transactions).toBe(0);
    expect(fake.calls.shareLocks).toBe(0);
    expect(fake.calls.executes).toBe(1);
  });

  it('revokeOidcPolicy validates without locks or org_bot_keys scan and atomically records revocation feed entry', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ selectedSsoConnection: null, selectedSsoOrganization: null }]);
    fake.setUpdateRows([{ id: 'policy_1' }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.revokeOidcPolicy({
      ...SESSION,
      policyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });

    expect(result).toBe('revoked');
    expect(fake.calls.transactions).toBe(1);
    expect(fake.calls.shareLocks).toBe(0);
    expect(fake.calls.executes).toBe(2);
  });

  it('preserves OIDC policy refusal outcomes', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ selectedSsoConnection: null, selectedSsoOrganization: null }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    expect(await account.listOidcPolicies(SESSION)).toEqual({ outcome: 'listed', policies: [] });

    fake.setHolderRows([]);
    expect(await account.listOidcPolicies(SESSION)).toEqual({ outcome: 'invalid_session' });
    expect(
      await account.revokeOidcPolicy({
        ...SESSION,
        policyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      })
    ).toBe('invalid_session');
    expect(
      (
        await account.createOidcPolicy({
          ...SESSION,
          botUserId: BOT,
          name: 'ci',
          issuer: 'https://issuer.example',
          subjectPattern: 'repo:acme/app',
        })
      ).outcome
    ).toBe('invalid_session');
  });
});
