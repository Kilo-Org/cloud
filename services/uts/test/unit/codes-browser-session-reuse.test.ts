import {
  KILO_API_AUDIENCE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_EXTENSION_CLIENT_ID,
  KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  KILO_EXTENSION_RELEASE_REDIRECT_URIS,
  KILO_MCP_AUDIENCE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  KILO_MOBILE_REDIRECT_URI,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { exchangeCode, issueCode } from '../../src/grants/codes';
import type { ExchangeCodeInput, IssueCodeInput } from '../../src/grants/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../src/sso-authority/ports';

// Shift the canonical contract values so issuance must read them instead of inline literals.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    KILO_API_AUDIENCE: 'drift-api',
    KILO_MCP_AUDIENCE: 'drift-mcp',
    KILO_EXTENSION_ORG_AGENT_SCOPES: ['drift-api:agent.read', 'drift-api:agent.write'],
    UTS_NATIVE_CODE_LIFETIME_SECONDS: 45,
  };
});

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
const EXTENSION_REDIRECT_URI = `https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`;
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
  authCodeInsert: { sql: string; params: unknown[] } | null;
  updates: number;
  inserts: number;
  dpopReplay: boolean;
};

const state: State = {
  browserQueries: 0,
  browserRow: null,
  codeRow: null,
  consentId: CONSENT_ID,
  sessionId: SESSION_ID,
  authCodeInsert: null,
  updates: 0,
  inserts: 0,
  dpopReplay: false,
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
      const { sql: sqlText, params } = dialect.sqlToQuery(query);
      if (sqlText.includes('authorization_codes') && sqlText.toLowerCase().includes('insert')) {
        state.authCodeInsert = { sql: sqlText, params };
        return { rows: [] };
      }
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
          return {
            where: async () => {
              state.updates++;
              return { rowCount: 1 };
            },
          };
        },
      };
    },
    insert() {
      return {
        values() {
          state.inserts++;
          return {
            onConflictDoNothing() {
              return { returning: async () => (state.dpopReplay ? [] : [{ jti: 'jti' }]) };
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

function optionalAuthority(): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'optional',
    },
    sso: { kind: 'not_checked' },
  };
}

function liveSessionSso(
  overrides: Partial<Extract<OrgAuthority, { kind: 'ok' }>> = {}
): OrgAuthority {
  return {
    kind: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: [],
    enforcement: 'optional',
    ...overrides,
  };
}

function browserRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: BROWSER_ID,
    authTimeMatches: true,
    provenAuthTime: AUTH_TIME.toISOString(),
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
    provenAuthTime: AUTH_TIME.toISOString(),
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

function extensionIssueInput(overrides: Partial<IssueCodeInput> = {}): IssueCodeInput {
  return {
    ...issueInput(),
    browserSessionId: null,
    client: {
      kind: 'first_party',
      clientId: KILO_EXTENSION_CLIENT_ID,
      dpopJkt: new Uint8Array(32).fill(2),
    },
    redirectUri: EXTENSION_REDIRECT_URI,
    audiences: [KILO_API_AUDIENCE],
    scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
    ...overrides,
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
  state.authCodeInsert = null;
  state.updates = 0;
  state.inserts = 0;
});

describe('codes browser session query reuse', () => {
  it('issueCode reuses the share-locked browser session for SSO checks', async () => {
    const result = await issueCode(fakeTx(), issueInput(), requiredAuthority(), null);

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(state.browserQueries).toBe(1);
  });

  it('exchangeCode reuses the liveness-locked browser session for grant origin', async () => {
    state.codeRow = codeRow();

    const result = await exchangeCode(fakeTx(), firstPartyExchangeInput(), requiredAuthority());

    expect(result).toMatchObject({ outcome: 'issued', ssoOrganizationId: WORKOS_ORG });
    expect(state.browserQueries).toBe(1);
  });

  it('issueCode stamps authorization code expiry from the contract lifetime', async () => {
    const result = await issueCode(fakeTx(), issueInput(), requiredAuthority(), null);

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(state.authCodeInsert?.sql).toContain("now() + interval '45 seconds'");
  });

  it('issueCode persists the approving SSO connection for an optional-SSO org-bound code', async () => {
    const result = await issueCode(fakeTx(), issueInput(), optionalAuthority(), liveSessionSso());

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(state.authCodeInsert).not.toBeNull();
    expect(state.authCodeInsert!.params).toEqual(
      expect.arrayContaining([CONNECTION, WORKOS_ORG, ACTIVATION])
    );
  });

  it('issueCode follows the canonical extension scope and audience contract values', async () => {
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        browserSessionId: null,
        client: {
          kind: 'first_party',
          clientId: KILO_EXTENSION_CLIENT_ID,
          dpopJkt: new Uint8Array(32).fill(2),
        },
        redirectUri: EXTENSION_REDIRECT_URI,
        extensionRedirectUris: [EXTENSION_REDIRECT_URI],
        audiences: [KILO_API_AUDIENCE],
        scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
      },
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
  });

  it('issueCode accepts the previous extension organization scope set during rollout', async () => {
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        browserSessionId: null,
        client: {
          kind: 'first_party',
          clientId: KILO_EXTENSION_CLIENT_ID,
          dpopJkt: new Uint8Array(32).fill(2),
        },
        redirectUri: EXTENSION_REDIRECT_URI,
        extensionRedirectUris: [EXTENSION_REDIRECT_URI],
        audiences: [KILO_API_AUDIENCE],
        scopes: [...KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES],
      },
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
  });

  it('issueCode refuses extension scopes from outside the canonical contract', async () => {
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        browserSessionId: null,
        client: {
          kind: 'first_party',
          clientId: KILO_EXTENSION_CLIENT_ID,
          dpopJkt: new Uint8Array(32).fill(2),
        },
        redirectUri: EXTENSION_REDIRECT_URI,
        extensionRedirectUris: [EXTENSION_REDIRECT_URI],
        audiences: [KILO_API_AUDIENCE],
        scopes: ['kilo-api:cloud-agent.sessions.read', 'kilo-api:profile.read'],
      },
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'invalid_scope' });
  });

  it('issueCode refuses an extension callback that is not enrolled in development', async () => {
    const result = await issueCode(
      fakeTx(),
      extensionIssueInput({
        extensionRedirectUris: [EXTENSION_REDIRECT_URI],
        redirectUri: `https://${'b'.repeat(32)}.chromiumapp.org/kilo-account`,
      }),
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'invalid_scope' });
  });

  it('issueCode refuses a development extension callback without an enrollment list', async () => {
    const result = await issueCode(
      fakeTx(),
      extensionIssueInput({
        redirectUri: `https://${'b'.repeat(32)}.chromiumapp.org/kilo-account`,
      }),
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'invalid_scope' });
  });

  it('issueCode refuses a released extension callback even when development enrolls it', async () => {
    const releaseRedirect = KILO_EXTENSION_RELEASE_REDIRECT_URIS[0];
    const result = await issueCode(
      fakeTx(),
      extensionIssueInput({
        redirectUri: releaseRedirect,
        extensionRedirectUris: [releaseRedirect],
      }),
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'invalid_scope' });
  });

  it('issueCode refuses a non-release extension callback even when production enrolls it', async () => {
    const result = await issueCode(
      fakeTx(),
      extensionIssueInput({
        environment: 'production',
        extensionRedirectUris: [EXTENSION_REDIRECT_URI],
      }),
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'invalid_scope' });
  });

  it('issueCode accepts a released extension callback in production without an enrollment list', async () => {
    const result = await issueCode(
      fakeTx(),
      extensionIssueInput({
        environment: 'production',
        redirectUri: KILO_EXTENSION_RELEASE_REDIRECT_URIS[0],
      }),
      optionalAuthority(),
      null
    );

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
  });

  it('issueCode follows the canonical mobile audience contract value', async () => {
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        browserSessionId: null,
        client: {
          kind: 'first_party',
          clientId: KILO_MOBILE_CLIENT_ID,
          dpopJkt: new Uint8Array(32).fill(2),
        },
        redirectUri: KILO_MOBILE_REDIRECT_URI,
        audiences: [KILO_API_AUDIENCE],
        scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE],
      },
      optionalAuthority(),
      null
    );

    // The mobile pending read still needs a browser-selected SSO proof; the audience gate passes.
    expect(result).toEqual({ outcome: 'access_denied' });
  });

  it('issueCode follows the canonical MCP audience contract value', async () => {
    const result = await issueCode(
      fakeTx(),
      {
        ...issueInput(),
        client: { kind: 'third_party', clientId: CLIENT_ID, consentId: CONSENT_ID },
        audiences: [KILO_MCP_AUDIENCE],
        scopes: [MCP_SCOPE],
      },
      optionalAuthority(),
      null
    );

    // Passing the audience gate reaches the MCP consent lookup; an inline literal would reject
    // with invalid_scope before it.
    expect(result).toEqual({ outcome: 'consent_required' });
  });

  it('issueCode fails retryably on an unavailable approving-session connection authority', async () => {
    await expect(
      issueCode(fakeTx(), issueInput(), optionalAuthority(), { kind: 'unavailable' })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
  });

  it('issueCode refuses an SSO browser session whose stored connection has no organization', async () => {
    state.browserRow = browserRow({ ssoOrganizationId: null });

    const result = await issueCode(fakeTx(), issueInput(), optionalAuthority(), liveSessionSso());

    expect(result).toEqual({ outcome: 'access_denied' });
    expect(state.authCodeInsert).toBeNull();
  });

  const nonLiveSessionSso: Array<[string, OrgAuthority | null]> = [
    ['absent', { kind: 'absent' }],
    ['misconfigured', { kind: 'misconfigured', reason: 'connection_organization_mismatch' }],
    [
      'non-matching',
      liveSessionSso({ workosConnectionIds: ['conn-retired'], workosConnectionId: 'conn-retired' }),
    ],
    ['unresolved', null],
  ];
  it.each(nonLiveSessionSso)(
    'issueCode refuses an SSO browser session whose connection authority is %s',
    async (_label, sessionSso) => {
      const result = await issueCode(fakeTx(), issueInput(), optionalAuthority(), sessionSso);

      expect(result).toEqual({ outcome: 'access_denied' });
      expect(state.authCodeInsert).toBeNull();
    }
  );

  it('exchangeCode refuses a disabled original connection before consuming proof or code', async () => {
    state.codeRow = codeRow();

    const result = await exchangeCode(
      fakeTx(),
      firstPartyExchangeInput(),
      optionalAuthority(),
      undefined,
      null,
      liveSessionSso({ workosConnectionIds: ['conn-retired'], workosConnectionId: 'conn-retired' })
    );

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(state.updates).toBe(0);
    expect(state.inserts).toBe(0);
  });

  it('exchangeCode fails retryably on an unavailable approving-session connection authority', async () => {
    state.codeRow = codeRow();

    await expect(
      exchangeCode(fakeTx(), firstPartyExchangeInput(), optionalAuthority(), undefined, null, {
        kind: 'unavailable',
      })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(state.updates).toBe(0);
    expect(state.inserts).toBe(0);
  });

  it('exchangeCode keeps an unavailable session authority retryable beside a live org authority', async () => {
    state.codeRow = codeRow();

    await expect(
      exchangeCode(fakeTx(), firstPartyExchangeInput(), requiredAuthority(), undefined, null, {
        kind: 'unavailable',
      })
    ).rejects.toMatchObject({ failure: 'retryable', sqlState: '40001' });
    expect(state.updates).toBe(0);
    expect(state.inserts).toBe(0);
  });

  it.each([undefined, null])(
    'exchangeCode falls back to a live org authority when the session authority is %s',
    async sessionSso => {
      state.codeRow = codeRow();

      const result = await exchangeCode(
        fakeTx(),
        firstPartyExchangeInput(),
        requiredAuthority(),
        undefined,
        null,
        sessionSso
      );

      expect(result).toMatchObject({ outcome: 'issued', orgId: ORG_ID });
      expect(state.inserts).toBe(1);
    }
  );

  it('exchangeCode checks the org authority when the session authority is undefined', async () => {
    state.codeRow = codeRow({ selectedSsoConnection: 'conn-retired' });

    const result = await exchangeCode(
      fakeTx(),
      firstPartyExchangeInput(),
      requiredAuthority(),
      undefined,
      null,
      undefined
    );

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(state.updates).toBe(0);
    expect(state.inserts).toBe(0);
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

  it('exchangeCode returns dpop_replay without revoking the grant when a consumed first-party code replays an already-spent DPoP proof', async () => {
    state.codeRow = codeRow({ status: 'consumed', grantId: GRANT_ID });
    state.dpopReplay = true;
    try {
      const result = await exchangeCode(
        fakeTx(),
        firstPartyExchangeInput(),
        optionalAuthority(),
        undefined,
        null,
        null
      );

      expect(result).toEqual({ outcome: 'dpop_replay', feedEntries: [] });
      expect(state.updates).toBe(0);
    } finally {
      state.dpopReplay = false;
    }
  });
});
