import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetWorkerDb = vi.hoisted(() => vi.fn());
const mockAdmitsInteractiveOrganizationCredentialFromRow = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mockGetWorkerDb,
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredentialFromRow:
    mockAdmitsInteractiveOrganizationCredentialFromRow,
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  FIXTURE_CLIENT,
  createUtsFixture,
  fixtureScopeRegistry,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';

import { exchange, type AuthEnv } from './auth';
import { stsBinding } from '../test/sts-fixture';

const NEXTAUTH_SECRET = 'synthetic-nextauth-secret-0123456789abcdef';
const GRANT_SECRET = 'synthetic-session-sync-secret-0123456789abcdef';
const USER = 'oauth/google:synthetic-user';
const ORGANIZATION = '00000000-0000-4000-8000-000000000001';
const SCOPE = 'session-sync:grants.exchange';

const gate = createUtsUserGate({
  audience: 'session-sync',
  resourceOriginOf: () => 'https://session-sync.kiloapps.io',
  routes: {
    exchange: { scope: SCOPE, requiresSession: true, org: 'forbidden' },
    organizationExchange: { scope: SCOPE, requiresSession: true, org: 'required' },
  },
  scopeRegistry: fixtureScopeRegistry({ [SCOPE]: { allowedClients: [FIXTURE_CLIENT] } }),
});
const fixture = createUtsFixture();

function env(feed: Awaited<typeof fixture>['feed']): AuthEnv {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: GRANT_SECRET }),
    HYPERDRIVE: { connectionString: 'postgres://synthetic' } as Hyperdrive,
    ENVIRONMENT: 'development',
    UTS_FEED: feed,
  };
}

async function exchangeOrganizationToken(claims: Partial<FixtureClaims> = {}) {
  const { feed, mint } = await fixture;
  const token = await mint({
    aud: 'session-sync',
    scope: SCOPE,
    sub: USER,
    org: ORGANIZATION,
    ...claims,
  });
  return exchange(
    new Request('https://session-sync.test/v1/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ version: 1, organizationID: ORGANIZATION }),
    }),
    env(feed),
    undefined,
    gate
  );
}

const organizationRow = {
  id: ORGANIZATION,
  deletedAt: null,
  domains: [],
  domainAuthorities: [],
  parentOrganizationId: null,
  parentId: null,
  parentDeletedAt: null,
  parentDomains: [],
  parentParentOrganizationId: null,
  workosOrganizationId: null,
  parentWorkosOrganizationId: null,
};

let selectCalls = 0;
let capturedAccountSelection: Record<string, unknown> | undefined;

function mockAccountRow(row: Record<string, unknown>) {
  selectCalls = 0;
  capturedAccountSelection = undefined;
  const ssoOrganization = row.ssoOrganization;
  const authorityRows =
    ssoOrganization !== null &&
    typeof ssoOrganization === 'object' &&
    Array.isArray((ssoOrganization as { domainAuthorities?: unknown }).domainAuthorities)
      ? (ssoOrganization as { domainAuthorities: unknown[] }).domainAuthorities
      : [];
  // The account read embeds `exists(...)` and SSO domain subqueries; `mapWith` keeps that
  // construction working while each executed statement answers the row it asked for.
  mockGetWorkerDb.mockReset().mockReturnValue({
    select: (selection?: Record<string, unknown>) => {
      // The account read is the only selection carrying the account column; the nested
      // `exists(...)` and domain subquery builders also call `select` but never execute.
      const isAccountSelection =
        selection !== null && typeof selection === 'object' && Object.hasOwn(selection, 'pepper');
      if (isAccountSelection) capturedAccountSelection = selection;
      const result = Promise.resolve(isAccountSelection ? [row] : authorityRows);
      let executed = false;
      const markExecuted = () => {
        if (executed) return;
        executed = true;
        selectCalls += 1;
      };
      const query = {
        limit: () => {
          if (isAccountSelection) markExecuted();
          return result;
        },
        mapWith: () => query,
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          markExecuted();
          return result.then(onFulfilled, onRejected);
        },
        catch: (onRejected?: (reason: unknown) => unknown) => {
          markExecuted();
          return result.catch(onRejected);
        },
        finally: (onFinally?: () => void) => {
          markExecuted();
          return result.finally(onFinally);
        },
      };
      const from = {
        where: () => query,
        innerJoin: () => from,
        leftJoin: () => from,
      };
      return { from: () => from };
    },
  });
}

const accountRow = {
  pepper: null,
  blockedReason: null,
  blockedAt: null,
  deviceSessionActive: false,
  organizationAccess: true,
  localSessionSyncPolicy: 'allow',
  ssoOrganization: organizationRow,
};

beforeEach(() => {
  mockAdmitsInteractiveOrganizationCredentialFromRow.mockReset();
  mockAccountRow(accountRow);
});

