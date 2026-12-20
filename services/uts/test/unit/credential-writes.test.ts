import {
  KILO_WEB_CLIENT_ID,
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_CREDENTIAL_LIVE_LIMIT,
} from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { orgBotKeys, personalAccessTokens } from '../../src/db/schema';
import type * as OidcExchangeStore from '../../src/oidc-exchange/store';
import {
  createBotKey,
  createOidcPolicy,
  createPat,
  keepBotKey,
  revokeBotKey,
  revokePat,
} from '../../src/account/credential-writes';

const sso = vi.hoisted(() => ({
  live: true,
  fences: [] as [string, number | undefined][],
}));

vi.mock('../../src/audit/write', () => ({
  auditClientId: async (clientId: string) => clientId,
  writeAuditEvent: async () => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
}));
vi.mock('../../src/signin/gates-store', () => ({
  tierBChecks: async () => ['recent_sign_in'],
}));
vi.mock('../../src/subjects/selected-sso', () => ({
  assertMembershipAuthorityFence: async (
    _tx: unknown,
    subject: string,
    authorityVersion: number | undefined
  ) => {
    sso.fences.push([subject, authorityVersion]);
  },
  originalConnectionLive: () => sso.live,
}));
vi.mock('../../src/oidc-exchange/store', async importOriginal => {
  const actual = await importOriginal<typeof OidcExchangeStore>();
  return {
    ...actual,
    createOidcTrustPolicy: vi.fn(
      async (
        _tx: unknown,
        input: {
          orgId: string;
          botUserId: string;
          name: string;
          issuer: string;
          audience?: string | null;
          subjectPattern: string;
          extraClaims: Record<string, string>;
          maxTtlSeconds: number;
          createdBy: string;
        }
      ) => ({
        id: '99999999-9999-4999-8999-999999999999',
        orgId: input.orgId,
        botUserId: input.botUserId,
        name: input.name,
        issuer: input.issuer,
        audience: input.audience ?? null,
        subjectPattern: input.subjectPattern,
        extraClaims: input.extraClaims,
        maxTtlSeconds: input.maxTtlSeconds,
        status: 'active' as const,
        createdBy: input.createdBy,
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
      })
    ),
  };
});

type Row = Record<string, unknown>;

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CREATED_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const KEY_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const dialect = new PgDialect();

function compiled(query: unknown): { sql: string; params: unknown[] } {
  const result = dialect.sqlToQuery(query as Parameters<typeof dialect.sqlToQuery>[0]);
  return { sql: result.sql.replace(/\s+/g, ' '), params: [...result.params] };
}

const state = {
  roundTrips: 0,
  sessionReads: 0,
  countQueries: 0,
  live: 0,
  recent: 0,
  holderRows: [] as Row[],
  keyRows: [] as Row[],
  revokeRows: [] as Row[],
  keepRows: [] as Row[],
  calls: [] as string[],
  quotaQueries: [] as { sql: string; params: unknown[] }[],
  subjectLocks: [] as unknown[],
};

