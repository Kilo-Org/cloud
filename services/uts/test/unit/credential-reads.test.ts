import { KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it } from 'vitest';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';
import {
  accountSession,
  lockAccountSession,
  readBotKeys,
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
  const selectable = query as { getSQL?: () => unknown } | null | undefined;
  const target = typeof selectable?.getSQL === 'function' ? selectable.getSQL() : query;
  const result = dialect.sqlToQuery(target as Parameters<typeof dialect.sqlToQuery>[0]);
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
  primaryFields: undefined as Record<string, unknown> | undefined,
  unions: [] as Record<string, unknown>[],
  orderBy: [] as unknown[],
};

function selectBuilder(fields: Record<string, unknown> | undefined) {
  state.primaryFields ??= fields;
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
    orderBy(...args: unknown[]) {
      state.orderBy.push(...args);
      return builder;
    },
    unionAll(other?: { _fields?: Record<string, unknown> }) {
      if (other?._fields) state.unions.push(other._fields);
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
    return Promise.resolve({ rows: [{ keys: [], locked: true, fenced: false }] });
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
  state.primaryFields = undefined;
  state.unions = [];
  state.orderBy = [];
});

describe('accountSession', () => {
  it('prefers browser_sessions as the first branch and orders by priority ascending', () => {
    accountSession(db, INPUT);

    const browserFields = state.primaryFields;
    const refreshFields = state.unions[0];
    expect(browserFields).toBeDefined();
    expect(refreshFields).toBeDefined();
    const clientId = browserFields?.clientId as { fieldAlias?: string };
    expect(clientId.fieldAlias).toBe('client_id');
    expect(compiled(clientId).params).toEqual([KILO_WEB_CLIENT_ID]);
    expect(compiled(browserFields?.priority).sql).toBe('0');
    expect(compiled(refreshFields?.priority).sql).toBe('1');
    expect(state.orderBy).toHaveLength(1);
    expect(compiled(state.orderBy[0]).sql).toMatch(/priority asc/i);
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
    // The session row lock, the shared subject lock and the authority fence.
    expect(state.executes).toBe(3);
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

    const { sql } = compiled(state.selected[0]?.keys);
    expect(sql).toContain('"uts"."org_bot_keys"."status" <> \'revoked\'');
    expect(sql).toContain('"uts"."org_bot_keys"."expires_at" > now()');
    expect(sql).toContain('"uts"."org_bot_keys"."status" in (\'active\', \'kept\')');
  });

  it('filters bot keys by bot_user_id when supplied and stays unfiltered otherwise', async () => {
    const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const botUserId = 'bot-sa-11111111-1111-4111-8111-111111111111';

    state.rows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', keys: [] }];
    await readBotKeys(db, { ...INPUT, orgId: ORG }, null, LIVE_AUTHORITY, undefined, botUserId);
    const filtered = compiled(state.selected[state.selected.length - 1]?.keys);
    expect(filtered.sql).toContain('"uts"."org_bot_keys"."bot_user_id" = $');
    expect(filtered.params).toContain(botUserId);

    state.rows = [{ selectedSsoConnection: 'conn_1', selectedSsoOrganization: 'org_1', keys: [] }];
    await readBotKeys(db, { ...INPUT, orgId: ORG }, null, LIVE_AUTHORITY);
    const unfiltered = compiled(state.selected[state.selected.length - 1]?.keys);
    expect(unfiltered.sql).not.toContain('"uts"."org_bot_keys"."bot_user_id" = $');
    expect(unfiltered.params).not.toContain(botUserId);
  });

  it('refuses a missing holder session without reading keys', async () => {
    const result = await readBotKeys(
      db,
      { ...INPUT, orgId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      null,
      LIVE_AUTHORITY
    );

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(state.executes).toBe(3);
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
    expect(state.executes).toBe(3);
    expect(state.queries).toBe(1);
  });
});

describe('OIDC policy session validation', () => {
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const BOT = 'bot-sa-22222222-2222-4222-8222-222222222222';
  const SESSION = { accountId: ACCOUNT, grantId: GRANT, kid: 'kid_1', orgId: ORG };
  const HOLDER = {
    amr: null,
    clientId: 'kilo-web',
    deviceSessionId: null,
    browserSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
  };

  function recordingStore() {
    const calls = { transactions: 0, shareLocks: 0, executes: 0 };
    let holderRows: Row[] = [];
    let policyRows: Row[] = [];
    let updateRows: Row[] = [];
    let feedRows: Row[] = [];

    function queryBuilder(kind: 'holder' | 'policy' | 'update' | 'feed') {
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
            kind === 'holder'
              ? holderRows
              : kind === 'policy'
                ? policyRows
                : kind === 'feed'
                  ? feedRows
                  : updateRows;
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        if (fields !== undefined && 'revoked_at' in fields) {
          return queryBuilder('feed');
        }
        return queryBuilder(fields === undefined ? 'policy' : 'holder');
      },
      update() {
        return queryBuilder('update');
      },
      execute(query: unknown) {
        calls.executes++;
        if (/insert into "uts"\."revocations"/i.test(compiled(query).sql.replace(/\s+/g, ' '))) {
          return Promise.resolve({ rows: feedRows });
        }
        return Promise.resolve({
          rows: [{ connection: null, organization: null, keys: [], locked: true, fenced: false }],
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
      setFeedRows(rows: Row[]) {
        feedRows = rows;
      },
    };
  }

  it('listOidcPolicies validates, fences and lists in one transaction', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ selectedSsoConnection: null, selectedSsoOrganization: null }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.listOidcPolicies(SESSION);

    expect(result).toEqual({ outcome: 'listed', policies: [] });
    expect(fake.calls.transactions).toBe(1);
    expect(fake.calls.shareLocks).toBe(0);
    // The session's SSO target, its row lock, the shared subject lock and the authority fence.
    expect(fake.calls.executes).toBe(4);
  });

  it('createOidcPolicy checks the session before validating its policy input', async () => {
    const fake = recordingStore();
    fake.setHolderRows([]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.createOidcPolicy({
      ...SESSION,
      environment: 'development',
      botUserId: BOT,
      name: 'ci',
      issuer: 'http://not-https.example',
      subjectPattern: 'repo:acme/app',
    });

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(fake.calls.transactions).toBe(1);
  });

  it('createOidcPolicy maps validation failures to invalid_request after the session checks', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ ...HOLDER, recent: true, step: false }]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.createOidcPolicy({
      ...SESSION,
      environment: 'development',
      botUserId: BOT,
      name: 'ci',
      issuer: 'http://not-https.example',
      subjectPattern: 'repo:acme/app',
    });

    expect(result).toEqual({
      outcome: 'invalid_request',
      message: 'OIDC issuer must be a public HTTPS URL',
    });
    expect(fake.calls.transactions).toBe(1);
  });

  it('createOidcPolicy maps the active-policy quota refusal to invalid_request and rolls back the consumed gate pass', async () => {
    const gatePassId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const calls = {
      transactions: 0,
      commits: 0,
      rollbacks: 0,
      gatePassInserts: 0,
      policyInserts: 0,
    };
    const HOLDER_ROWS = [{ ...HOLDER, recent: true, step: false }];

    function queryBuilder(rows: () => Row[]) {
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
        unionAll() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(rows()).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        const keys = Object.keys(fields ?? {});
        if (keys.includes('clientId')) return queryBuilder(() => HOLDER_ROWS);
        if (keys.includes('recent')) return queryBuilder(() => [{ recent: true, step: false }]);
        if (keys.length === 1 && keys[0] === 'id') {
          return queryBuilder(() =>
            Array.from({ length: 10 }, (_, index) => ({ id: `policy_${index}` }))
          );
        }
        return queryBuilder(() => []);
      },
      execute(query: unknown) {
        const { sql: text } = compiled(query);
        if (text.includes('gate_passes')) {
          calls.gatePassInserts++;
          return Promise.resolve({ rows: [{ id: gatePassId }] });
        }
        if (text.includes('oidc_trust_policies')) {
          calls.policyInserts++;
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({
          rows: [{ connection: null, organization: null, keys: [], locked: true, fenced: false }],
        });
      },
    } as unknown as UtsDb;

    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        calls.transactions++;
        return Promise.resolve()
          .then(() => work(fakeDb))
          .then(
            result => {
              calls.commits++;
              return result;
            },
            error => {
              calls.rollbacks++;
              throw error;
            }
          );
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
    const account = identityStoreAccount(store, ports);

    const result = await account.createOidcPolicy({
      ...SESSION,
      environment: 'development',
      botUserId: BOT,
      name: 'ci',
      issuer: 'https://idp.example.com',
      subjectPattern: 'repo:acme/app',
    });

    expect(result).toEqual({
      outcome: 'invalid_request',
      message: 'Maximum of 10 active OIDC trust policies per service account reached',
    });
    expect(calls).toEqual({
      transactions: 1,
      commits: 0,
      rollbacks: 1,
      gatePassInserts: 1,
      policyInserts: 0,
    });
  });

  it('createOidcPolicy rethrows unexpected transaction failures instead of reporting invalid_request', async () => {
    const fake = recordingStore();
    fake.setHolderRows([{ ...HOLDER, recent: true, step: false }]);
    const boom = new Error('identity store exploded');
    const store = {
      drizzle: fake.store.drizzle.bind(fake.store),
      transaction: () => Promise.reject(boom),
    } as unknown as IdentityStore;
    const account = identityStoreAccount(store, fake.ports);

    await expect(
      account.createOidcPolicy({
        ...SESSION,
        environment: 'development',
        botUserId: BOT,
        name: 'ci',
        issuer: 'https://idp.example.com',
        subjectPattern: 'repo:acme/app',
      })
    ).rejects.toBe(boom);
  });

  it('revokeOidcPolicy runs in one locked transaction and records its revocation feed entry', async () => {
    const policyId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const now = Date.now();
    const fake = recordingStore();
    fake.setHolderRows([HOLDER]);
    fake.setUpdateRows([{ id: policyId }]);
    fake.setFeedRows([
      {
        kind: 'grant',
        id: policyId,
        revoked_before: null,
        revoked_at: now,
        expires_at: now + 900_000,
      },
    ]);
    const account = identityStoreAccount(fake.store, fake.ports);

    const result = await account.revokeOidcPolicy({
      ...SESSION,
      environment: 'development',
      policyId,
    });

    expect(result).toEqual({
      outcome: 'revoked',
      feedEntries: [
        {
          kind: 'grant',
          id: policyId,
          revokedBefore: null,
          revokedAt: now,
          expiresAt: now + 900_000,
        },
      ],
    });
    expect(fake.calls.transactions).toBe(1);
    expect(fake.calls.shareLocks).toBe(0);
    expect(fake.calls.executes).toBe(7);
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
        environment: 'development',
        policyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      })
    ).toEqual({ outcome: 'invalid_session', feedEntries: [] });
    expect(
      (
        await account.createOidcPolicy({
          ...SESSION,
          environment: 'development',
          botUserId: BOT,
          name: 'ci',
          issuer: 'https://idp.example.com',
          subjectPattern: 'repo:acme/app',
        })
      ).outcome
    ).toBe('invalid_session');
  });
});

