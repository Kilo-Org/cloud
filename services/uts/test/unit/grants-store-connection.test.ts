import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIdentityStoreSession,
  OPERATION_DEADLINE_MS,
  type UtsDb,
  type WaitUntil,
} from '../../src/db/client';
import { grantsAccess } from '../../src/grants/binding';
import { resetObservePersonalDomainSsoCache } from '../../src/grants/personal-sso';
import {
  identityStoreGrants,
  type DelegatedExchangeInput,
  type ExchangeCodeInput,
  type FirstPartyRefreshInput,
  type GrantStore,
  type GrantStoreConnection,
  type GrantsAccess,
  type HomeWidgetExchangeInput,
  type IntrospectInput,
  type IssueCodeInput,
  type ThirdPartyRefreshInput,
} from '../../src/grants/store';
import type { DpopProof } from '../../src/oauth/dpop';
import {
  resetRequiredSsoHints,
  type AuthorityPorts,
  type OrgsDirectory,
  type SsoAuthority,
} from '../../src/sso-authority/ports';
import { fakeDatabase as database, type Query } from '../fake-database-support';

/**
 * Deterministic isolated fault injection for the grant store connection lifecycle: a local
 * `pg.Client` stub records active backends, and local authority stubs inject 429/502 retries,
 * stalled timeouts, crashes, and concurrent outbound RPCs without network or a live database.
 */

vi.mock('../../src/grants/codes', () => ({
  issueCode: vi.fn(async () => ({
    outcome: 'issued' as const,
    orgRole: null,
  })),
  exchangeCode: vi.fn(async () => ({
    outcome: 'issued' as const,
    refreshExpiresAt: null,
    subjectId: 'subject-test-grant-connection',
    orgId: null,
    orgRole: null,
    authTime: new Date('2026-12-20T00:00:00.000Z'),
    amr: [],
    tokenIds: [],
    scopes: [],
  })),
}));

vi.mock('../../src/grants/first-party-refresh', () => ({
  refreshFirstParty: vi.fn(async () => ({
    outcome: 'issued' as const,
    subjectId: 'subject-test-grant-connection',
    orgId: null,
    orgRole: null,
    authTime: new Date('2026-12-20T00:00:00.000Z'),
    amr: [],
    tokenIds: [],
    scopes: [],
  })),
  introspectRefresh: vi.fn(async () => ({
    outcome: 'active' as const,
    kind: 'first_party' as const,
    grantId: 'grant-test-grant-connection',
    subjectId: 'subject-test-grant-connection',
    scopes: [],
    issuedAt: new Date('2026-12-20T00:00:00.000Z'),
    expiresAt: new Date('2026-12-21T00:00:00.000Z'),
  })),
}));

vi.mock('../../src/grants/third-party-refresh', () => ({
  refreshThirdParty: vi.fn(async () => ({
    outcome: 'issued' as const,
    familyId: 'family-test-grant-connection',
    refreshExpiresAt: new Date('2026-12-21T00:00:00.000Z'),
    subjectId: 'subject-test-grant-connection',
    orgId: null,
    orgRole: null,
    authTime: new Date('2026-12-20T00:00:00.000Z'),
    amr: [],
    tokenIds: [],
    scopes: [],
  })),
  revokeRefresh: vi.fn(async () => ({ outcome: 'unknown' as const, feedEntries: [] })),
}));

vi.mock('../../src/token/delegated-store', () => ({
  exchangeDelegated: vi.fn(async () => ({
    outcome: 'issued' as const,
    tokenId: 'token-test-grant-connection',
  })),
}));

vi.mock('../../src/grants/widget', () => ({
  exchangeWidget: vi.fn(async () => ({
    outcome: 'issued' as const,
    refreshExpiresAt: new Date('2026-12-21T00:00:00.000Z'),
    feedEntries: [],
    subjectId: 'subject-test-grant-connection',
    orgId: null,
    orgRole: null,
    authTime: new Date('2026-12-20T00:00:00.000Z'),
    amr: [],
    tokenIds: [],
    scopes: [],
  })),
}));