function selectBuilder(fields: Record<string, unknown>) {
  let forMode = '';
  const mode =
    'amr' in fields
      ? 'session'
      : 'live' in fields || 'recent' in fields
        ? 'counts'
        : 'hash' in fields && 'createdBy' in fields
          ? 'key'
          : 'status' in fields && 'id' in fields
            ? 'account'
            : 'revoked_before' in fields
              ? 'feed'
              : 'other';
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
    unionAll() {
      return builder;
    },
    orderBy() {
      return builder;
    },
    for(mode: string) {
      forMode = mode;
      return builder;
    },
    limit() {
      return builder;
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      state.roundTrips++;
      if (mode === 'session') {
        state.sessionReads++;
        state.calls.push('session');
        return Promise.resolve(state.holderRows).then(onFulfilled, onRejected);
      }
      if (mode === 'counts') {
        state.countQueries++;
        state.calls.push('counts');
        const rows: Row[] = [{ live: state.live, recent: state.recent }];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      }
      if (mode === 'key') {
        state.calls.push(`lock-key:${forMode}`);
        return Promise.resolve(state.keyRows).then(onFulfilled, onRejected);
      }
      if (mode === 'account') {
        state.calls.push(`lock-account:${forMode}`);
        const rows: Row[] = [{ id: ACCOUNT, status: 'active' }];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      }
      if (mode === 'feed') {
        state.calls.push('feed');
        return Promise.resolve([]).then(onFulfilled, onRejected);
      }
      state.calls.push('select-other');
      return Promise.resolve([]).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function updateBuilder(table: unknown) {
  const builder = {
    set() {
      return builder;
    },
    where() {
      return builder;
    },
    returning(fields: Record<string, unknown>) {
      state.roundTrips++;
      if (table === orgBotKeys) {
        if ('hash' in fields) {
          state.calls.push('update-key-revoke');
          return Promise.resolve(state.revokeRows);
        }
        state.calls.push('update-key-keep');
        return Promise.resolve(state.keepRows);
      }
      if (table === personalAccessTokens) {
        state.calls.push('update-pat-revoke');
        return Promise.resolve(state.revokeRows);
      }
      state.calls.push('update-other');
      return Promise.resolve([]);
    },
  };
  return builder;
}

function createdRows() {
  const now = new Date();
  return Promise.resolve({
    rows: [
      {
        id: CREATED_ID,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
      },
    ],
  });
}

function execute(query: unknown) {
  state.roundTrips++;
  const { sql, params } = compiled(query);
  if (sql.includes('grant_lock as materialized')) {
    state.calls.push('lock-session');
    return Promise.resolve({ rows: [] });
  }
  if (sql.includes('uts.organization:')) {
    state.calls.push('lock-org');
    return Promise.resolve({ rows: [] });
  }
  if (sql.includes('uts.subject:')) {
    state.calls.push('lock-subject-shared');
    state.subjectLocks.push(...params);
    return Promise.resolve({ rows: [] });
  }
  if (sql.includes('uts.org_bot_keys:')) {
    state.calls.push('lock-org-keys');
    return Promise.resolve({ rows: [] });
  }
  if (sql.includes('count(*)::int') && sql.includes('as live')) {
    state.countQueries++;
    state.calls.push('counts');
    state.quotaQueries.push({ sql, params });
    return Promise.resolve({ rows: [{ live: state.live, recent: state.recent }] });
  }
  if (sql.includes('gate_passes')) {
    state.calls.push('insert-pass');
    return Promise.resolve({ rows: [{ id: CREATED_ID }] });
  }
  if (sql.includes('personal_access_tokens')) {
    state.calls.push('insert-pat');
    return createdRows();
  }
  if (sql.includes('org_bot_keys')) {
    state.calls.push('insert-key');
    return createdRows();
  }
  if (sql.includes('notices')) {
    state.calls.push('insert-notice');
    return Promise.resolve({ rows: [] });
  }
  if (sql.includes('revocations')) {
    state.calls.push('insert-revocation');
    const row: Row = {
      kind: params[0],
      id: params[1],
      revoked_before: null,
      revoked_at: 1_700_000_000_000,
      expires_at: 1_700_000_001_000,
    };
    return Promise.resolve({ rows: [row] });
  }
  state.calls.push('execute-other');
  return Promise.resolve({ rows: [] });
}

const db = {
  select(fields: Record<string, unknown>) {
    return selectBuilder(fields);
  },
  update(table: unknown) {
    return updateBuilder(table);
  },
  $with() {
    return {
      as() {
        return {};
      },
    };
  },
  with() {
    return {
      select(fields: Record<string, unknown>) {
        return selectBuilder(fields);
      },
    };
  },
  execute(query: unknown) {
    return execute(query);
  },
} as unknown as UtsDb;

const patInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  name: 'ci deploy',
  tokenHash: new Uint8Array(32).fill(1),
  lastFour: 'abcd',
  scope: 'uts:probe.read',
  orgId: null,
  lifetimeDays: 90,
};

const botKeyInput = {
  ...patInput,
  orgId: ORG,
  botUserId: 'bot-user-1',
};

const revokePatInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  orgId: null,
  patId: CREATED_ID,
};

const botKeyActionInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  orgId: ORG,
  keyId: KEY_ID,
};

