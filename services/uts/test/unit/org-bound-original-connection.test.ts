import {
  KILO_API_AUDIENCE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_CLI_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  firstPartyClient,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { KILO_MOBILE_CLIENT_CLASS, clientClass, refreshGrants } from '../../src/db/tables';
import {
  identityStoreGrants,
  type ExchangeCodeInput,
  type FirstPartyRefreshInput,
  type HomeWidgetExchangeInput,
  type IntrospectInput,
  type IssueCodeInput,
  type ThirdPartyRefreshInput,
} from '../../src/grants/store';
import type * as GrantsLimits from '../../src/grants/limits';
import type { AuthorityPorts } from '../../src/sso-authority/ports';

vi.mock('../../src/grants/limits', async importOriginal => ({
  ...(await importOriginal<typeof GrantsLimits>()),
  codeIssuanceAllowed: vi.fn(async () => true),
  grantIssuanceAllowed: vi.fn(async () => true),
}));

/**
 * Organization-bound grants keep the original WorkOS connection check even where the bound
 * organization does not require SSO: disabling the stored connection must revoke refresh,
 * introspection, and home-widget exchange, while an unavailable authority read refuses retryably
 * and an organization-bound grant without an SSO proof performs no connection lookup.
 */

const dialect = new PgDialect();
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const GRANT_ID = '66666666-6666-4666-8666-666666666666';
const DEVICE_SESSION_ID = '77777777-7777-4777-8777-777777777777';
const CLIENT_ID = 'third-party-client';
const CONNECTION = 'conn-original';
const WORKOS_ORG = 'workos-org-1';
const HOME_WIDGET_SCOPE = 'kilo-api:home-widget.use';
const JKT = Buffer.alloc(32, 7);

type Scenario = 'disabled' | 'live' | 'unavailable' | 'non-sso';

type FakeDbOptions = {
  selectRows: (keys: string[], lockMode?: string) => unknown[];
  executeRows: (text: string, params: unknown[]) => unknown[];
  insertRows: (returningKeys: string[] | null) => unknown[];
};

/** Minimal Drizzle query-builder double returning object rows keyed by selection. */
function fakeDb(options: FakeDbOptions) {
  function select(selection: Record<string, unknown>) {
    const keys = Object.keys(selection);
    const rows = (lockMode?: string) => options.selectRows(keys, lockMode);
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
        return Promise.resolve(rows());
      },
      for(mode: string) {
        return Promise.resolve(rows(mode));
      },
      then<Result1 = unknown[], Result2 = never>(
        onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve(rows()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function update() {
    const afterWhere = {
      returning() {
        return Promise.resolve([{ expiresAt: new Date('2026-12-18T00:00:00.000Z') }]);
      },
      then<Result1 = unknown[], Result2 = never>(
        onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve([]).then(onFulfilled, onRejected);
      },
    };
    const builder = {
      set() {
        return builder;
      },
      where() {
        return afterWhere;
      },
    };
    return builder;
  }

  function insert() {
    const afterValues = {
      onConflictDoNothing() {
        return afterValues;
      },
      returning(selection: Record<string, unknown>) {
        return Promise.resolve(options.insertRows(Object.keys(selection)));
      },
      then<Result1 = unknown[], Result2 = never>(
        onFulfilled?: ((value: unknown[]) => Result1 | PromiseLike<Result1>) | null,
        onRejected?: ((reason: unknown) => Result2 | PromiseLike<Result2>) | null
      ) {
        return Promise.resolve(options.insertRows(null)).then(onFulfilled, onRejected);
      },
    };
    const builder = {
      values() {
        return afterValues;
      },
    };
    return builder;
  }

  return {
    select,
    update,
    insert,
    async execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      return { rows: options.executeRows(sql, params) };
    },
  };
}

function portsFor(scenario: Scenario, calls: unknown[]): AuthorityPorts {
  return {
    orgs: async (): Promise<UtsOrgsListResponse> => ({
      outcome: 'ok',
      organizations: [
        {
          id: ORG_ID,
          name: 'Organization',
          role: 'member',
          ssoEnforcement: 'optional',
        },
      ],
      authority_version: 7,
    }),
    sso: async (input): Promise<UtsSsoResolveResponse> => {
      calls.push(input);
      if (input.kind === 'connection') {
        if (scenario === 'unavailable') return { outcome: 'retry' };
        if (scenario === 'disabled') {
          return {
            outcome: 'ok',
            appOrganizationId: ORG_ID,
            orgName: 'Organization',
            workosOrganizationId: WORKOS_ORG,
            workosConnectionIds: ['conn-retired'],
            workosConnectionId: 'conn-retired',
            verifiedDomains: [],
            enforcement: 'optional',
          };
        }
        return {
          outcome: 'ok',
          appOrganizationId: ORG_ID,
          orgName: 'Organization',
          workosOrganizationId: WORKOS_ORG,
          workosConnectionIds: [CONNECTION],
          workosConnectionId: CONNECTION,
          verifiedDomains: [],
          enforcement: 'optional',
        };
      }
      return { outcome: 'not_found' };
    },
  };
}

function ssoFields(scenario: Scenario) {
  return scenario === 'non-sso'
    ? { connection: null, organization: null }
    : { connection: CONNECTION, organization: WORKOS_ORG };
}

function bindingFor(scenario: Scenario, scopes: readonly string[]) {
  return {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    scopes: [...scopes],
    ssoConnectionId: scenario === 'non-sso' ? null : CONNECTION,
    primaryEmail: 'user@example.com',
  };
}

function firstPartyGrant(scenario: Scenario, widget: boolean) {
  const sso = ssoFields(scenario);
  const scopes = widget
    ? [KILO_API_PROFILE_READ_SCOPE, HOME_WIDGET_SCOPE]
    : [KILO_API_PROFILE_READ_SCOPE];
  return {
    id: GRANT_ID,
    accountId: ACCOUNT_ID,
    deviceSessionId: DEVICE_SESSION_ID,
    clientId: widget ? KILO_MOBILE_CLIENT_ID : KILO_CLI_CLIENT_ID,
    clientClass: widget ? 'mobile' : 'desktop',
    parentId: null,
    idleExpiresAt: '2026-12-18T00:00:00.000Z',
    jkt: JKT,
    scopes,
    orgId: ORG_ID,
    selectedSsoConnection: sso.connection,
    selectedSsoOrganization: sso.organization,
    selectedSsoActivation: scenario === 'non-sso' ? null : 'activation-1',
    createdAt: '2026-12-17T00:00:00.000Z',
    expiresAt: '2026-12-18T00:00:00.000Z',
    deadline: '2026-12-18T00:00:00.000Z',
    revision: null,
    authTime: '2026-12-17T00:00:00.000Z',
    amr: ['sso'],
    ssoOrganizationId: WORKOS_ORG,
    grantLive: true,
    accountActive: true,
    accountHeld: false,
    due: false,
  };
}

function thirdPartyGrant(scenario: Scenario) {
  const sso = ssoFields(scenario);
  return {
    id: GRANT_ID,
    clientId: CLIENT_ID,
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    scopes: [KILO_API_PROFILE_READ_SCOPE],
    authTime: new Date('2026-12-17T00:00:00.000Z'),
    amr: ['sso'],
    browserSessionId: null,
    connection: sso.connection,
    organization: sso.organization,
    ssoOrganizationId: WORKOS_ORG,
    serviceAccountId: null,
    authorizationDetails: null,
    issuedAt: new Date('2026-12-17T00:00:00.000Z'),
    rotationRetryAfter: null,
    expiresAt: new Date('2026-12-18T00:00:00.000Z'),
    deadline: '2026-12-18T00:00:00.000Z',
    live: true,
    authTimeMillis: '2026-12-17T00:00:00.000Z',
    consentActivation: scenario === 'non-sso' ? null : 'activation-1',
    consentMatchesFamily: true,
  };
}

type Operation = {
  name: string;
  success: string;
  refused: string;
  run: () => Promise<{ outcome: string }>;
};

function operationsFor(grants: ReturnType<typeof identityStoreGrants>): Operation[] {
  const proof = { jkt: JKT, jti: 'proof-jti-0000000001', iat: 1_800_000_000 };
  const refreshInput: FirstPartyRefreshInput = {
    environment: 'development',
    tokenHash: Buffer.alloc(32, 3),
    grantId: GRANT_ID,
    clientId: KILO_CLI_CLIENT_ID,
    proof,
    scopes: null,
    resources: null,
  };
  const thirdPartyInput: ThirdPartyRefreshInput = {
    environment: 'development',
    tokenHash: Buffer.alloc(32, 4),
    newTokenHash: Buffer.alloc(32, 5),
    clientId: CLIENT_ID,
    scopes: null,
    resources: null,
  };
  const introspectInput: IntrospectInput = {
    tokenHash: Buffer.alloc(32, 3),
    clientId: KILO_CLI_CLIENT_ID,
    proof,
  };
  const widgetInput: HomeWidgetExchangeInput = {
    environment: 'development',
    parentTokenHash: Buffer.alloc(32, 3),
    parentGrantId: GRANT_ID,
    clientId: KILO_MOBILE_CLIENT_ID,
    proof,
    widgetGrantId: '88888888-8888-4888-8888-888888888888',
    widgetTokenHash: Buffer.alloc(32, 6),
    scope: HOME_WIDGET_SCOPE,
    orgId: null,
  };
  return [
    {
      name: 'refreshFirstParty',
      success: 'issued',
      refused: 'invalid_grant',
      run: () => grants.refreshFirstParty(refreshInput),
    },
    {
      name: 'refreshThirdParty',
      success: 'issued',
      refused: 'invalid_grant',
      run: () => grants.refreshThirdParty(thirdPartyInput),
    },
    {
      name: 'introspect',
      success: 'active',
      refused: 'inactive',
      run: () => grants.introspect(introspectInput),
    },
    {
      name: 'exchangeHomeWidget',
      success: 'issued',
      refused: 'invalid_grant',
      run: () => grants.exchangeHomeWidget(widgetInput),
    },
  ];
}

function harness(operationName: string, scenario: Scenario) {
  const ssoCalls: unknown[] = [];
  const widget = operationName === 'exchangeHomeWidget';
  const scopes = widget
    ? [KILO_API_PROFILE_READ_SCOPE, HOME_WIDGET_SCOPE]
    : [KILO_API_PROFILE_READ_SCOPE];
  const binding = bindingFor(scenario, scopes);

  const bindingDb = fakeDb({
    selectRows: keys => (keys.includes('ssoConnectionId') ? [binding] : []),
    executeRows: () => [],
    insertRows: () => [],
  });
  const tx = fakeDb({
    selectRows: keys => {
      if (keys.includes('rotationRetryAfter')) return [thirdPartyGrant(scenario)];
      if (keys.includes('grantLive')) return [firstPartyGrant(scenario, widget)];
      if (keys.includes('count')) return [{ count: 0, retryAfterSeconds: 1 }];
      if (keys.includes('accountId') && keys.includes('orgId') && keys.includes('scopes'))
        return [{ accountId: ACCOUNT_ID, orgId: ORG_ID, scopes }];
      return [];
    },
    executeRows: sql => {
      if (sql.includes('pg_try_advisory_xact_lock_shared')) return [{ locked: true }];
      if (sql.includes('"savedStatus"'))
        return [{ savedStatus: null, hasHold: false, versionFenced: false }];
      if (
        sql.includes('third_party_rotated_tokens') &&
        sql.includes('third_party_refresh_tokens') &&
        sql.includes('audit_events')
      )
        return [{ expiresAt: '2026-12-18T00:00:00.000Z' }];
      if (sql.includes('authority_holds')) return [{ fenced: false }];
      if (sql.includes('widget_revision')) return [{ revision: '1' }];
      return [];
    },
    insertRows: keys => {
      if (keys === null) return [];
      if (keys.includes('jti')) return [{ jti: 'proof-jti' }];
      if (keys.includes('revision')) return [{ revision: '1' }];
      return [];
    },
  });

  const store = {
    drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(bindingDb as unknown as UtsDb),
    transaction: async (work: (tx: UtsDb) => Promise<unknown>) => work(tx as unknown as UtsDb),
  } as unknown as IdentityStore;
  const grants = identityStoreGrants(store, portsFor(scenario, ssoCalls));
  const operation = operationsFor(grants).find(entry => entry.name === operationName);
  if (!operation) throw new Error(`unknown operation ${operationName}`);
  return { operation, ssoCalls };
}

function issueCodeInput(): IssueCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    client: {
      kind: 'first_party',
      clientId: KILO_CLI_CLIENT_ID,
      dpopJkt: new Uint8Array(32).fill(2),
    },
    accountId: ACCOUNT_ID,
    browserSessionId: '33333333-3333-4333-8333-333333333333',
    redirectUri: 'http://127.0.0.1:4100/callback',
    audiences: ['kilo-api'],
    scopes: [KILO_API_PROFILE_READ_SCOPE],
    orgId: ORG_ID,
    codeChallenge: 'challenge',
    authTime: new Date('2026-12-17T00:00:00.000Z'),
    amr: ['sso'],
  };
}

function exchangeCodeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(3),
    clientId: KILO_CLI_CLIENT_ID,
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: 'challenge',
    binding: {
      kind: 'first_party',
      proof: { jkt: JKT, jti: 'proof-jti-0000000001', iat: 1_800_000_000 },
      clientClass: 'desktop',
      device: {
        label: 'CLI',
        platform: 'linux',
        clientIp: null,
        asn: null,
        country: null,
        city: null,
      },
    },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(4),
    scopes: null,
    resources: null,
  };
}

function codeHarness(scenario: Scenario) {
  const ssoCalls: unknown[] = [];
  let authCodeParams: unknown[] | null = null;
  const browser = ssoFields(scenario);
  const binding = bindingFor(scenario, [KILO_API_PROFILE_READ_SCOPE]);
  const bindingDb = fakeDb({
    selectRows: keys => {
      if (keys.includes('connection') && keys.includes('organization')) {
        return [{ connection: browser.connection, organization: browser.organization }];
      }
      if (keys.includes('ssoConnectionId')) return [binding];
      return [];
    },
    executeRows: () => [],
    insertRows: () => [],
  });
  const code = {
    accountId: ACCOUNT_ID,
    authTime: new Date('2026-12-17T00:00:00.000Z'),
    orgId: ORG_ID,
    status: 'issued',
    redirectUri: 'http://127.0.0.1:4100/callback',
    clientId: KILO_CLI_CLIENT_ID,
    codeChallenge: 'challenge',
    clientKind: 'first_party',
    dpopJkt: JKT,
    grantId: null,
    scopes: [KILO_API_PROFILE_READ_SCOPE],
    browserSessionId: null,
    selectedSsoConnection: browser.connection,
    selectedSsoOrganization: browser.organization,
    selectedSsoActivation: scenario === 'non-sso' ? null : 'activation-1',
    consentId: null,
    serviceAccountId: null,
    nonce: null,
    authorizationDetails: null,
    amr: ['sso'],
  };
  const tx = fakeDb({
    selectRows: keys => {
      if (keys.includes('authTimeMatches')) {
        return [
          {
            id: '33333333-3333-4333-8333-333333333333',
            authTimeMatches: true,
            amr: ['sso'],
            ssoConnectionId: browser.connection,
            ssoOrganizationId: browser.organization,
            selectedSsoActivation: scenario === 'non-sso' ? null : 'activation-1',
          },
        ];
      }
      if (keys.includes('code') && keys.includes('fresh')) return [{ code, fresh: true }];
      if (keys.includes('id')) return [{ id: ACCOUNT_ID }];
      if (keys.includes('status') && keys.includes('fenced'))
        return [{ status: 'active', fenced: false }];
      return [];
    },
    executeRows: (sql, params) => {
      if (sql.includes('authorization_codes') && sql.toLowerCase().includes('insert')) {
        authCodeParams = params;
      }
      return [];
    },
    insertRows: keys => {
      if (keys === null) return [];
      if (keys.includes('jti')) return [{ jti: 'proof-jti-0000000001' }];
      if (keys.includes('revision')) return [{ revision: '1' }];
      return [];
    },
  });
  const store = {
    drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(bindingDb as unknown as UtsDb),
    transaction: async (work: (tx: UtsDb) => Promise<unknown>) => work(tx as unknown as UtsDb),
  } as unknown as IdentityStore;
  return {
    grants: identityStoreGrants(store, portsFor(scenario, ssoCalls)),
    ssoCalls,
    authCodeParams: () => authCodeParams,
  };
}