const CONNECTION_STRING = 'postgres://unused';
// Synthetic UUIDs assembled from test-only suffixes so no production-shaped identifier appears.
const testUuid = (suffix: number) =>
  `00000000-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const ACCOUNT_ID = testUuid(1);
const ORG_ID = testUuid(2);
const GRANT_ID = testUuid(6);
const WIDGET_GRANT_ID = testUuid(8);
const CONNECTION = 'conn-original';
const WORKOS_ORG = 'workos-org-1';
const TEST_EMAIL = 'user@example.test';
const SESSION_ID = 'session-test-grant-connection';

const METHODS = [
  'issueCode',
  'exchangeCode',
  'refreshFirstParty',
  'refreshThirdParty',
  'introspect',
  'exchangeDelegated',
  'exchangeHomeWidget',
] as const;
type MethodName = (typeof METHODS)[number];

const EXPECTED_OUTCOME: Record<MethodName, string> = {
  issueCode: 'issued',
  exchangeCode: 'issued',
  refreshFirstParty: 'issued',
  refreshThirdParty: 'issued',
  introspect: 'active',
  exchangeDelegated: 'issued',
  exchangeHomeWidget: 'issued',
};

const FAULT_SEED = 0x5eed_2026;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type QueryRecord = Query & { rowMode?: string };

type BindingRow = {
  accountId: string;
  orgId: string | null;
  scopes: string[];
  ssoConnectionId: string | null;
  primaryEmail: string | null;
  serviceAccountId?: string | null;
};

type BrowserSessionRow = {
  connection: string | null;
  organization: string | null;
};

let activeClients: Set<number>;
let connectedIds: number[];
let useCounts: Map<number, number>;
let queries: QueryRecord[];
let nextClientId: number;
let bindingRow: BindingRow | null;
let browserSessionRow: BrowserSessionRow | null;
let commitDelay: ((query: QueryRecord) => Promise<void> | void) | undefined;

function queryParts(arg: unknown, values?: readonly unknown[]): QueryRecord {
  if (typeof arg === 'string') return { text: arg, params: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[]; rowMode?: string };
  return { text: query.text ?? '', params: query.values ?? values ?? [], rowMode: query.rowMode };
}

function rowResult(query: QueryRecord, values: unknown[]) {
  const rows =
    values.length === 0
      ? []
      : [
          query.rowMode === 'array'
            ? values
            : Object.fromEntries(values.map((value, index) => [`c${index}`, value])),
        ];
  return { command: 'SELECT', rowCount: rows.length, rows, fields: [] };
}

function resultFor(query: QueryRecord) {
  const text = query.text;
  const normalized = text.toLowerCase();
  if (normalized.startsWith('begin')) {
    return { command: 'BEGIN', rowCount: 0, rows: [], fields: [] };
  }
  if (text === 'COMMIT') {
    return { command: 'COMMIT', rowCount: 0, rows: [], fields: [] };
  }
  if (text === 'ROLLBACK') {
    return { command: 'ROLLBACK', rowCount: 0, rows: [], fields: [] };
  }
  if (normalized.includes('"authorization_codes"') && normalized.includes('"accounts"')) {
    if (bindingRow === null) return rowResult(query, []);
    return rowResult(query, [
      bindingRow.accountId,
      bindingRow.orgId,
      bindingRow.scopes,
      bindingRow.ssoConnectionId,
      bindingRow.primaryEmail,
      bindingRow.serviceAccountId ?? null,
      null,
      null,
    ]);
  }
  if (normalized.includes('"third_party_refresh_tokens"')) {
    if (bindingRow === null) return rowResult(query, []);
    return rowResult(query, [
      bindingRow.accountId,
      bindingRow.orgId,
      bindingRow.scopes,
      bindingRow.ssoConnectionId,
      bindingRow.primaryEmail,
      bindingRow.serviceAccountId ?? null,
      null,
      null,
    ]);
  }
  if (normalized.includes('"third_party_grant_families"') && normalized.includes('"accounts"')) {
    if (bindingRow === null) return rowResult(query, []);
    return rowResult(query, [
      bindingRow.accountId,
      bindingRow.orgId,
      bindingRow.scopes,
      bindingRow.ssoConnectionId,
      bindingRow.primaryEmail,
      null,
      null,
    ]);
  }
  if (normalized.includes('"refresh_grants"') && normalized.includes('"accounts"')) {
    if (bindingRow === null) return rowResult(query, []);
    return rowResult(query, [
      bindingRow.accountId,
      bindingRow.orgId,
      bindingRow.scopes,
      bindingRow.ssoConnectionId,
      bindingRow.primaryEmail,
      null,
      null,
    ]);
  }
  if (normalized.includes('"browser_sessions"')) {
    return browserSessionRow === null
      ? rowResult(query, [])
      : rowResult(query, [browserSessionRow.connection, browserSessionRow.organization]);
  }
  return rowResult(query, []);
}

function orgListOk(ssoEnforcement: 'off' | 'optional' | 'required' = 'off') {
  return {
    outcome: 'ok' as const,
    organizations: [{ id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement }],
  };
}

function ssoOk() {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['example.test'],
    enforcement: 'required' as const,
  };
}

function activeRecorder() {
  const samples: number[] = [];
  const record = () => {
    samples.push(activeClients.size);
  };
  return { samples, record };
}

function collector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

type AccessMode = 'standalone' | 'session';

type Harness = {
  access: GrantsAccess;
  scope: <Result>(work: () => Promise<Result>) => Promise<Result>;
  promises: Promise<unknown>[];
};

function harnessFor(mode: AccessMode, ports: AuthorityPorts): Harness {
  const { context, promises } = collector();
  if (mode === 'standalone') {
    const access = grantsAccess(CONNECTION_STRING, context, ports);
    return { access, scope: <Result>(work: () => Promise<Result>) => work(), promises };
  }
  const session = createIdentityStoreSession(CONNECTION_STRING, context);
  const access = grantsAccess(CONNECTION_STRING, context, ports, {}, session);
  return {
    access,
    scope: <Result>(work: () => Promise<Result>) => session.scope(work),
    promises,
  };
}

const PROOF: DpopProof = {
  jkt: new Uint8Array(32).fill(7),
  jti: 'proof-jti-1',
  iat: 1_800_000_000,
};

function issueInput(overrides: Partial<IssueCodeInput> = {}): IssueCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    client: { kind: 'confidential_web', clientId: 'kilo-web' },
    accountId: ACCOUNT_ID,
    browserSessionId: SESSION_ID,
    redirectUri: 'https://app.example.com/oauth/callback',
    audiences: ['https://api.example.com'],
    scopes: [],
    orgId: ORG_ID,
    codeChallenge: 'code-challenge',
    authTime: new Date('2026-12-20T00:00:00.000Z'),
    amr: ['sso'],
    serviceAccountId: null,
    ...overrides,
  };
}

function exchangeCodeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: 'code-challenge',
    binding: {
      kind: 'first_party',
      proof: PROOF,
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
    refreshTokenHash: new Uint8Array(32).fill(2),
    scopes: null,
    resources: null,
  };
}

function firstPartyRefreshInput(
  overrides: Partial<FirstPartyRefreshInput> = {}
): FirstPartyRefreshInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(1),
    grantId: GRANT_ID,
    clientId: 'kilo-cli',
    proof: PROOF,
    requestedOrgId: null,
    scopes: null,
    resources: null,
    ...overrides,
  };
}

function thirdPartyRefreshInput(): ThirdPartyRefreshInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(1),
    clientId: 'third-party-client',
    newTokenHash: new Uint8Array(32).fill(2),
    scopes: null,
    resources: null,
  };
}

function introspectInput(): IntrospectInput {
  return {
    tokenHash: new Uint8Array(32).fill(1),
    clientId: 'kilo-cli',
    proof: PROOF,
  };
}

function delegatedExchangeInput(
  overrides: Partial<DelegatedExchangeInput> = {}
): DelegatedExchangeInput {
  return {
    environment: 'development',
    clientKind: 'first_party',
    accountId: ACCOUNT_ID,
    clientId: 'kilo-cli',
    grantId: GRANT_ID,
    orgId: ORG_ID,
    subjectScope: 'kilo-api:profile.read',
    subjectIssuedAt: new Date('2026-12-20T00:00:00.000Z'),
    subjectTokenId: 'token-id-1',
    subjectKid: 'kid-1',
    scope: 'kilo-api:profile.read',
    actor: 'test-actor',
    lifetimeSeconds: 60,
    ...overrides,
  };
}

function homeWidgetInput(
  overrides: Partial<HomeWidgetExchangeInput> = {}
): HomeWidgetExchangeInput {
  return {
    environment: 'development',
    parentTokenHash: new Uint8Array(32).fill(1),
    parentGrantId: GRANT_ID,
    clientId: 'kilo-mobile',
    proof: PROOF,
    widgetGrantId: WIDGET_GRANT_ID,
    widgetTokenHash: new Uint8Array(32).fill(2),
    scope: 'kilo-api:home-widget.use',
    orgId: null,
    ...overrides,
  };
}

type WorkVariant = 'org' | 'personal' | 'missing';

function grantWork(
  method: MethodName,
  variant: WorkVariant
): (grants: GrantStore) => Promise<unknown> {
  const authorityOrgId = variant === 'org' ? ORG_ID : null;
  switch (method) {
    case 'issueCode':
      return grants =>
        grants.issueCode(
          issueInput({
            orgId: authorityOrgId,
            browserSessionId: variant === 'missing' ? null : SESSION_ID,
          })
        );
    case 'exchangeCode':
      return grants => grants.exchangeCode(exchangeCodeInput());
    case 'refreshFirstParty':
      return grants => grants.refreshFirstParty(firstPartyRefreshInput());
    case 'refreshThirdParty':
      return grants => grants.refreshThirdParty(thirdPartyRefreshInput());
    case 'introspect':
      return grants => grants.introspect(introspectInput());
    case 'exchangeDelegated':
      return grants => grants.exchangeDelegated(delegatedExchangeInput({ orgId: authorityOrgId }));
    case 'exchangeHomeWidget':
      return grants => grants.exchangeHomeWidget(homeWidgetInput());
    default:
      throw new Error(`unexpected grant method ${method}`);
  }
}

const personalBinding: BindingRow = {
  accountId: ACCOUNT_ID,
  orgId: null,
  scopes: [],
  ssoConnectionId: null,
  primaryEmail: null,
  serviceAccountId: null,
};

function noHttpCases(): {
  name: string;
  setup: () => void;
  run: (grants: GrantStore) => Promise<unknown>;
  expectedOutcome: string;
  expectedQueries: number;
}[] {
  const cases = METHODS.map(method => ({
    name: `${method} (personal grant)`,
    setup: () => {
      bindingRow = personalBinding;
      browserSessionRow = { connection: null, organization: null };
    },
    run: grantWork(method, 'personal'),
    expectedOutcome: EXPECTED_OUTCOME[method],
    expectedQueries: 3,
  }));
  for (const method of METHODS) {
    if (method === 'issueCode') continue;
    cases.push({
      name: `${method} (missing binding)`,
      setup: () => {
        bindingRow = null;
        browserSessionRow = null;
      },
      run: grantWork(method, 'missing'),
      expectedOutcome: method === 'exchangeCode' ? 'invalid_grant' : EXPECTED_OUTCOME[method],
      expectedQueries: method === 'exchangeCode' ? 1 : 3,
    });
  }
  cases.push({
    name: 'issueCode (personal grant without a browser session)',
    setup: () => {
      bindingRow = null;
      browserSessionRow = null;
    },
    run: grants => grants.issueCode(issueInput({ orgId: null, browserSessionId: null })),
    expectedOutcome: 'issued',
    expectedQueries: 2,
  });
  cases.push({
    name: 'refreshFirstParty (missing binding with requested organization)',
    setup: () => {
      bindingRow = null;
      browserSessionRow = null;
    },
    run: grants => grants.refreshFirstParty(firstPartyRefreshInput({ requestedOrgId: ORG_ID })),
    expectedOutcome: 'issued',
    expectedQueries: 3,
  });
  cases.push({
    name: 'exchangeHomeWidget (missing parent with named organization)',
    setup: () => {
      bindingRow = null;
      browserSessionRow = null;
    },
    run: grants => grants.exchangeHomeWidget(homeWidgetInput({ orgId: ORG_ID })),
    expectedOutcome: 'issued',
    expectedQueries: 3,
  });
  cases.push({
    name: 'exchangeDelegated (third-party family grant)',
    setup: () => {
      bindingRow = personalBinding;
      browserSessionRow = null;
    },
    run: grants =>
      grants.exchangeDelegated(delegatedExchangeInput({ clientKind: 'third_party', orgId: null })),
    expectedOutcome: 'issued',
    expectedQueries: 3,
  });
  return cases;
}

beforeEach(() => {
  resetRequiredSsoHints();
  resetObservePersonalDomainSsoCache();
  activeClients = new Set();
  connectedIds = [];
  useCounts = new Map();
  queries = [];
  nextClientId = 0;
  commitDelay = undefined;
  bindingRow = {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    scopes: [],
    ssoConnectionId: CONNECTION,
    primaryEmail: TEST_EMAIL,
    serviceAccountId: null,
  };
  browserSessionRow = { connection: CONNECTION, organization: WORKOS_ORG };

  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    connectedIds.push(id);
    activeClients.add(id);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    if (id !== undefined) activeClients.delete(id);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const query = queryParts(arg, values);
    const id = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    queries.push(query);
    useCounts.set(id, (useCounts.get(id) ?? 0) + 1);
    const result = resultFor(query);
    if (query.text === 'COMMIT' && commitDelay !== undefined) {
      return Promise.resolve()
        .then(() => commitDelay?.(query))
        .then(() => result);
    }
    return Promise.resolve(result);
  } as never);
});

afterEach(() => {
  resetRequiredSsoHints();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('grant store connection lifecycle', () => {
  const lifecycleCases = METHODS.flatMap(method =>
    (['standalone', 'session'] as const).map(mode => ({ method, mode }))
  );

  it.each(lifecycleCases)(
    'releases the held Postgres client before outbound authority lookups in $method ($mode)',
    async ({ method, mode }) => {
      const { samples, record } = activeRecorder();
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk('required');
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const harness = harnessFor(mode, { orgs, sso });
      const result = await harness.scope(() => harness.access(grantWork(method, 'org')));
      await Promise.all(harness.promises);

      expect(result).toMatchObject({ outcome: EXPECTED_OUTCOME[method] });
      expect(orgs).toHaveBeenCalled();
      expect(sso).toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    }
  );

  describe('injected authority faults', () => {
    type FaultKind = '429' | '502' | 'crash';

    const seededCases = (() => {
      const random = seededRandom(FAULT_SEED);
      return METHODS.flatMap(method =>
        (['standalone', 'session'] as const).flatMap(mode =>
          (['429', '502', 'crash'] as const).map(fault => ({
            method,
            mode,
            fault,
            order: random(),
          }))
        )
      )
        .sort((left, right) => left.order - right.order)
        .map(item => ({ method: item.method, mode: item.mode, fault: item.fault }));
    })();

    function faultPorts(fault: FaultKind, record: () => void): AuthorityPorts {
      switch (fault) {
        case '429':
          return {
            orgs: vi.fn<OrgsDirectory>(async () => {
              record();
              return { outcome: 'retry' as const };
            }),
            sso: vi.fn<SsoAuthority>(async () => {
              record();
              return ssoOk();
            }),
          };
        case '502':
          return {
            orgs: vi.fn<OrgsDirectory>(async () => {
              record();
              return orgListOk('required');
            }),
            sso: vi.fn<SsoAuthority>(async () => {
              record();
              return { outcome: 'retry' as const };
            }),
          };
        case 'crash':
          return {
            orgs: vi.fn<OrgsDirectory>(async () => {
              record();
              throw new Error('injected authority crash');
            }),
            sso: vi.fn<SsoAuthority>(async () => {
              record();
              return ssoOk();
            }),
          };
        default:
          throw new Error(`unexpected authority fault ${fault}`);
      }
    }

    it.each(seededCases)(
      'keeps zero Postgres clients active during injected $fault in $method ($mode)',
      async ({ method, mode, fault }) => {
        const { samples, record } = activeRecorder();
        const harness = harnessFor(mode, faultPorts(fault, record));
        const settled = await harness
          .scope(() => harness.access(grantWork(method, 'org')))
          .then(
            value => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error })
          );
        await Promise.all(harness.promises);

        if (fault === 'crash') {
          expect(settled.ok).toBe(false);
          if (!settled.ok) expect(settled.error).toBeInstanceOf(Error);
          expect(connectedIds).toEqual([1]);
        } else {
          expect(settled.ok).toBe(true);
          if (settled.ok) {
            expect(settled.value).toMatchObject({ outcome: EXPECTED_OUTCOME[method] });
          }
          expect(connectedIds).toEqual([1, 2]);
        }
        expect(samples.length).toBeGreaterThan(0);
        expect(Math.max(...samples)).toBe(0);
        expect(activeClients.size).toBe(0);
      }
    );

    it.each(
      METHODS.flatMap(method =>
        (['standalone', 'session'] as const).map(mode => ({ method, mode }))
      )
    )(
      'keeps zero Postgres clients active while outbound authority stalls in $method ($mode)',
      async ({ method, mode }) => {
        const { samples, record } = activeRecorder();
        const started = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<never>();
        const ports: AuthorityPorts = {
          orgs: vi.fn<OrgsDirectory>(async () => {
            record();
            started.resolve();
            return gate.promise;
          }),
          sso: vi.fn<SsoAuthority>(async () => {
            record();
            return ssoOk();
          }),
        };
        const harness = harnessFor(mode, ports);
        const pending = harness
          .scope(() => harness.access(grantWork(method, 'org')))
          .then(
            value => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error })
          );

        await started.promise;
        const activeDuringStall = activeClients.size;
        const stalledSamples = [...samples];
        gate.reject(new Error('injected authority timeout'));
        const settled = await pending;
        await Promise.all(harness.promises);

        expect(stalledSamples.length).toBeGreaterThan(0);
        expect(activeDuringStall).toBe(0);
        expect(Math.max(...samples)).toBe(0);
        expect(settled.ok).toBe(false);
        expect(connectedIds).toEqual([1]);
        expect(activeClients.size).toBe(0);
      }
    );

    it('keeps zero Postgres clients active for concurrent outbound authority RPCs standalone', async () => {
      const { samples, record } = activeRecorder();
      bindingRow = { ...bindingRow!, ssoConnectionId: null, primaryEmail: null };
      let arrived = 0;
      const barrier = Promise.withResolvers<void>();
      const orgs = vi.fn<OrgsDirectory>(async () => {
        arrived++;
        if (arrived === 2) barrier.resolve();
        await barrier.promise;
        record();
        await Promise.resolve();
        return orgListOk('required');
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        await Promise.resolve();
        return ssoOk();
      });
      const { context, promises } = collector();
      const access = grantsAccess(CONNECTION_STRING, context, { orgs, sso });
      const results = await Promise.all([
        access(grantWork('exchangeCode', 'org')),
        access(grantWork('exchangeCode', 'org')),
      ]);
      await Promise.all(promises);

      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result).toMatchObject({ outcome: 'issued' });
      }
      expect(samples.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toHaveLength(4);
      expect(activeClients.size).toBe(0);
    });

    it('keeps zero Postgres clients active for concurrent outbound authority RPCs in a shared session', async () => {
      const { samples, record } = activeRecorder();
      bindingRow = { ...bindingRow!, ssoConnectionId: null, primaryEmail: null };
      let arrived = 0;
      const barrier = Promise.withResolvers<void>();
      const orgs = vi.fn<OrgsDirectory>(async () => {
        arrived++;
        if (arrived === 2) barrier.resolve();
        await barrier.promise;
        record();
        await Promise.resolve();
        return orgListOk('required');
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        await Promise.resolve();
        return ssoOk();
      });
      const { context, promises } = collector();
      const session = createIdentityStoreSession(CONNECTION_STRING, context);
      const access = grantsAccess(CONNECTION_STRING, context, { orgs, sso }, {}, session);
      const results = await session.scope(() =>
        Promise.all([
          access(grantWork('exchangeCode', 'org')),
          access(grantWork('exchangeCode', 'org')),
        ])
      );
      await Promise.all(promises);

      expect(results).toHaveLength(2);
      for (const result of results) {
        expect(result).toMatchObject({ outcome: 'issued' });
      }
      expect(samples.length).toBeGreaterThanOrEqual(2);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds.length).toBeGreaterThanOrEqual(2);
      expect(activeClients.size).toBe(0);
    });
  });

  describe('personal authority lookups', () => {
    const personalSsoCases = METHODS.filter(method => method !== 'issueCode').flatMap(method =>
      (['connection', 'primary email'] as const).map(source => ({ method, source }))
    );

    it.each(personalSsoCases)(
      'releases the held Postgres client before personal SSO lookups in $method ($source)',
      async ({ method, source }) => {
        const { samples, record } = activeRecorder();
        bindingRow =
          source === 'connection'
            ? { ...personalBinding, ssoConnectionId: CONNECTION }
            : { ...personalBinding, primaryEmail: TEST_EMAIL };
        const orgs = vi.fn<OrgsDirectory>(async () => {
          record();
          return orgListOk();
        });
        const sso = vi.fn<SsoAuthority>(async () => {
          record();
          return ssoOk();
        });
        const harness = harnessFor('standalone', { orgs, sso });
        const result = await harness.scope(() => harness.access(grantWork(method, 'personal')));
        await Promise.all(harness.promises);

        expect(result).toMatchObject({ outcome: EXPECTED_OUTCOME[method] });
        expect(orgs).not.toHaveBeenCalled();
        expect(sso).toHaveBeenCalled();
        expect(samples.length).toBeGreaterThan(0);
        expect(Math.max(...samples)).toBe(0);
        expect(connectedIds).toEqual(source === 'connection' ? [1, 2] : [1]);
        expect(activeClients.size).toBe(0);
      }
    );

    it('releases before outbound SSO for a personal issueCode with an approving browser session', async () => {
      const { samples, record } = activeRecorder();
      bindingRow = personalBinding;
      browserSessionRow = { connection: CONNECTION, organization: WORKOS_ORG };
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk();
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const harness = harnessFor('standalone', { orgs, sso });
      const result = await harness.scope(() => harness.access(grantWork('issueCode', 'personal')));
      await Promise.all(harness.promises);

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });

    it('releases before outbound authority for a personal refresh naming an organization', async () => {
      const { samples, record } = activeRecorder();
      bindingRow = personalBinding;
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk();
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const harness = harnessFor('standalone', { orgs, sso });
      const result = await harness.scope(() =>
        harness.access(grants =>
          grants.refreshFirstParty(firstPartyRefreshInput({ requestedOrgId: ORG_ID }))
        )
      );
      await Promise.all(harness.promises);

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(orgs).toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });

    it('releases before outbound authority for a personal home-widget exchange naming an organization', async () => {
      const { samples, record } = activeRecorder();
      bindingRow = personalBinding;
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk();
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const harness = harnessFor('standalone', { orgs, sso });
      const result = await harness.scope(() =>
        harness.access(grants => grants.exchangeHomeWidget(homeWidgetInput({ orgId: ORG_ID })))
      );
      await Promise.all(harness.promises);

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(orgs).toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });
  });

  describe('operation deadline isolation', () => {
    it('completes the transaction after sequential authority lookups exceed one operation deadline', async () => {
      vi.useFakeTimers();
      const { samples, record } = activeRecorder();
      bindingRow = { ...bindingRow!, ssoConnectionId: null };
      const orgs = vi.fn<OrgsDirectory>(
        () =>
          new Promise(resolve => {
            record();
            setTimeout(() => resolve(orgListOk('required')), 8_000);
          })
      );
      const sso = vi.fn<SsoAuthority>(
        () =>
          new Promise(resolve => {
            record();
            setTimeout(() => resolve(ssoOk()), 8_000);
          })
      );
      const { context, promises } = collector();
      const access = grantsAccess(CONNECTION_STRING, context, { orgs, sso });
      const pending = access(grantWork('introspect', 'org')).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );

      await vi.advanceTimersByTimeAsync(8_000);
      expect(orgs).toHaveBeenCalledTimes(1);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(Math.max(...samples)).toBe(0);
      await vi.advanceTimersByTimeAsync(8_000);
      await Promise.all(promises);
      const settled = await pending;

      expect(settled).toEqual({
        ok: true,
        value: expect.objectContaining({ outcome: 'active' }),
      });
      expect(queries.some(query => query.text === 'COMMIT')).toBe(true);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });

    it('gives the final transaction a fresh deadline after outbound work finishes near the shared deadline', async () => {
      vi.useFakeTimers();
      const { samples, record } = activeRecorder();
      bindingRow = { ...bindingRow!, ssoConnectionId: null };
      const orgs = vi.fn<OrgsDirectory>(
        () =>
          new Promise(resolve => {
            record();
            setTimeout(() => resolve(orgListOk('required')), 8_000);
          })
      );
      const sso = vi.fn<SsoAuthority>(
        () =>
          new Promise(resolve => {
            record();
            setTimeout(() => resolve(ssoOk()), OPERATION_DEADLINE_MS - 8_000 - 100);
          })
      );
      commitDelay = async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 200));
      };
      const { context, promises } = collector();
      const access = grantsAccess(CONNECTION_STRING, context, { orgs, sso });
      const pending = access(grantWork('introspect', 'org')).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );

      await vi.advanceTimersByTimeAsync(8_000);
      expect(orgs).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(OPERATION_DEADLINE_MS - 8_000 - 100);
      expect(sso).toHaveBeenCalledTimes(1);
      expect(Math.max(...samples)).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all(promises);
      const settled = await pending;

      expect(settled).toEqual({
        ok: true,
        value: expect.objectContaining({ outcome: 'active' }),
      });
      expect(queries.some(query => query.text === 'COMMIT')).toBe(true);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });
  });

  describe('paths without outbound authority lookups', () => {
    it.each(noHttpCases())(
      'reuses the single held client without reconnecting for $name',
      async ({ setup, run, expectedOutcome, expectedQueries }) => {
        setup();
        const orgs = vi.fn<OrgsDirectory>();
        const sso = vi.fn<SsoAuthority>();
        const harness = harnessFor('standalone', { orgs, sso });
        const result = await harness.scope(() => harness.access(run));
        await Promise.all(harness.promises);

        expect(result).toMatchObject({ outcome: expectedOutcome });
        expect(orgs).not.toHaveBeenCalled();
        expect(sso).not.toHaveBeenCalled();
        expect(connectedIds).toEqual([1]);
        expect(queries).toHaveLength(expectedQueries);
        expect(useCounts.get(1)).toBe(expectedQueries);
        expect(activeClients.size).toBe(0);
      }
    );

    it('reuses the supplied session held client without reconnecting for a no-HTTP path', async () => {
      bindingRow = personalBinding;
      browserSessionRow = { connection: null, organization: null };
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { context, promises } = collector();
      const session = createIdentityStoreSession(CONNECTION_STRING, context);
      const access = grantsAccess(CONNECTION_STRING, context, { orgs, sso }, {}, session);
      const result = await session.scope(async () => {
        await session.access(async () => 'probe');
        return access(grantWork('introspect', 'personal'));
      });
      await Promise.all(promises);

      expect(result).toMatchObject({ outcome: 'active' });
      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(connectedIds).toEqual([1]);
      expect(useCounts.get(1)).toBe(3);
      expect(activeClients.size).toBe(0);
    });

    it('releases before outbound authority for a third-party delegated exchange', async () => {
      const { samples, record } = activeRecorder();
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk('required');
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const harness = harnessFor('standalone', { orgs, sso });
      const result = await harness.scope(() =>
        harness.access(grants =>
          grants.exchangeDelegated(
            delegatedExchangeInput({ clientKind: 'third_party', orgId: ORG_ID })
          )
        )
      );
      await Promise.all(harness.promises);

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(
        queries.some(query => query.text.toLowerCase().includes('"third_party_grant_families"'))
      ).toBe(true);
      expect(queries.some(query => query.text.toLowerCase().includes('"refresh_grants"'))).toBe(
        false
      );
      expect(orgs).toHaveBeenCalled();
      expect(sso).toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    });

    it('never releases for a no-HTTP path and accepts the optional release callback', async () => {
      const release = vi.fn();
      const { db } = database(query => {
        if (query.text.toLowerCase().includes('"refresh_grants"')) {
          return [[ACCOUNT_ID, null, [], null, null]];
        }
        return [];
      });
      const store: GrantStoreConnection = {
        drizzle: <Result>(work: (inner: UtsDb) => PromiseLike<Result>) => Promise.resolve(work(db)),
        transaction: <Result>(work: (inner: UtsDb) => PromiseLike<Result>) =>
          Promise.resolve(work(db)),
      };
      const ports = { orgs: vi.fn(), sso: vi.fn() } as unknown as AuthorityPorts;

      const grants = identityStoreGrants(store, ports, {}, release);
      await expect(grants.refreshFirstParty(firstPartyRefreshInput())).resolves.toMatchObject({
        outcome: 'issued',
      });
      expect(release).not.toHaveBeenCalled();
      expect(ports.orgs).not.toHaveBeenCalled();
      expect(ports.sso).not.toHaveBeenCalled();

      const withoutRelease = identityStoreGrants(store, ports);
      await expect(withoutRelease.introspect(introspectInput())).resolves.toMatchObject({
        outcome: 'active',
      });
      expect(ports.orgs).not.toHaveBeenCalled();
      expect(ports.sso).not.toHaveBeenCalled();
    });

    it('reads the browser session before releasing and starting outbound SSO in issueCode', async () => {
      const events: string[] = [];
      const release = vi.fn(() => {
        events.push('release');
      });
      const { db, queries: dbQueries } = database(() => {
        events.push('query');
        return [[CONNECTION, WORKOS_ORG]];
      });
      const store: GrantStoreConnection = {
        drizzle: <Result>(work: (inner: UtsDb) => PromiseLike<Result>) => {
          events.push('drizzle');
          return Promise.resolve(work(db));
        },
        transaction: <Result>(work: (inner: UtsDb) => PromiseLike<Result>) => {
          events.push('transaction');
          return Promise.resolve(work(db));
        },
      };
      const orgs = vi.fn<OrgsDirectory>(async () => {
        events.push('orgs');
        return orgListOk('off');
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        events.push('sso');
        return ssoOk();
      });
      const grants = identityStoreGrants(store, { orgs, sso }, {}, release);

      await expect(
        grants.issueCode(issueInput({ orgId: ORG_ID, browserSessionId: SESSION_ID }))
      ).resolves.toMatchObject({ outcome: 'issued' });

      expect(dbQueries).toHaveLength(1);
      expect(dbQueries[0]?.text.toLowerCase()).toContain('"browser_sessions"');
      expect(events.slice(0, 3)).toEqual(['drizzle', 'query', 'release']);
      expect(events.indexOf('orgs')).toBeGreaterThan(2);
      expect(events.indexOf('sso')).toBeGreaterThan(2);
      expect(events.indexOf('transaction')).toBeGreaterThan(events.indexOf('sso'));
    });
  });
});