function webHolder() {
  return {
    amr: ['passkey'],
    clientId: KILO_WEB_CLIENT_ID,
    deviceSessionId: '11111111-1111-4111-8111-111111111111',
    browserSessionId: null,
    selectedSsoConnection: null,
    selectedSsoOrganization: null,
    selectedSsoActivation: null,
  };
}

beforeEach(() => {
  sso.live = true;
  sso.fences = [];
  state.roundTrips = 0;
  state.sessionReads = 0;
  state.countQueries = 0;
  state.live = 0;
  state.recent = 0;
  state.holderRows = [webHolder()];
  state.keyRows = [{ status: 'flagged', hash: Buffer.alloc(32, 2), createdBy: ACCOUNT }];
  state.revokeRows = [{ hash: Buffer.alloc(32, 3) }];
  state.keepRows = [{ id: KEY_ID }];
  state.calls = [];
  state.quotaQueries = [];
  state.subjectLocks = [];
});

describe('createPat', () => {
  it('reads the session once and checks both limits in one query under the locks', async () => {
    const result = await createPat(db, patInput, null);

    expect(result.outcome).toBe('created');
    expect(state.sessionReads).toBe(1);
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(7);
    expect(state.calls).toEqual([
      'lock-account:no key update',
      'lock-session',
      'session',
      'counts',
      'insert-pass',
      'insert-pat',
      'insert-notice',
    ]);
  });

  it('bounds live and hourly PAT counts with index-aligned subqueries', async () => {
    await createPat(db, patInput, null);

    expect(state.quotaQueries).toHaveLength(1);
    const [{ sql: query, params }] = state.quotaQueries;
    expect(query).toContain('from ( select 1 from "uts"."personal_access_tokens"');
    expect(query.match(/limit \$/g)).toHaveLength(2);
    expect(params).toContain(UTS_CREDENTIAL_LIVE_LIMIT);
    expect(params).toContain(UTS_CREDENTIAL_CREATES_PER_HOUR);
    expect(query).toContain('"status" = \'active\'');
    expect(query).toContain('"expires_at" > now()');
    expect(query).toContain('"created_at" > now() - interval \'1 hour\'');
  });

  it('reports limit_reached before rate_limited', async () => {
    state.live = UTS_CREDENTIAL_LIVE_LIMIT;
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createPat(db, patInput, null);

    expect(result).toEqual({ outcome: 'limit_reached' });
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual([
      'lock-account:no key update',
      'lock-session',
      'session',
      'counts',
    ]);
  });

  it('reports rate_limited when only the hourly count is reached', async () => {
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createPat(db, patInput, null);

    expect(result).toEqual({ outcome: 'rate_limited' });
    expect(state.countQueries).toBe(1);
  });

  it('refuses a non-BFF organization binding before checking the original connection', async () => {
    sso.live = false;
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await createPat(db, { ...patInput, orgId: ORG }, null);

    expect(result).toEqual({ outcome: 'org_denied' });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:no key update',
      'lock-session',
      'session',
    ]);
  });
});

describe('createBotKey', () => {
  it('reads the session once and checks both limits in one query under the locks', async () => {
    const result = await createBotKey(db, botKeyInput, null, undefined, 7, true, 9);

    expect(result.outcome).toBe('created');
    expect(state.sessionReads).toBe(1);
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(10);
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:key share',
      'lock-session',
      'session',
      'lock-subject-shared',
      'lock-org-keys',
      'counts',
      'insert-pass',
      'insert-key',
      'insert-notice',
    ]);
    expect(state.subjectLocks).toContain(botKeyInput.botUserId);
    expect(sso.fences).toEqual([
      [ACCOUNT, 7],
      [botKeyInput.botUserId, 9],
    ]);
  });

  it('bounds live and hourly bot key counts with index-aligned subqueries', async () => {
    await createBotKey(db, botKeyInput, null);

    expect(state.quotaQueries).toHaveLength(1);
    const [{ sql: query, params }] = state.quotaQueries;
    expect(query).toContain('from ( select 1 from "uts"."org_bot_keys"');
    expect(query.match(/limit \$/g)).toHaveLength(2);
    expect(params).toContain(UTS_CREDENTIAL_LIVE_LIMIT);
    expect(params).toContain(UTS_CREDENTIAL_CREATES_PER_HOUR);
    expect(query).toContain('"status" <> \'revoked\'');
    expect(query).toContain('"expires_at" > now()');
    expect(query).toContain("\"status\" in ('active', 'kept')");
    expect(query).toContain('"created_at" > now() - interval \'1 hour\'');
  });

  it('reports limit_reached before rate_limited', async () => {
    state.live = UTS_CREDENTIAL_LIVE_LIMIT;
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createBotKey(db, botKeyInput, null);

    expect(result.outcome).toBe('limit_reached');
    expect(state.countQueries).toBe(1);
  });

  it('refuses a non-BFF caller before checking the original connection', async () => {
    sso.live = false;
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await createBotKey(db, botKeyInput, null);

    expect(result.outcome).toBe('not_org_admin');
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
  });
});