describe('organization-bound code original SSO connection', () => {
  it('issueCode persists the approving session connection for an optional-SSO organization', async () => {
    const { grants, ssoCalls, authCodeParams } = codeHarness('live');

    const result = await grants.issueCode(issueCodeInput());

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
    expect(authCodeParams()).toEqual(
      expect.arrayContaining([CONNECTION, WORKOS_ORG, 'activation-1'])
    );
  });

  it('issueCode makes no connection lookup for a non-SSO browser session', async () => {
    const { grants, ssoCalls } = codeHarness('non-sso');

    const result = await grants.issueCode(issueCodeInput());

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(ssoCalls.some(call => (call as { kind?: string }).kind === 'connection')).toBe(false);
  });

  it('exchangeCode resolves and refuses a disabled original connection', async () => {
    const { grants, ssoCalls } = codeHarness('disabled');

    const result = await grants.exchangeCode(exchangeCodeInput());

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
  });

  it('exchangeCode fails retryably when the original connection authority read fails', async () => {
    const { grants, ssoCalls } = codeHarness('unavailable');

    await expect(grants.exchangeCode(exchangeCodeInput())).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
  });
});

for (const operationName of [
  'refreshFirstParty',
  'refreshThirdParty',
  'introspect',
  'exchangeHomeWidget',
] as const) {
  describe(`organization-bound ${operationName} original SSO connection`, () => {
    it('refuses a disabled original WorkOS connection even when the organization does not require SSO', async () => {
      const { operation, ssoCalls } = harness(operationName, 'disabled');
      await expect(operation.run()).resolves.toMatchObject({ outcome: operation.refused });
      expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
    });

    it('allows a live original WorkOS connection for a non-required-SSO organization', async () => {
      const { operation, ssoCalls } = harness(operationName, 'live');
      await expect(operation.run()).resolves.toMatchObject({ outcome: operation.success });
      expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
    });

    it('refuses retryably when the original connection authority read fails', async () => {
      const { operation, ssoCalls } = harness(operationName, 'unavailable');
      await expect(operation.run()).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
      expect(ssoCalls).toContainEqual({ kind: 'connection', workosConnectionId: CONNECTION });
    });

    it('performs no connection lookup for a non-SSO organization-bound grant', async () => {
      const { operation, ssoCalls } = harness(operationName, 'non-sso');
      await expect(operation.run()).resolves.toMatchObject({ outcome: operation.success });
      expect(ssoCalls.some(call => (call as { kind?: string }).kind === 'connection')).toBe(false);
    });
  });
}

