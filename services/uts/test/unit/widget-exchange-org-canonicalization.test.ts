import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_ENDPOINTS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import {
  identityStoreGrants,
  type GrantStoreConnection,
  type HomeWidgetExchangeInput,
  type HomeWidgetExchangeResult,
} from '../../src/grants/store';
import { exchangeWidget } from '../../src/grants/widget';
import { handleHomeWidgetExchange } from '../../src/home-widget/exchange';
import { paramsOf } from '../../src/oauth/params';
import type { OrgAuthorityAnswer, AuthorityPorts } from '../../src/sso-authority/ports';
import { firstPartyRefreshToken, randomCredential } from '../../src/token/credentials';
import type * as AuthorityLocks from '../../src/subjects/authority-locks';
import type * as RefreshQueries from '../../src/grants/refresh-queries';
import type * as Proof from '../../src/oauth/proof';
import type * as SelectedSso from '../../src/subjects/selected-sso';

const mocks = vi.hoisted(() => ({
  readFirstPartyRefresh: vi.fn(),
  consumeProof: vi.fn(),
  lockAccount: vi.fn(),
  assertAuthorityFence: vi.fn(),
  firstPartyProof: vi.fn(),
}));

vi.mock('../../src/grants/refresh-queries', async importOriginal => {
  const actual = await importOriginal<typeof RefreshQueries>();
  return {
    ...actual,
    readFirstPartyRefresh: mocks.readFirstPartyRefresh,
    consumeProof: mocks.consumeProof,
  };
});

vi.mock('../../src/subjects/authority-locks', async importOriginal => {
  const actual = await importOriginal<typeof AuthorityLocks>();
  return { ...actual, lockAccount: mocks.lockAccount };
});

vi.mock('../../src/subjects/selected-sso', async importOriginal => {
  const actual = await importOriginal<typeof SelectedSso>();
  return { ...actual, assertAuthorityFence: mocks.assertAuthorityFence };
});

vi.mock('../../src/oauth/proof', async importOriginal => {
  const actual = await importOriginal<typeof Proof>();
  return { ...actual, firstPartyProof: mocks.firstPartyProof };
});

const ORG_ID = '00000000-0000-4000-8000-000000000abc';
const OTHER_ORG_ID = '00000000-0000-4000-8000-000000000def';
const PARENT_GRANT_ID = '00000000-0000-4000-8000-000000000001';
const WIDGET_GRANT_ID = '00000000-0000-4000-8000-000000000002';
const ACCOUNT_ID = '00000000-0000-4000-8000-000000000003';
const SESSION_ID = '00000000-0000-4000-8000-000000000004';
const WIDGET_TOKEN_ID = '00000000-0000-4000-8000-000000000005';
const JKT = Buffer.alloc(32, 5);
const dialect = new PgDialect();

type Statement = { text: string; params: readonly unknown[] };

