import { KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { exchangeCode, issueCode } from '../../src/grants/codes';
import type { ExchangeCodeInput, IssueCodeInput } from '../../src/grants/store';
import type { OrgAuthorityAnswer } from '../../src/sso-authority/ports';

vi.mock('../../src/grants/limits', () => ({
  codeIssuanceAllowed: vi.fn(async () => true),
  grantIssuanceAllowed: vi.fn(async () => true),
}));

vi.mock('../../src/notices/sign-in', () => ({
  recordDeviceSignIn: vi.fn(async () => undefined),
}));

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const BROWSER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const CONSENT_ID = '55555555-5555-4555-8555-555555555555';
const GRANT_ID = '66666666-6666-4666-8666-666666666666';
const CONNECTION = 'conn_acme';
const WORKOS_ORG = 'org_acme';
const ACTIVATION = '77777777-7777-4777-8777-777777777777';
const REDIRECT_URI = 'http://127.0.0.1:4100/callback';
const CLIENT_ID = 'https://client.example.com/oauth/metadata.json';
const CHALLENGE = 'code-challenge';
const AUTH_TIME = new Date('2026-01-01T00:00:00.000Z');
const JKT = Buffer.alloc(32, 7);
const MCP_SCOPE = KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE;

const dialect = new PgDialect();

type State = {
  browserQueries: number;
  browserRow: Record<string, unknown> | null;
  codeRow: Record<string, unknown> | null;
  consentId: string;
  sessionId: string;
  executed: { text: string; params: unknown[] }[];
};

const state: State = {
  browserQueries: 0,
  browserRow: null,
  codeRow: null,
  consentId: CONSENT_ID,
  sessionId: SESSION_ID,
  executed: [],
};

function selectBuilder() {
  const tables: string[] = [];
  const builder = {
    from(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    innerJoin(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    leftJoin(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    where() {
      return builder;
    },
    limit() {
      return builder;
    },
    orderBy() {
      return builder;
    },
    for() {
      return builder;
    },
    then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      let rows: unknown[] = [];
      if (tables.includes('browser_sessions')) {
        state.browserQueries++;
        rows = state.browserRow === null ? [] : [state.browserRow];
      } else if (tables.includes('authorization_codes')) {
        const code = state.codeRow;
        rows =
          code === null
            ? []
            : [
                {
                  accountId: code.accountId,
                  authTime: code.authTime,
                  orgId: code.orgId,
                  serviceAccountId: code.serviceAccountId,
                  code,
                  fresh: true,
                },
              ];
      } else if (tables.includes('accounts')) {
        rows = [{ id: ACCOUNT_ID, status: 'active' }];
      } else if (tables.includes('consent') || tables.includes('third_party_consents')) {
        rows = [{ id: state.consentId, refreshToken: false }];
      }
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function fakeTx(): UtsDb {
  const tx = {
    select() {
      return selectBuilder();
    },
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      const sqlText = compiled.sql;
      state.executed.push({ text: sqlText, params: compiled.params });
      if (sqlText.includes('device_sessions') && sqlText.includes('RETURNING id'))
        return { rows: [{ id: state.sessionId }] };
      if (
        sqlText.includes('refresh_grants') &&
        sqlText.includes('RETURNING idle_expires_at::text AS deadline')
      )
        return { rows: [{ deadline: '2027-01-01T00:00:00.000Z' }] };
      if (
        sqlText.includes('third_party_refresh_tokens') &&
        sqlText.includes('RETURNING idle_expires_at::text AS deadline')
      )
        return { rows: [{ deadline: '2027-01-01T00:00:00.000Z' }] };
      return { rows: [] };
    },
    update() {
      return {
        set() {
          return { where: async () => ({ rowCount: 1 }) };
        },
      };
    },
    insert() {
      return {
        values() {
          return {
            onConflictDoNothing() {
              return { returning: async () => [{ jti: 'jti' }] };
            },
          };
        },
      };
    },
  };
  return tx as unknown as UtsDb;
}

function requiredAuthority(): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'required',
    },
    sso: {
      kind: 'ok',
      appOrganizationId: ORG_ID,
      orgName: 'Acme',
      workosOrganizationId: WORKOS_ORG,
      workosConnectionIds: [CONNECTION],
      workosConnectionId: CONNECTION,
      verifiedDomains: ['acme.example'],
      enforcement: 'required',
    },
  };
}

function browserRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: BROWSER_ID,
    authTimeMatches: true,
    amr: ['passkey', 'sso'],
    ssoConnectionId: CONNECTION,
    ssoOrganizationId: WORKOS_ORG,
    selectedSsoActivation: ACTIVATION,
    connection: CONNECTION,
    organization: WORKOS_ORG,
    activation: ACTIVATION,
    providerIssuer: 'https://idp.example.com',
    providerClientId: 'idp-client',
    providerSid: 'sid-1',
    ...overrides,
  };
}

function codeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    accountId: ACCOUNT_ID,
    authTime: AUTH_TIME.toISOString(),
    orgId: ORG_ID,
    status: 'issued',
    redirectUri: REDIRECT_URI,
    clientId: CLIENT_ID,
    codeChallenge: CHALLENGE,
    clientKind: 'first_party',
    dpopJkt: Buffer.from(JKT),
    grantId: null,
    scopes: ['kilo-gateway:inference'],
    browserSessionId: BROWSER_ID,
    selectedSsoConnection: CONNECTION,
    selectedSsoOrganization: WORKOS_ORG,
    selectedSsoActivation: ACTIVATION,
    consentId: null,
    serviceAccountId: null,
    nonce: null,
    authorizationDetails: null,
    amr: ['passkey', 'sso'],
    ...overrides,
  };
}

function issueInput(): IssueCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: new Uint8Array(32).fill(2) },
    accountId: ACCOUNT_ID,
    browserSessionId: BROWSER_ID,
    redirectUri: REDIRECT_URI,
    audiences: ['kilo-gateway'],
    scopes: ['kilo-gateway:inference'],
    orgId: ORG_ID,
    codeChallenge: CHALLENGE,
    authTime: AUTH_TIME,
    amr: ['passkey', 'sso'],
  };
}

function firstPartyExchangeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(3),
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeChallenge: CHALLENGE,
    binding: {
      kind: 'first_party',
      proof: { jkt: JKT, jti: 'jti', iat: 1700000000 },
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(4),
    scopes: null,
    resources: null,
  };
}

function mcpExchangeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(5),
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeChallenge: CHALLENGE,
    binding: { kind: 'third_party' },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(6),
    scopes: null,
    resources: null,
  };
}

beforeEach(() => {
  state.browserQueries = 0;
  state.browserRow = browserRow();
  state.codeRow = null;
  state.consentId = CONSENT_ID;
  state.sessionId = SESSION_ID;
  state.executed.length = 0;
});

describe('codes browser session query reuse', () => {
  it('issueCode reuses the share-locked browser session for SSO checks', async () => {
    const result = await issueCode(fakeTx(), issueInput(), requiredAuthority(), null);

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(state.browserQueries).toBe(1);
  });

  it('issueCode takes shared subject locks for the approver and delegated service account', async () => {
    const serviceAccountId = 'bot-sa-00000000-0000-4000-8000-000000000001';
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        client: {
          kind: 'third_party',
          clientId: 'https://client.example.test/metadata.json',
          consentId: CONSENT_ID,
        },
        serviceAccountId,
      },
      requiredAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    const locks = state.executed.filter(query =>
      query.text.toLowerCase().includes('pg_advisory_xact_lock_shared')
    );
    expect(locks).toHaveLength(2);
    expect(JSON.stringify(locks.map(lock => lock.params))).toContain(ACCOUNT_ID);
    expect(JSON.stringify(locks.map(lock => lock.params))).toContain(serviceAccountId);
  });

  it('exchangeCode reuses the liveness-locked browser session for grant origin', async () => {
    state.codeRow = codeRow();

    const result = await exchangeCode(fakeTx(), firstPartyExchangeInput(), requiredAuthority());

    expect(result).toMatchObject({ outcome: 'issued', ssoOrganizationId: WORKOS_ORG });
    expect(state.browserQueries).toBe(1);
  });

  it('exchangeCode takes shared subject locks for the approver and delegated service account', async () => {
    const serviceAccountId = 'bot-sa-00000000-0000-4000-8000-000000000001';
    state.codeRow = codeRow({
      clientKind: 'third_party',
      dpopJkt: null,
      consentId: CONSENT_ID,
      serviceAccountId,
    });
    state.executed.length = 0;

    const result = await exchangeCode(
      fakeTx(),
      { ...mcpExchangeInput(), clientId: CLIENT_ID },
      requiredAuthority(),
      undefined,
      { accountId: ACCOUNT_ID, orgId: ORG_ID, serviceAccountId }
    );

    expect(result).toMatchObject({ outcome: 'issued' });
    const locks = state.executed.filter(query =>
      query.text.toLowerCase().includes('pg_advisory_xact_lock_shared')
    );
    expect(locks).toHaveLength(2);
    expect(JSON.stringify(locks.map(lock => lock.params))).toContain(ACCOUNT_ID);
    expect(JSON.stringify(locks.map(lock => lock.params))).toContain(serviceAccountId);
  });

  it('exchangeCode skips liveness query when the MCP SSO proof locked the session', async () => {
    state.codeRow = codeRow({
      clientKind: 'third_party',
      dpopJkt: null,
      consentId: CONSENT_ID,
      scopes: [MCP_SCOPE],
    });

    const result = await exchangeCode(fakeTx(), mcpExchangeInput(), requiredAuthority());

    expect(result).toMatchObject({ outcome: 'issued', ssoOrganizationId: WORKOS_ORG });
    expect(state.browserQueries).toBe(1);
  });
});