describe('the home-widget grant identity', () => {
  it('keeps the shared constants pinned to the persisted wire and schema values', () => {
    const mobileClient = firstPartyClient(KILO_MOBILE_CLIENT_ID);
    expect(mobileClient?.kind).toBe('public_native');
    if (mobileClient?.kind === 'public_native') {
      expect(KILO_MOBILE_CLIENT_CLASS).toBe(mobileClient.clientClass);
    }
    expect(KILO_MOBILE_CLIENT_ID).toBe('kilo-mobile');
    expect(KILO_MOBILE_CLIENT_CLASS).toBe('mobile');
    expect(KILO_API_HOME_WIDGET_SCOPE).toBe('kilo-api:home-widget.use');
    expect(KILO_API_AUDIENCE).toBe('kilo-api');
    expect([...clientClass.enumValues]).toEqual(['desktop', KILO_MOBILE_CLIENT_CLASS]);

    const widgetCheck = getTableConfig(refreshGrants).checks.find(
      check => check.name === 'refresh_grants_widget_shape'
    );
    expect(widgetCheck).toBeDefined();
    const sqlText = new PgDialect().sqlToQuery(widgetCheck!.value).sql;
    expect(sqlText).toContain(`client_class = '${KILO_MOBILE_CLIENT_CLASS}'::uts.client_class`);
    expect(sqlText).toContain(`ARRAY['${KILO_API_HOME_WIDGET_SCOPE}'::text]`);
  });
});