describe('createOidcPolicy', () => {
  const OIDC_INPUT = {
    environment: 'development' as const,
    accountId: ACCOUNT,
    grantId: GRANT,
    kid: 'kid_1',
    orgId: ORG,
    botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
    name: 'ci',
    issuer: 'https://idp.example.com',
    subjectPattern: 'repo:acme/app',
  };

  it('locks and fences the bound service account before inserting the policy', async () => {
    const result = await createOidcPolicy(db, OIDC_INPUT, null, undefined, 11, true, 13);

    expect(result.outcome).toBe('created');
    expect(state.subjectLocks).toContain(OIDC_INPUT.botUserId);
    expect(sso.fences).toEqual([
      [ACCOUNT, 11],
      [OIDC_INPUT.botUserId, 13],
    ]);
    const subjectLock = state.calls.indexOf('lock-subject-shared');
    expect(subjectLock).toBeGreaterThan(-1);
    expect(state.calls.indexOf('insert-pass')).toBeGreaterThan(subjectLock);
  });
});

describe('revokePat', () => {
  it('locks the account and session before updating the PAT and its feed entry', async () => {
    const result = await revokePat(db, revokePatInput);

    expect(result.outcome).toBe('revoked');
    expect(result.feedEntries).toHaveLength(1);
    expect(state.sessionReads).toBe(1);
    expect(state.roundTrips).toBe(5);
    expect(state.calls).toEqual([
      'lock-account:key share',
      'lock-session',
      'session',
      'update-pat-revoke',
      'insert-revocation',
    ]);
  });

  it('refuses a session with a dead original connection without updating the PAT', async () => {
    sso.live = false;

    const result = await revokePat(db, revokePatInput);

    expect(result).toEqual({ outcome: 'invalid_session', feedEntries: [] });
    expect(state.roundTrips).toBe(3);
    expect(state.calls).toEqual(['lock-account:key share', 'lock-session', 'session']);
  });
});

describe('revokeBotKey', () => {
  it('locks the organization, account, and session before updating the key', async () => {
    const result = await revokeBotKey(db, botKeyActionInput, null);

    expect(result.outcome).toBe('revoked');
    expect(result.feedEntries).toHaveLength(1);
    expect(state.sessionReads).toBe(1);
    expect(state.roundTrips).toBe(6);
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:key share',
      'lock-session',
      'session',
      'update-key-revoke',
      'insert-revocation',
    ]);
  });

  it('refuses a non-BFF caller before checking the original connection', async () => {
    sso.live = false;
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await revokeBotKey(db, botKeyActionInput, null);

    expect(result).toEqual({ outcome: 'not_org_admin', feedEntries: [] });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
  });
});

describe('keepBotKey', () => {
  it('locks the key before the session and re-reads the session under the lock', async () => {
    const result = await keepBotKey(db, botKeyActionInput, null);

    expect(result).toBe('kept');
    expect(state.sessionReads).toBe(2);
    expect(state.roundTrips).toBe(7);
    expect(state.calls).toEqual([
      'session',
      'lock-org',
      'lock-account:key share',
      'lock-key:update',
      'lock-session',
      'session',
      'update-key-keep',
    ]);
  });

  it('refuses a non-BFF caller before checking the original connection', async () => {
    sso.live = false;
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await keepBotKey(db, botKeyActionInput, null);

    expect(result).toBe('not_org_admin');
    expect(state.roundTrips).toBe(1);
    expect(state.calls).toEqual(['session']);
  });
});