describe('the UTS exchange organization SSO policy', () => {
  it('refuses an interactive organization token the policy does not admit', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(false);

    const response = await exchangeOrganizationToken();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: { code: 'sso_required', message: 'Single sign-on is required' },
    });
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        organization: organizationRow,
        amr: undefined,
        tokenOrganizationId: ORGANIZATION,
      }
    );
  });

  it('projects domainAuthorities in the account read', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(true);

    await exchangeOrganizationToken({ amr: ['sso'] });

    const ssoOrganization = capturedAccountSelection?.ssoOrganization as
      | { domainAuthorities?: unknown }
      | undefined;
    expect(ssoOrganization).toHaveProperty('domainAuthorities');
    const rendered = new PgDialect()
      .sqlToQuery(ssoOrganization?.domainAuthorities as SQL)
      .sql.toLowerCase();
    expect(rendered).toContain('jsonb_agg');
    expect(rendered).toContain('authority_org.deleted_at is null');
  });

  it('runs the real admission decision from the joined row in one select and enforces amr', async () => {
    const real = await vi.importActual<typeof OrganizationSsoModule>(
      '@kilocode/worker-utils/organization-sso'
    );
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      real.admitsInteractiveOrganizationCredentialFromRow
    );
    const ssoOrganization = {
      ...organizationRow,
      domains: ['example.com'],
      domainAuthorities: [
        {
          id: ORGANIZATION,
          domain: 'example.com',
          matchedDomain: 'example.com',
          parentOrganizationId: null,
          workosOrganizationId: null,
        },
      ],
    };
    mockAccountRow({ ...accountRow, ssoOrganization });

    const admitted = await exchangeOrganizationToken({ amr: ['sso'] });
    expect(admitted.status).toBe(200);
    expect(selectCalls).toBe(1);

    mockAccountRow({ ...accountRow, ssoOrganization });
    const denied = await exchangeOrganizationToken();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: { code: 'sso_required', message: 'Single sign-on is required' },
    });
    expect(selectCalls).toBe(1);
  });

  it.each([undefined, null])(
    'omits %s domainAuthorities instead of passing an empty array',
    async domainAuthorities => {
      mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(true);
      mockAccountRow({
        ...accountRow,
        ssoOrganization: { ...organizationRow, domainAuthorities },
      });

      const response = await exchangeOrganizationToken({ amr: ['sso'] });

      expect(response.status).toBe(200);
      const params = mockAdmitsInteractiveOrganizationCredentialFromRow.mock.calls[0]?.[1] as
        | { organization?: Record<string, unknown> }
        | undefined;
      expect(params?.organization).not.toHaveProperty('domainAuthorities');
    }
  );

  it('admits an interactive organization token the policy admits from the joined row', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(true);

    const response = await exchangeOrganizationToken({ amr: ['sso'] });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      tenant: { type: 'organization', id: ORGANIZATION },
    });
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        organization: organizationRow,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
      }
    );
  });

  it.each([
    ['an all-null nested join', { ...organizationRow, id: null, deletedAt: null, domains: [] }],
    ['a null nested join', null],
  ])(
    'refuses an interactive organization token when the left join yields %s',
    async (_label, ssoOrganization) => {
      mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(true);
      mockAccountRow({ ...accountRow, ssoOrganization });

      const response = await exchangeOrganizationToken({ amr: ['sso'] });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: 'sso_required', message: 'Single sign-on is required' },
      });
      expect(mockAdmitsInteractiveOrganizationCredentialFromRow).not.toHaveBeenCalled();
    }
  );

  it('refuses a mismatched sso_org, admits a matching sso_org, and keeps legacy undefined admitted', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
    );

    const mismatched = await exchangeOrganizationToken({ amr: ['sso'], sso_org: 'org_other' });
    expect(mismatched.status).toBe(403);
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        organization: organizationRow,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
        ssoOrganizationId: 'org_other',
      }
    );

    const matching = await exchangeOrganizationToken({ amr: ['sso'], sso_org: 'org_target' });
    expect(matching.status).toBe(200);
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        organization: organizationRow,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
        ssoOrganizationId: 'org_target',
      }
    );

    const legacy = await exchangeOrganizationToken({ amr: ['sso'] });
    expect(legacy.status).toBe(200);
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        organization: organizationRow,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
      }
    );
  });

  it('observes verified UTS and legacy exchanges and emits nothing for invalid legacy bearers', async () => {
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const observed = () =>
      info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
    try {
      mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(true);
      mockAccountRow({ ...accountRow, pepper: 'synthetic-pepper' });
      const { feed } = await fixture;

      const invalidLegacy = (
        await signModernKiloToken({
          userId: USER,
          pepper: 'stale-pepper',
          secret: NEXTAUTH_SECRET,
          env: 'development',
          audience: KILO_API_AUDIENCE,
          tokenPurpose: 'human-api',
          credentialExchange: true,
          expiresInSeconds: 3600,
        })
      ).token;
      const refused = await exchange(
        new Request('https://session-sync.test/v1/auth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${invalidLegacy}` },
          body: JSON.stringify({ version: 1 }),
        }),
        env(feed),
        undefined,
        gate
      );
      expect(refused.status).toBe(401);
      expect(observed()).toEqual([]);

      const utsResponse = await exchangeOrganizationToken({ amr: ['sso'] });
      expect(utsResponse.status).toBe(200);

      const validLegacy = (
        await signModernKiloToken({
          userId: USER,
          pepper: 'synthetic-pepper',
          secret: NEXTAUTH_SECRET,
          env: 'development',
          audience: KILO_API_AUDIENCE,
          tokenPurpose: 'human-api',
          credentialExchange: true,
          expiresInSeconds: 3600,
        })
      ).token;
      const legacyResponse = await exchange(
        new Request('https://session-sync.test/v1/auth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${validLegacy}` },
          body: JSON.stringify({ version: 1 }),
        }),
        env(feed),
        undefined,
        gate
      );
      expect(legacyResponse.status).toBe(200);

      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'session-sync',
          route: 'grants.exchange',
          kind: 'uts',
          count: 1,
        }),
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'session-sync',
          route: 'grants.exchange',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });
});