function fakeExchangeDatabase(options: { locatedOrgId: string | null }) {
  const statements: Statement[] = [];

  const db = {
    select(fields?: Record<string, unknown>) {
      const keys = fields === undefined ? [] : Object.keys(fields);
      const builder = {
        from() {
          return builder;
        },
        where() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          let rows: unknown[];
          if (keys.includes('accountId') && keys.includes('scopes')) {
            rows = [
              {
                accountId: ACCOUNT_ID,
                orgId: options.locatedOrgId,
                scopes: [KILO_API_HOME_WIDGET_SCOPE],
              },
            ];
          } else if (keys.includes('count')) {
            rows = [{ count: 0, retryAfterSeconds: 1 }];
          } else {
            throw new Error(`Unexpected select: ${keys.join(',')}`);
          }
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async execute(query: unknown) {
      const { sql: text, params } = dialect.sqlToQuery(query as never);
      statements.push({ text, params });
      if (/^\s*update\s+"uts"\."refresh_grants"/i.test(text)) return { rows: [] };
      if (/^\s*insert\s+into\s+"uts"\."refresh_grants"/i.test(text)) {
        return { rows: [{ revision: '7' }] };
      }
      if (/^\s*insert\s+into\s+"uts"\."audit_events"/i.test(text)) return { rows: [] };
      if (/^\s*insert\s+into\s+"uts"\."revocations"/i.test(text)) return { rows: [] };
      throw new Error(`Unexpected execute: ${text}`);
    },
  };

  return { db: db as unknown as UtsDb, statements };
}

const parentRow = (orgId: string | null) => ({
  id: PARENT_GRANT_ID,
  accountId: ACCOUNT_ID,
  deviceSessionId: SESSION_ID,
  clientId: 'kilo-mobile',
  clientClass: 'mobile',
  parentId: null,
  idleExpiresAt: '2030-01-01T00:00:00.000Z',
  jkt: JKT,
  scopes: [KILO_API_HOME_WIDGET_SCOPE],
  orgId,
  selectedSsoConnection: null,
  selectedSsoOrganization: null,
  selectedSsoActivation: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2031-01-01T00:00:00.000Z',
  authTime: '2026-01-01T00:00:00.000Z',
  amr: ['passkey'],
  ssoOrganizationId: null,
  grantLive: true,
  accountActive: true,
  accountHeld: false,
});

const input = (overrides: Partial<HomeWidgetExchangeInput> = {}): HomeWidgetExchangeInput => ({
  environment: 'development',
  parentTokenHash: new Uint8Array(32).fill(1),
  parentGrantId: PARENT_GRANT_ID,
  clientId: 'kilo-mobile',
  proof: { jkt: JKT, jti: 'jti-1', iat: 1_700_000_000 },
  widgetGrantId: WIDGET_GRANT_ID,
  widgetTokenHash: new Uint8Array(32).fill(2),
  scope: KILO_API_HOME_WIDGET_SCOPE,
  orgId: null,
  ...overrides,
});

const memberAuthority = (): OrgAuthorityAnswer => ({
  kind: 'member',
  organization: {
    id: ORG_ID,
    name: 'Example Org',
    role: 'member',
    ssoEnforcement: 'off',
  },
  sso: { kind: 'not_checked' },
});

const auditEvents = (statement: Statement) =>
  statement.params
    .filter(
      (param): param is string => typeof param === 'string' && param.startsWith('{"specversion"')
    )
    .map(
      param => JSON.parse(param) as { type: string; data: { attributes: Record<string, unknown> } }
    );

const insertWidget = (statements: Statement[]): Statement => {
  const statement = statements.find(entry =>
    /^\s*insert\s+into\s+"uts"\."refresh_grants"/i.test(entry.text)
  );
  if (statement === undefined) throw new Error('missing widget insert');
  return statement;
};

const createdAuditOrg = (statements: Statement[]): unknown => {
  const audit = statements.find(entry =>
    /^\s*insert\s+into\s+"uts"\."audit_events"/i.test(entry.text)
  );
  if (audit === undefined) throw new Error('missing audit insert');
  const created = auditEvents(audit).find(event => event.type === 'ai.kilo.uts.grant.created');
  if (created === undefined) throw new Error('missing grant created audit');
  return created.data.attributes.org;
};

beforeEach(() => {
  mocks.readFirstPartyRefresh.mockReset().mockResolvedValue(parentRow(null));
  mocks.consumeProof.mockReset().mockResolvedValue(true);
  mocks.lockAccount.mockReset().mockResolvedValue(undefined);
  mocks.assertAuthorityFence.mockReset().mockResolvedValue(undefined);
  mocks.firstPartyProof.mockReset();
});

describe('home-widget exchange organization canonicalization', () => {
  it.each([ORG_ID.toUpperCase(), '00000000-0000-4000-8000-000000000AbC'])(
    'canonicalizes a personal parent requested organization %s',
    async requestedOrg => {
      const { db, statements } = fakeExchangeDatabase({ locatedOrgId: null });

      const result = await exchangeWidget(db, input({ orgId: requestedOrg }), memberAuthority());

      expect(result).toMatchObject({ outcome: 'issued', orgId: ORG_ID });
      expect(insertWidget(statements).params).toContain(ORG_ID);
      expect(insertWidget(statements).params).not.toContain(requestedOrg);
      expect(createdAuditOrg(statements)).toBe(ORG_ID);
    }
  );

  it.each([ORG_ID.toUpperCase(), '00000000-0000-4000-8000-000000000AbC'])(
    'accepts an organization-bound parent with a case variant %s',
    async requestedOrg => {
      const { db, statements } = fakeExchangeDatabase({ locatedOrgId: ORG_ID });
      mocks.readFirstPartyRefresh.mockResolvedValue(parentRow(ORG_ID));

      const result = await exchangeWidget(db, input({ orgId: requestedOrg }), memberAuthority());

      expect(result).toMatchObject({ outcome: 'issued', orgId: ORG_ID });
      expect(insertWidget(statements).params).toContain(ORG_ID);
      expect(createdAuditOrg(statements)).toBe(ORG_ID);
    }
  );

  it('refuses a distinct requested organization case-insensitively', async () => {
    const { db } = fakeExchangeDatabase({ locatedOrgId: ORG_ID });
    mocks.readFirstPartyRefresh.mockResolvedValue(parentRow(ORG_ID));

    const result = await exchangeWidget(
      db,
      input({ orgId: OTHER_ORG_ID.toUpperCase() }),
      memberAuthority()
    );

    expect(result).toEqual({ outcome: 'org_denied' });
  });

  it('keeps a personal widget exchange without an organization unbound', async () => {
    const { db, statements } = fakeExchangeDatabase({ locatedOrgId: null });

    const result = await exchangeWidget(db, input(), null);

    expect(result).toMatchObject({ outcome: 'issued', orgId: null });
    expect(createdAuditOrg(statements)).toBeUndefined();
  });

  it('canonicalizes the requested organization before the store authority lookups', async () => {
    const { db: exchangeDb } = fakeExchangeDatabase({ locatedOrgId: null });
    const connectionDb = {
      select() {
        const builder = {
          from() {
            return builder;
          },
          innerJoin() {
            return builder;
          },
          where() {
            return Promise.resolve([
              {
                accountId: ACCOUNT_ID,
                orgId: null,
                scopes: [KILO_API_HOME_WIDGET_SCOPE],
                ssoConnectionId: null,
                primaryEmail: null,
              },
            ]);
          },
        };
        return builder;
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => unknown) => work(connectionDb),
      transaction: async (work: (db: UtsDb) => Promise<unknown>) => work(exchangeDb),
    } as unknown as GrantStoreConnection;
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        {
          id: ORG_ID,
          name: 'Example Org',
          role: 'member' as const,
          ssoEnforcement: 'off' as const,
        },
      ],
    }));
    const sso = vi.fn(async () => ({ outcome: 'absent' as const }));
    const grants = identityStoreGrants(store, { orgs, sso } as unknown as AuthorityPorts);

    const result = await grants.exchangeHomeWidget(input({ orgId: ORG_ID.toUpperCase() }));

    expect(result).toMatchObject({ outcome: 'issued', orgId: ORG_ID });
    expect(orgs).toHaveBeenCalledWith({
      appUserId: ACCOUNT_ID,
      appOrganizationId: ORG_ID,
    });
    expect(sso).not.toHaveBeenCalled();
  });

  it('requires live SSO authority when the parent grant carries the proof-carrying scope', async () => {
    const { db: exchangeDb } = fakeExchangeDatabase({ locatedOrgId: null });
    const connectionDb = {
      select() {
        const builder = {
          from() {
            return builder;
          },
          innerJoin() {
            return builder;
          },
          where() {
            return Promise.resolve([
              {
                accountId: ACCOUNT_ID,
                orgId: null,
                scopes: [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE],
                ssoConnectionId: null,
                primaryEmail: null,
              },
            ]);
          },
        };
        return builder;
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => unknown) => work(connectionDb),
      transaction: async (work: (db: UtsDb) => Promise<unknown>) => work(exchangeDb),
    } as unknown as GrantStoreConnection;
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        {
          id: ORG_ID,
          name: 'Example Org',
          role: 'member' as const,
          ssoEnforcement: 'off' as const,
        },
      ],
    }));
    const sso = vi.fn(async () => ({ outcome: 'not_found' as const }));
    const grants = identityStoreGrants(store, { orgs, sso } as unknown as AuthorityPorts);

    const result = await grants.exchangeHomeWidget(input({ orgId: ORG_ID }));

    expect(result).toEqual({ outcome: 'org_denied' });
    expect(sso).toHaveBeenCalledWith({
      kind: 'organization',
      appOrganizationId: ORG_ID,
    });
  });

  it('lowercases the parsed HTTP organization before the grant exchange and token claims', async () => {
    const config = {
      environment: 'development',
      endpoints: UTS_ENDPOINTS.development,
    } as UtsConfig;
    mocks.firstPartyProof.mockResolvedValue({
      jkt: Buffer.alloc(32, 3),
      jti: 'handler-jti',
      iat: 1_700_000_000,
    });
    let stored: HomeWidgetExchangeInput | undefined;
    const claims: Array<{ org?: string }> = [];
    const deps = {
      config,
      grants: async <Result>(
        work: (grants: {
          exchangeHomeWidget: (input: HomeWidgetExchangeInput) => Promise<HomeWidgetExchangeResult>;
        }) => Promise<Result>
      ) =>
        work({
          async exchangeHomeWidget(exchangeInput) {
            stored = exchangeInput;
            const expiresAt = new Date(Date.now() + 60_000);
            return {
              outcome: 'issued',
              refreshExpiresAt: expiresAt,
              feedEntries: [],
              subjectId: ACCOUNT_ID,
              orgId: exchangeInput.orgId,
              ssoOrganizationId: null,
              orgRole: 'member',
              authTime: new Date(Date.now() - 1_000),
              amr: ['passkey'],
              tokenIds: [WIDGET_TOKEN_ID],
              scopes: [KILO_API_HOME_WIDGET_SCOPE],
              grantRevision: 1,
              grantExpiresAt: expiresAt,
            };
          },
        }),
      sign: async (_grantId: string, signed: readonly { org?: string }[]) => {
        claims.push(...signed);
        return { status: 'signed' as const, tokens: ['access-token'] };
      },
      scopes: utsScopeEntry,
      publish: async () => 'published',
      dpopNonce: undefined,
    };

    const response = await handleHomeWidgetExchange(
      new Request(`${config.endpoints.issuer}/token`, { method: 'POST' }),
      paramsOf(
        new URLSearchParams({
          client_id: 'kilo-mobile',
          subject_token: firstPartyRefreshToken(PARENT_GRANT_ID, randomCredential()),
          scope: KILO_API_HOME_WIDGET_SCOPE,
          org: ORG_ID.toUpperCase(),
        })
      ),
      deps as never
    );

    expect(response.status).toBe(200);
    expect(stored?.orgId).toBe(ORG_ID);
    expect(claims[0]?.org).toBe(ORG_ID);
  });
});
