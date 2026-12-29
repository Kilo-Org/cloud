import {
  KILO_WEB_CLIENT_ID,
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_CREDENTIAL_LIVE_LIMIT,
  requestedPatScopes,
} from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { oidcTrustPolicies, orgBotKeys, personalAccessTokens } from '../../src/db/schema';
import type * as SelectedSsoModule from '../../src/subjects/selected-sso';
import {
  createBotKey,
  createOidcPolicy,
  createPat,
  keepBotKey,
  revokeBotKey,
  revokeOidcPolicy,
  revokePat,
} from '../../src/account/credential-writes';

const sso = vi.hoisted(() => ({ live: true }));
const gates = vi.hoisted(() => ({
  checks: ['recent_sign_in'] as ('recent_sign_in' | 'passkey')[],
}));
const audit = vi.hoisted(() => ({
  events: [] as { type: string; attributes: Record<string, unknown> }[],
}));

vi.mock('../../src/audit/write', () => ({
  auditClientId: async (clientId: string) => clientId,
  writeAuditEvent: async (
    _tx: unknown,
    input: { type: string; attributes: Record<string, unknown> }
  ) => {
    audit.events.push(input);
    return 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  },
}));
vi.mock('../../src/signin/gates-store', () => ({
  tierBChecks: async () => gates.checks,
}));
vi.mock('../../src/subjects/selected-sso', async importOriginal => {
  const actual = await importOriginal<typeof SelectedSsoModule>();
  return {
    ...actual,
    assertMembershipAuthorityFence: async () => {},
    originalConnectionLive: (
      sessionSso: Parameters<typeof actual.originalConnectionLive>[0],
      proof: Parameters<typeof actual.originalConnectionLive>[1]
    ) => sso.live && actual.originalConnectionLive(sessionSso, proof),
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
  existingPolicyRows: [] as Row[],
  feedRows: [] as Row[],
  calls: [] as string[],
  quotaQueries: [] as { sql: string; params: unknown[] }[],
  patInserts: [] as { sql: string; params: unknown[] }[],
  keepQueries: [] as { sql: string; params: unknown[] }[],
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
        return Promise.resolve(state.feedRows).then(onFulfilled, onRejected);
      }
      state.calls.push('select-other');
      return Promise.resolve(state.existingPolicyRows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function updateBuilder(table: unknown) {
  let whereClause: unknown;
  const builder = {
    set() {
      return builder;
    },
    where(clause: unknown) {
      whereClause = clause;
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
        state.keepQueries.push(compiled(whereClause));
        return Promise.resolve(state.keepRows);
      }
      if (table === personalAccessTokens) {
        state.calls.push('update-pat-revoke');
        return Promise.resolve(state.revokeRows);
      }
      if (table === oidcTrustPolicies) {
        state.calls.push('update-oidc-policy-revoke');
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
    state.patInserts.push({ sql, params });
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
      // The OIDC policy revoke spells its `grant` kind in the statement.
      kind: params.length === 1 ? 'grant' : params[0],
      id: params.at(-1),
      revoked_before: null,
      revoked_at: 1_700_000_000_000,
      expires_at: 1_700_000_001_000,
    };
    return Promise.resolve({ rows: [row] });
  }
  if (sql.includes('oidc_trust_policies')) {
    state.calls.push('insert-oidc-policy');
    const now = new Date();
    return Promise.resolve({
      rows: [
        {
          id: CREATED_ID,
          orgId: params[0],
          botUserId: params[1],
          name: params[2],
          issuer: params[3],
          audience: params[4] ?? null,
          subjectPattern: params[5],
          extraClaims: params[6],
          maxTtlSeconds: params[7],
          createdBy: params[8],
          createdAt: now.toISOString(),
          lastUsedAt: null,
          revokedAt: null,
          status: 'active',
        },
      ],
    });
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

const BOT_USER_ID = 'bot-sa-11111111-1111-4111-8111-111111111111';
const SSO_ORG = '22222222-2222-4222-8222-222222222222';
const SSO_CONNECTION = '33333333-3333-4333-8333-333333333333';

const oidcPolicyInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  orgId: ORG,
  botUserId: BOT_USER_ID,
  name: 'ci deploy',
  issuer: 'https://oidc.example.com',
  subjectPattern: 'repo:acme/deploy:*',
};

const revokeOidcPolicyInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  orgId: ORG,
  policyId: CREATED_ID,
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

function ssoHolder() {
  return {
    ...webHolder(),
    selectedSsoConnection: SSO_CONNECTION,
    selectedSsoOrganization: SSO_ORG,
  };
}

function orgAuthority() {
  return {
    kind: 'ok' as const,
    appOrganizationId: ORG,
    orgName: 'Acme',
    workosOrganizationId: SSO_ORG,
    workosConnectionIds: [SSO_CONNECTION],
    workosConnectionId: SSO_CONNECTION,
    verifiedDomains: ['example.com'],
    enforcement: 'required' as const,
  };
}

beforeEach(() => {
  sso.live = true;
  gates.checks = ['recent_sign_in'];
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
  state.patInserts = [];
  state.keepQueries = [];
  audit.events = [];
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

  it('stores canonical scopes and derives audience from the canonical primary scope', async () => {
    const result = await createPat(
      db,
      {
        ...patInput,
        scope: 'uts:probe.read',
        scopes: ['uts:probe.read', 'gateway:routes.read', 'gateway:routes.read'],
      },
      null
    );

    expect(result.outcome).toBe('created');
    expect(state.patInserts).toHaveLength(1);
    const { params } = state.patInserts[0];
    expect(params).toContain('gateway:routes.read');
    expect(params).toContain('{gateway:routes.read,uts:probe.read}');
    expect(params).toContain('gateway');
    expect(params).not.toContain('uts');
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      type: 'ai.kilo.uts.pat.created',
      attributes: {
        audience: 'gateway',
        scope: 'gateway:routes.read',
        scopes: ['gateway:routes.read', 'uts:probe.read'],
      },
    });
  });

  it('rejects an empty multi-scope list instead of falling back to the legacy scope', async () => {
    await expect(
      createPat(
        db,
        {
          ...patInput,
          scopes: [] as unknown as readonly [string, ...string[]],
        },
        null
      )
    ).rejects.toThrow('CreatePatRequest requires at least one scope');
    expect(state.patInserts).toHaveLength(0);
  });

  it('accepts readonly scope lists from the shared contract', () => {
    const scopes = ['gateway:routes.read', 'uts:probe.read'] as const;
    expect(requestedPatScopes({ scope: 'uts:probe.read', scopes })).toEqual([
      'gateway:routes.read',
      'uts:probe.read',
    ]);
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

  it('honors personal-domain SSO mode on personal PAT creation (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const domainSso = orgAuthority();

      const observed = await createPat(db, patInput, null, null, undefined, {
        mode: 'observe',
        sessionSso: null,
        domainSso,
      });
      expect(observed.outcome).toBe('created');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_create',
        mode: 'observe',
        hasProof: false,
        orgId: ORG,
      });

      warn.mockClear();
      state.patInserts = [];
      audit.events = [];
      const enforced = await createPat(db, patInput, null, null, undefined, {
        mode: 'enforce',
        sessionSso: null,
        domainSso,
      });
      expect(enforced).toEqual({ outcome: 'org_sso_required' });
      expect(state.patInserts).toHaveLength(0);
      expect(audit.events).toHaveLength(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_create',
        mode: 'enforce',
        hasProof: false,
        orgId: ORG,
      });

      warn.mockClear();
      state.holderRows = [ssoHolder()];
      const allowedWithProof = await createPat(db, patInput, null, domainSso, undefined, {
        mode: 'enforce',
        sessionSso: domainSso,
        domainSso,
      });
      expect(allowedWithProof.outcome).toBe('created');
      if (allowedWithProof.outcome === 'created') {
        expect(allowedWithProof.ssoOrg).toBe(SSO_ORG);
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('stamps held SSO provenance on a default observe-mode personal PAT and audits it', async () => {
    state.holderRows = [ssoHolder()];

    const result = await createPat(db, patInput, null, orgAuthority(), undefined);

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    expect(result.ssoOrg).toBe(SSO_ORG);
    expect(state.patInserts).toHaveLength(1);
    expect(state.patInserts[0].params.slice(1, 4)).toEqual([null, SSO_ORG, SSO_CONNECTION]);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      type: 'ai.kilo.uts.pat.created',
      attributes: { ssoOrg: SSO_ORG },
    });
  });

  it('stamps the held session SSO provenance on an observe-mode mismatch with a domain policy', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const domainOrganization = '44444444-4444-4444-8444-444444444444';
      const domainConnection = '55555555-5555-4555-8555-555555555555';
      const domainSso = {
        ...orgAuthority(),
        workosOrganizationId: domainOrganization,
        workosConnectionId: domainConnection,
        workosConnectionIds: [domainConnection],
      };
      state.holderRows = [ssoHolder()];

      const result = await createPat(db, patInput, null, undefined, undefined, {
        mode: 'observe',
        sessionSso: orgAuthority(),
        domainSso,
      });

      expect(result.outcome).toBe('created');
      if (result.outcome !== 'created') return;
      expect(result.ssoOrg).toBe(SSO_ORG);
      expect(state.patInserts).toHaveLength(1);
      expect(state.patInserts[0].params.slice(1, 4)).toEqual([null, SSO_ORG, SSO_CONNECTION]);
      expect(audit.events).toHaveLength(1);
      expect(audit.events[0]).toMatchObject({
        type: 'ai.kilo.uts.pat.created',
        attributes: { ssoOrg: SSO_ORG },
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'pat_create',
        mode: 'observe',
        hasProof: true,
        orgId: ORG,
      });
      expect(state.patInserts[0].params).not.toContain(domainOrganization);
      expect(state.patInserts[0].params).not.toContain(domainConnection);
      expect(audit.events[0].attributes.ssoOrg).not.toBe(domainOrganization);
    } finally {
      warn.mockRestore();
    }
  });

  it('omits SSO provenance for an organization-only held SSO proof in default observe mode', async () => {
    state.holderRows = [
      { ...webHolder(), selectedSsoOrganization: SSO_ORG, selectedSsoConnection: null },
    ];

    const result = await createPat(db, patInput, null, orgAuthority(), undefined);

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    expect(result.ssoOrg).toBeNull();
    expect(state.patInserts).toHaveLength(1);
    expect(state.patInserts[0].params.slice(1, 4)).toEqual([null, null, null]);
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0].attributes).not.toHaveProperty('ssoOrg');
  });

  it('refuses a connection-only held SSO proof in default observe mode', async () => {
    state.holderRows = [
      { ...webHolder(), selectedSsoOrganization: null, selectedSsoConnection: SSO_CONNECTION },
    ];

    const result = await createPat(db, patInput, null, orgAuthority(), undefined);

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(state.patInserts).toHaveLength(0);
    expect(audit.events).toHaveLength(0);
  });
});

