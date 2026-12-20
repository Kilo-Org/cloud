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

  const PASS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const POLICY_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  function recordingStore() {
    const calls = { transactions: 0, shareLocks: 0, executes: 0 };
    const executed: { sql: string; params: unknown[] }[] = [];
    let holderRows: Row[] = [];
    let policyRows: Row[] = [];
    let updateRows: Row[] = [];
    let executeFailure: { match: string; error: Error } | undefined;

    function queryBuilder(kind: 'account' | 'holder' | 'policy' | 'tier' | 'update') {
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
          const rows =
            kind === 'account'
              ? [{ id: ACCOUNT, status: 'active' }]
              : kind === 'holder'
                ? holderRows
                : kind === 'policy'
                  ? policyRows
                  : kind === 'tier'
                    ? [{ recent: true, step: false }]
                    : updateRows;
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    function kindOf(fields: Record<string, unknown> | undefined) {
      if (fields === undefined) return 'policy';
      if ('recent' in fields) return 'tier';
      if ('status' in fields && 'id' in fields) return 'account';
      if ('id' in fields && Object.keys(fields).length === 1) return 'policy';
      return 'holder';
    }

    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        return queryBuilder(kindOf(fields));
      },
      update() {
        return queryBuilder('update');
      },
      execute(query: unknown) {
        calls.executes++;
        const { sql, params } = compiled(query);
        executed.push({ sql, params });
        const text = sql.toLowerCase();
        if (executeFailure && text.includes(executeFailure.match)) {
          return Promise.reject(executeFailure.error);
        }
        if (text.includes('pg_try_advisory_xact_lock_shared')) {
          return Promise.resolve({ rows: [{ locked: true }] });
        }
        if (text.includes('as fenced')) {
          return Promise.resolve({ rows: [{ fenced: false }] });
        }
        if (text.includes('insert into') && text.includes('gate_passes')) {
          return Promise.resolve({ rows: [{ id: PASS_ID }] });
        }
        if (text.includes('insert into uts.oidc_trust_policies')) {
          return Promise.resolve({
            rows: [
              {
                id: POLICY_ID,
                orgId: ORG,
                botUserId: BOT,
                name: 'ci',
                issuer: 'https://issuer.example',
                audience: null,
                subjectPattern: 'repo:acme/app',
                extraClaims: {},
                maxTtlSeconds: 600,
                createdBy: ACCOUNT,
                createdAt: '2026-01-01T00:00:00.000Z',
                revokedAt: null,
                revokedBy: null,
                lastUsedAt: null,
                status: 'active',
              },
            ],
          });
        }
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
      executed,
      setHolderRows(rows: Row[]) {
        holderRows = rows;
      },
      setPolicyRows(rows: Row[]) {
        policyRows = rows;
      },
      setUpdateRows(rows: Row[]) {
        updateRows = rows;
      },
      failExecute(match: string, error: Error) {
        executeFailure = { match: match.toLowerCase(), error };
      },
    };
  }

  const HOLDER = {
    amr: ['oauth'],
    clientId: 'kilo-web',
    deviceSessionId: null,
    browserSessionId: '11111111-1111-4111-8111-111111111111',
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
  };

  it('listOidcPolicies validates without a transaction, locks, or org_bot_keys scan', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.listOidcPolicies(SESSION);

    expect(result).toEqual({ outcome: 'listed', policies: [] });
    expect(fake.calls.transactions).toBe(0);
    expect(fake.calls.shareLocks).toBe(0);
    expect(fake.calls.executes).toBe(1);
  });

  it('createOidcPolicy runs in a locked transaction and maps invalid input to invalid_request', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.createOidcPolicy({
      environment: 'production',
      ...SESSION,
      botUserId: BOT,
      name: 'ci',
      issuer: 'http://not-https.example',
      subjectPattern: 'repo:acme/app',
    });

    expect(result.outcome).toBe('invalid_request');
    expect(fake.calls.transactions).toBe(1);
  });

  it('rethrows internal createOidcPolicy failures instead of mapping them to invalid_request', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    const failure = new Error('identity store unavailable');
    fake.failExecute('insert into uts.oidc_trust_policies', failure);
    const account = identityStoreAccount(fake.store, fake.ports);

    await expect(
      account.createOidcPolicy({
        environment: 'production',
        ...SESSION,
        botUserId: BOT,
        name: 'ci',
        issuer: 'https://issuer.example',
        subjectPattern: 'repo:acme/app',
      })
    ).rejects.toBe(failure);
  });

  it('createOidcPolicy inserts the policy, pass, and audit event in one transaction', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.createOidcPolicy({
      environment: 'production',
      ...SESSION,
      botUserId: BOT,
      name: 'ci',
      issuer: 'https://issuer.example',
      subjectPattern: 'repo:acme/app',
    });

    expect(result).toMatchObject({ outcome: 'created', policy: { id: POLICY_ID } });
    expect(fake.calls.transactions).toBe(1);
    expect(
      fake.executed.some(
        statement =>
          statement.params.includes('ai.kilo.uts.oidc_policy.created') &&
          statement.params.some(value => typeof value === 'string' && value.includes(POLICY_ID))
      )
    ).toBe(true);
  });

  it('revokeOidcPolicy locks, audits and records the revocation feed entry in its transaction', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    fake.setUpdateRows([{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.revokeOidcPolicy({
      environment: 'production',
      ...SESSION,
      policyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    });

    expect(result).toBe('revoked');
    expect(fake.calls.transactions).toBe(1);
    expect(
      fake.executed.some(statement => statement.params.includes('ai.kilo.uts.oidc_policy.revoked'))
    ).toBe(true);
    expect(
      fake.executed.some(
        statement =>
          statement.sql.toLowerCase().includes('insert into "uts"."revocations"') &&
          statement.params.includes('dddddddd-dddd-4ddd-8ddd-dddddddddddd')
      )
    ).toBe(true);
  });

  it('preserves OIDC policy refusal outcomes', async () => {
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    const account = identityStoreAccount(fake.store, fake.ports);

    expect(await account.listOidcPolicies(SESSION)).toEqual({ outcome: 'listed', policies: [] });

    fake.setHolderRows([]);
    expect(await account.listOidcPolicies(SESSION)).toEqual({ outcome: 'invalid_session' });
    expect(
      await account.revokeOidcPolicy({
        environment: 'production',
        ...SESSION,
        policyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      })
    ).toBe('invalid_session');
    expect(
      (
        await account.createOidcPolicy({
          environment: 'production',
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

describe('PAT account store preflight and listing', () => {
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const SESSION = { accountId: ACCOUNT, grantId: GRANT, kid: 'kid_1', orgId: null };
  const CREATE_INPUT = {
    ...SESSION,
    environment: 'production' as const,
    name: 'ci',
    tokenHash: new Uint8Array([1, 2, 3]),
    lastFour: '1234',
    scope: 'kilo:read',
    orgId: ORG,
    lifetimeDays: 30,
  };

  function selectBuilder(fields: Record<string, unknown> | undefined, rows: () => Row[]) {
    const builder = {
      _fields: fields,
      from() {
        return builder;
      },
      innerJoin() {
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
        return Promise.resolve(rows()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function listPatsHarness(options: { rows: Row[]; targetRows?: Row[]; ssoResponse: unknown }) {
    const calls = { queries: 0, executes: 0, sso: 0, ssoInputs: [] as unknown[] };
    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        return selectBuilder(fields, () => {
          if (fields && 'pats' in fields) {
            calls.queries++;
            return options.rows;
          }
          return [];
        });
      },
      execute() {
        calls.executes++;
        return Promise.resolve({ rows: options.targetRows ?? [] });
      },
      $with() {
        return {
          as(query: { _fields?: Record<string, unknown> }) {
            const cte: Record<string, unknown> = {};
            for (const key of Object.keys(query._fields ?? {})) cte[key] = { key };
            return cte;
          },
        };
      },
      with() {
        return {
          select(fields?: Record<string, unknown>) {
            return selectBuilder(fields, () => {
              calls.queries++;
              return options.rows;
            });
          },
        };
      },
    } as unknown as UtsDb;
    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction() {
        throw new Error('unexpected transaction');
      },
    } as unknown as IdentityStore;
    const ports = {
      orgs: async () => ({ outcome: 'retry' as const }),
      sso: async (input: unknown) => {
        calls.sso++;
        calls.ssoInputs.push(input);
        return options.ssoResponse;
      },
    } as unknown as Parameters<typeof identityStoreAccount>[1];
    return { account: identityStoreAccount(store, ports), calls };
  }

  it('dispatches org admission and session SSO concurrently and ignores SSO failure on denial', async () => {
    let releaseExecute!: () => void;
    const executeGate = new Promise<void>(resolve => {
      releaseExecute = resolve;
    });
    let orgsStarted = false;
    let executeStarted = false;
    let transactions = 0;
    const fakeDb = {
      execute: async () => {
        executeStarted = true;
        await executeGate;
        throw new Error('sso unavailable');
      },
    } as unknown as UtsDb;
    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        transactions++;
        return Promise.resolve(work(fakeDb));
      },
    } as unknown as IdentityStore;
    const ports = {
      orgs: async () => {
        orgsStarted = true;
        return { outcome: 'not_found' as const };
      },
      sso: async () => ({ outcome: 'not_found' as const }),
    } as unknown as Parameters<typeof identityStoreAccount>[1];
    const account = identityStoreAccount(store, ports);

    const pending = account.createPat(CREATE_INPUT);

    expect(orgsStarted).toBe(true);
    expect(executeStarted).toBe(true);
    releaseExecute();
    await expect(pending).resolves.toEqual({ outcome: 'org_denied' });
    expect(transactions).toBe(0);
  });

  it('propagates session SSO failure for allowed org admission', async () => {
    let transactions = 0;
    const fakeDb = {
      execute: async () => {
        throw new Error('sso down');
      },
    } as unknown as UtsDb;
    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        transactions++;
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
      sso: async () => ({ outcome: 'not_found' as const }),
    } as unknown as Parameters<typeof identityStoreAccount>[1];
    const account = identityStoreAccount(store, ports);

    await expect(account.createPat(CREATE_INPUT)).rejects.toThrow('sso down');
    expect(transactions).toBe(0);
  });

  it('skips org admission for personal PAT creation', async () => {
    let orgsCalled = false;
    const fakeDb = {
      execute: async () => {
        throw new Error('sso down');
      },
    } as unknown as UtsDb;
    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction() {
        throw new Error('unexpected transaction');
      },
    } as unknown as IdentityStore;
    const ports = {
      orgs: async () => {
        orgsCalled = true;
        return { outcome: 'not_found' as const };
      },
      sso: async () => ({ outcome: 'not_found' as const }),
    } as unknown as Parameters<typeof identityStoreAccount>[1];
    const account = identityStoreAccount(store, ports);

    await expect(account.createPat({ ...CREATE_INPUT, orgId: null })).rejects.toThrow('sso down');
    expect(orgsCalled).toBe(false);
  });

  it('lists a dead session with one query and no session-target or SSO read', async () => {
    const fake = listPatsHarness({
      rows: [],
      targetRows: [{ connection: 'conn_1', organization: 'org_1' }],
      ssoResponse: { outcome: 'not_found' },
    });

    const result = await fake.account.listPats(SESSION);

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(fake.calls.queries).toBe(1);
    expect(fake.calls.executes).toBe(0);
    expect(fake.calls.sso).toBe(0);
  });

  it('lists a session without a bound SSO connection without calling SSO', async () => {
    const fake = listPatsHarness({
      rows: [{ selectedSsoConnection: null, selectedSsoOrganization: null, pats: [] }],
      targetRows: [{ connection: 'conn_1', organization: 'org_1' }],
      ssoResponse: { outcome: 'not_found' },
    });

    const result = await fake.account.listPats(SESSION);

    expect(result).toEqual({ outcome: 'listed', pats: [] });
    expect(fake.calls.queries).toBe(1);
    expect(fake.calls.executes).toBe(0);
    expect(fake.calls.sso).toBe(0);
  });

  it('validates the bound connection authority for a live SSO session', async () => {
    const fake = listPatsHarness({
      rows: [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', pats: [] }],
      targetRows: [{ connection: 'conn_1', organization: 'org_1' }],
      ssoResponse: {
        outcome: 'ok',
        appOrganizationId: 'app_org',
        orgName: 'Org',
        workosOrganizationId: 'org_1',
        workosConnectionIds: ['conn_1'],
        workosConnectionId: 'conn_1',
        verifiedDomains: [],
        enforcement: 'required',
      },
    });

    const result = await fake.account.listPats(SESSION);

    expect(result).toEqual({ outcome: 'listed', pats: [] });
    expect(fake.calls.queries).toBe(1);
    expect(fake.calls.executes).toBe(0);
    expect(fake.calls.sso).toBe(1);
    expect(fake.calls.ssoInputs).toEqual([{ kind: 'connection', workosConnectionId: 'conn_1' }]);
  });

  it('refuses a live SSO session whose connection no longer matches', async () => {
    const fake = listPatsHarness({
      rows: [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', pats: [] }],
      ssoResponse: {
        outcome: 'ok',
        appOrganizationId: 'app_org',
        orgName: 'Org',
        workosOrganizationId: 'org_1',
        workosConnectionIds: ['conn_other'],
        workosConnectionId: 'conn_other',
        verifiedDomains: [],
        enforcement: 'required',
      },
    });

    await expect(fake.account.listPats(SESSION)).resolves.toEqual({ outcome: 'invalid_session' });
  });

  it('refuses a live SSO session whose connection authority is absent', async () => {
    const fake = listPatsHarness({
      rows: [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', pats: [] }],
      ssoResponse: { outcome: 'not_found' },
    });

    await expect(fake.account.listPats(SESSION)).resolves.toEqual({ outcome: 'invalid_session' });
  });

  it('throws retryable failure for a live SSO session when authority is unavailable', async () => {
    const fake = listPatsHarness({
      rows: [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', pats: [] }],
      ssoResponse: { outcome: 'retry' },
    });

    await expect(fake.account.listPats(SESSION)).rejects.toThrow();
  });
});