describe('OIDC policy membership authority fencing', () => {
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const BOT = 'bot-sa-22222222-2222-4222-8222-222222222222';
  const POLICY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const GATE_PASS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const SESSION = { accountId: ACCOUNT, grantId: GRANT, kid: 'kid_1', orgId: ORG };
  const HOLDER = {
    amr: null,
    clientId: KILO_WEB_CLIENT_ID,
    deviceSessionId: null,
    browserSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
  };
  const CREATE_INPUT = {
    ...SESSION,
    environment: 'development' as const,
    botUserId: BOT,
    name: 'ci',
    issuer: 'https://idp.example.com',
    subjectPattern: 'repo:acme/app',
  };
  const REVOKE_INPUT = {
    ...SESSION,
    environment: 'development' as const,
    policyId: POLICY_ID,
  };

  async function expectRetryableFence(promise: Promise<unknown>) {
    const error = await promise.then(
      () => {
        throw new Error('expected the membership authority fence to reject');
      },
      reason => reason
    );
    expect(error).toBeInstanceOf(IdentityStoreError);
    expect(error).toMatchObject({ failure: 'retryable', sqlState: '40001' });
  }

  function fenceHarness(options: {
    authorityVersion: number;
    mode: 'current' | 'newer_operation' | 'prepared_hold';
    /** The rows of each successive select of policy ids: the active cap, then the hourly cap. */
    policyIdRows?: Row[][];
  }) {
    const calls = { transactions: 0, commits: 0, rollbacks: 0, updates: 0 };
    const executed: { sql: string; params: unknown[] }[] = [];
    const writes: string[] = [];

    function selectBuilder(fields: Record<string, unknown> | undefined) {
      const keys = Object.keys(fields ?? {});
      const rows = (): Row[] => {
        if (keys.includes('amr')) return [HOLDER];
        if (keys.includes('recent')) return [{ recent: true, step: false }];
        if (keys.length === 1 && keys[0] === 'id') return options.policyIdRows?.shift() ?? [];
        return [];
      };
      const builder = {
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
        orderBy() {
          return builder;
        },
        limit() {
          return builder;
        },
        unionAll() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve(rows()).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    const fakeDb = {
      select(fields?: Record<string, unknown>) {
        return selectBuilder(fields);
      },
      execute(query: unknown) {
        const statement = compiled(query);
        executed.push(statement);
        const { sql: text } = statement;
        if (text.includes('AS fenced')) {
          const fenced =
            options.mode === 'prepared_hold'
              ? text.includes('uts.authority_holds')
              : options.mode === 'newer_operation'
                ? text.includes('uts.subject_operations')
                : false;
          return Promise.resolve({ rows: [{ fenced }] });
        }
        if (text.includes('gate_passes')) {
          writes.push('gate_pass');
          return Promise.resolve({ rows: [{ id: GATE_PASS_ID }] });
        }
        if (text.includes('oidc_trust_policies') && text.toLowerCase().includes('insert')) {
          writes.push('policy_insert');
          return Promise.resolve({
            rows: [
              {
                id: POLICY_ID,
                orgId: ORG,
                botUserId: BOT,
                name: 'ci',
                issuer: 'https://idp.example.com',
                audience: null,
                subjectPattern: 'repo:acme/app',
                extraClaims: {},
                maxTtlSeconds: 3600,
                status: 'active',
                createdBy: ACCOUNT,
                createdAt: '2026-01-01T00:00:00Z',
                lastUsedAt: null,
                revokedAt: null,
              },
            ],
          });
        }
        if (text.includes('revocations')) {
          writes.push('revocation_feed');
          return Promise.resolve({ rows: [] });
        }
        if (text.includes('audit_events')) {
          writes.push('audit');
          return Promise.resolve({ rows: [] });
        }
        if (text.includes('notices')) {
          writes.push('notice');
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({
          rows: [{ connection: null, organization: null, locked: true, fenced: false }],
        });
      },
      update() {
        calls.updates++;
        writes.push('policy_update');
        const builder = {
          set() {
            return builder;
          },
          where() {
            return builder;
          },
          returning() {
            return Promise.resolve([{ id: POLICY_ID }]);
          },
        };
        return builder;
      },
    } as unknown as UtsDb;

    const store = {
      drizzle<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        return Promise.resolve(work(fakeDb));
      },
      transaction<Result>(work: (db: UtsDb) => PromiseLike<Result>) {
        calls.transactions++;
        return Promise.resolve()
          .then(() => work(fakeDb))
          .then(
            result => {
              calls.commits++;
              return result;
            },
            error => {
              calls.rollbacks++;
              throw error;
            }
          );
      },
    } as unknown as IdentityStore;

    const ports = {
      orgs: async () => ({
        outcome: 'ok' as const,
        authority_version: options.authorityVersion,
        organizations: [
          { id: ORG, name: 'Org', role: 'owner' as const, ssoEnforcement: 'off' as const },
        ],
      }),
      sso: async () => ({ outcome: 'retry' as const }),
    };

    return {
      account: identityStoreAccount(store, ports),
      calls,
      executed,
      writes,
    };
  }

  function expectForwardedAuthorityFence(
    fake: ReturnType<typeof fenceHarness>,
    authorityVersion: number,
    expectedCount = 1
  ) {
    const fences = fake.executed.filter(query => query.sql.includes('AS fenced'));
    expect(fences).toHaveLength(expectedCount);
    expect(fences[0]?.sql).toContain('uts.authority_holds');
    expect(fences[0]?.sql).toContain('uts.subject_operations');
    expect(fences[0]?.params).toContain(ACCOUNT);
    expect(fences[0]?.params).toContain(String(authorityVersion));
  }

  it.each(['newer_operation', 'prepared_hold'] as const)(
    'refuses the bot-key and policy lists retryably on a %s',
    async mode => {
      for (const list of ['listBotKeys', 'listOidcPolicies'] as const) {
        const fake = fenceHarness({ authorityVersion: 7, mode });
        await expectRetryableFence(fake.account[list](SESSION));
        expectForwardedAuthorityFence(fake, 7);
        expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1 });
      }
    }
  );

  it('createOidcPolicy rejects a newer subject operation with a retryable rollback and no writes', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'newer_operation' });

    await expectRetryableFence(fake.account.createOidcPolicy(CREATE_INPUT));

    expectForwardedAuthorityFence(fake, 7);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1 });
    expect(fake.writes).toEqual([]);
  });

  it('createOidcPolicy rejects a prepared authority hold with a retryable rollback and no writes', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'prepared_hold' });

    await expectRetryableFence(fake.account.createOidcPolicy(CREATE_INPUT));

    expectForwardedAuthorityFence(fake, 7);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1 });
    expect(fake.writes).toEqual([]);
  });

  it('revokeOidcPolicy rejects a newer subject operation with a retryable rollback and no writes', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'newer_operation' });

    await expectRetryableFence(fake.account.revokeOidcPolicy(REVOKE_INPUT));

    expectForwardedAuthorityFence(fake, 7);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1, updates: 0 });
    expect(fake.writes).toEqual([]);
  });

  it('revokeOidcPolicy rejects a prepared authority hold with a retryable rollback and no writes', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'prepared_hold' });

    await expectRetryableFence(fake.account.revokeOidcPolicy(REVOKE_INPUT));

    expectForwardedAuthorityFence(fake, 7);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1, updates: 0 });
    expect(fake.writes).toEqual([]);
  });

  it('createOidcPolicy proceeds when the forwarded authority version is current and unheld', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'current' });

    await expect(fake.account.createOidcPolicy(CREATE_INPUT)).resolves.toMatchObject({
      outcome: 'created',
      policy: { id: POLICY_ID },
    });

    expectForwardedAuthorityFence(fake, 7, 2);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 1, rollbacks: 0 });
    expect(fake.writes).toEqual(
      expect.arrayContaining(['gate_pass', 'policy_insert', 'audit', 'notice'])
    );
  });

  it('createOidcPolicy rolls back and answers rate_limited past the hourly organization cap', async () => {
    const fake = fenceHarness({
      authorityVersion: 7,
      mode: 'current',
      policyIdRows: [[], Array.from({ length: 20 }, (_, index) => ({ id: `policy_${index}` }))],
    });

    expect(await fake.account.createOidcPolicy(CREATE_INPUT)).toEqual({ outcome: 'rate_limited' });

    expect(fake.calls).toMatchObject({ transactions: 1, commits: 0, rollbacks: 1 });
    expect(fake.writes).not.toContain('policy_insert');
  });

  it('revokeOidcPolicy proceeds when the forwarded authority version is current and unheld', async () => {
    const fake = fenceHarness({ authorityVersion: 7, mode: 'current' });

    await expect(fake.account.revokeOidcPolicy(REVOKE_INPUT)).resolves.toEqual({
      outcome: 'revoked',
      feedEntries: [],
    });

    expectForwardedAuthorityFence(fake, 7);
    expect(fake.calls).toMatchObject({ transactions: 1, commits: 1, rollbacks: 0, updates: 1 });
    expect(fake.writes).toEqual(
      expect.arrayContaining(['policy_update', 'revocation_feed', 'audit'])
    );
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
      orderBy() {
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