describe('createBotKey', () => {
  it('reads the session once and checks both limits in one query under the locks', async () => {
    const result = await createBotKey(db, botKeyInput, null);

    expect(result.outcome).toBe('created');
    expect(state.sessionReads).toBe(1);
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(10);
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:key share',
      'lock-session',
      'session',
      'execute-other',
      'lock-org-keys',
      'counts',
      'insert-pass',
      'insert-key',
      'insert-notice',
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

  it('re-checks liveness with the post-lock wall clock so a key that lapsed while waiting is not kept', async () => {
    await keepBotKey(db, botKeyActionInput, null);

    expect(state.keepQueries).toHaveLength(1);
    const [{ sql: query }] = state.keepQueries;
    expect(query).toContain('"uts"."org_bot_keys"."status" <> \'revoked\'');
    expect(query).toContain('"uts"."org_bot_keys"."expires_at" > clock_timestamp()');
    expect(query).toContain(
      '"uts"."org_bot_keys"."flagged_at" > clock_timestamp() - make_interval'
    );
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

describe('createOidcPolicy', () => {
  it('creates a policy for a web session with a live matching SSO proof', async () => {
    state.holderRows = [ssoHolder()];

    const result = await createOidcPolicy(db, oidcPolicyInput, orgAuthority(), orgAuthority());

    expect(result.outcome).toBe('created');
    expect(result.outcome === 'created' && result.policy.id).toBe(CREATED_ID);
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:key share',
      'lock-session',
      'session',
      'execute-other',
      'insert-pass',
      'execute-other',
      'execute-other',
      'select-other',
      'select-other',
      'insert-oidc-policy',
      'insert-notice',
    ]);
    expect(audit.events.map(event => event.type)).toEqual(['ai.kilo.uts.oidc_policy.created']);
  });

  it('refuses a non-BFF caller before the original connection, SSO, gate, and bot checks', async () => {
    sso.live = false;
    gates.checks = [];
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await createOidcPolicy(
      db,
      oidcPolicyInput,
      orgAuthority(),
      orgAuthority(),
      undefined,
      false
    );

    expect(result).toEqual({ outcome: 'not_org_admin' });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('refuses a dead original connection before SSO, gate, and bot checks', async () => {
    sso.live = false;
    gates.checks = [];
    state.holderRows = [webHolder()];

    const result = await createOidcPolicy(
      db,
      oidcPolicyInput,
      orgAuthority(),
      orgAuthority(),
      undefined,
      false
    );

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('requires organization SSO before the gate and bot-membership checks', async () => {
    gates.checks = [];
    state.holderRows = [webHolder()];

    const result = await createOidcPolicy(
      db,
      oidcPolicyInput,
      orgAuthority(),
      orgAuthority(),
      undefined,
      false
    );

    expect(result).toEqual({ outcome: 'org_sso_required' });
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('refuses a mismatched session SSO proof with org_sso_required', async () => {
    state.holderRows = [
      {
        ...webHolder(),
        selectedSsoConnection: '44444444-4444-4444-8444-444444444444',
        selectedSsoOrganization: SSO_ORG,
      },
    ];

    const result = await createOidcPolicy(db, oidcPolicyInput, orgAuthority());

    expect(result).toEqual({ outcome: 'org_sso_required' });
    expect(state.calls).not.toContain('insert-pass');
    expect(state.calls).not.toContain('insert-oidc-policy');
    expect(audit.events).toEqual([]);
  });

  it('reports bot_user_not_found after the SSO proof passes', async () => {
    state.holderRows = [ssoHolder()];

    const result = await createOidcPolicy(
      db,
      oidcPolicyInput,
      orgAuthority(),
      orgAuthority(),
      undefined,
      false
    );

    expect(result).toEqual({ outcome: 'bot_user_not_found' });
    expect(state.calls).not.toContain('insert-pass');
    expect(state.calls).not.toContain('insert-oidc-policy');
    expect(audit.events).toEqual([]);
  });
});

describe('revokeOidcPolicy', () => {
  it('revokes a policy for a web session with a live matching SSO proof', async () => {
    state.holderRows = [ssoHolder()];

    const result = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );

    expect(result).toMatchObject({
      outcome: 'revoked',
      feedEntries: [{ kind: 'grant', id: CREATED_ID, revokedAt: 1_700_000_000_000 }],
    });
    expect(state.calls).toEqual([
      'lock-org',
      'lock-account:key share',
      'lock-session',
      'session',
      'update-oidc-policy-revoke',
      'insert-revocation',
    ]);
    expect(audit.events.map(event => event.type)).toEqual(['ai.kilo.uts.oidc_policy.revoked']);
  });

  it('answers not_found without auditing when the organization holds no such policy', async () => {
    state.holderRows = [ssoHolder()];
    state.revokeRows = [];

    const result = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );

    expect(result).toEqual({ outcome: 'not_found', feedEntries: [] });
    expect(state.calls).not.toContain('insert-revocation');
    expect(audit.events).toEqual([]);
  });

  it('refuses a non-BFF caller before the original connection, SSO, and revocation', async () => {
    sso.live = false;
    state.holderRows = [{ ...webHolder(), clientId: 'kilo-cli' }];

    const result = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );

    expect(result).toEqual({ outcome: 'not_org_admin', feedEntries: [] });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('refuses a dead original connection before SSO and revocation', async () => {
    sso.live = false;
    state.holderRows = [webHolder()];

    const result = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );

    expect(result).toEqual({ outcome: 'invalid_session', feedEntries: [] });
    expect(state.roundTrips).toBe(4);
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('requires organization SSO without revoking the policy or auditing', async () => {
    state.holderRows = [webHolder()];

    const result = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );

    expect(result).toEqual({ outcome: 'org_sso_required', feedEntries: [] });
    expect(state.calls).toEqual(['lock-org', 'lock-account:key share', 'lock-session', 'session']);
    expect(audit.events).toEqual([]);
  });

  it('refuses a mismatched session SSO proof with org_sso_required', async () => {
    state.holderRows = [
      {
        ...webHolder(),
        selectedSsoConnection: SSO_CONNECTION,
        selectedSsoOrganization: '55555555-5555-4555-8555-555555555555',
      },
    ];

    const result = await revokeOidcPolicy(db, revokeOidcPolicyInput, orgAuthority());

    expect(result).toEqual({ outcome: 'org_sso_required', feedEntries: [] });
    expect(state.calls).not.toContain('update-oidc-policy-revoke');
    expect(state.calls).not.toContain('insert-revocation');
    expect(audit.events).toEqual([]);
  });

  it('returns already_revoked with live feed entries when the policy is already revoked, and not_found when absent', async () => {
    state.holderRows = [ssoHolder()];
    state.revokeRows = [];
    const now = Date.now();
    state.existingPolicyRows = [{ id: revokeOidcPolicyInput.policyId }];
    state.feedRows = [
      {
        kind: 'grant',
        id: revokeOidcPolicyInput.policyId,
        revoked_before: null,
        revoked_at: now,
        expires_at: now + 900_000,
      },
    ];
    const alreadyRevoked = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );
    expect(alreadyRevoked).toEqual({
      outcome: 'already_revoked',
      feedEntries: [
        {
          kind: 'grant',
          id: revokeOidcPolicyInput.policyId,
          revokedBefore: null,
          revokedAt: now,
          expiresAt: now + 900_000,
        },
      ],
    });

    state.existingPolicyRows = [];
    state.feedRows = [];
    const missing = await revokeOidcPolicy(
      db,
      revokeOidcPolicyInput,
      orgAuthority(),
      orgAuthority()
    );
    expect(missing).toEqual({ outcome: 'not_found', feedEntries: [] });
  });
});
