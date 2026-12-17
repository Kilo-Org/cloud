import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetWorkerDb = vi.hoisted(() => vi.fn());
const mockAdmitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: mockGetWorkerDb,
}));

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: mockAdmitsInteractiveOrganizationCredential,
}));

import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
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

beforeEach(() => {
  mockAdmitsInteractiveOrganizationCredential.mockReset();
  const row = {
    pepper: null,
    blockedReason: null,
    blockedAt: null,
    deviceSessionActive: false,
    organizationAccess: true,
    localSessionSyncPolicy: 'allow',
  };
  // The account read embeds two `exists(...)` subqueries; `mapWith` keeps that construction
  // working while the one executed statement answers the row.
  const query = { limit: async () => [row], mapWith: () => query };
  mockGetWorkerDb.mockReset().mockReturnValue({
    select: () => ({
      from: () => ({
        where: () => query,
        innerJoin: () => ({ where: () => query }),
        leftJoin: () => ({ where: () => query }),
      }),
    }),
  });
});

describe('the UTS exchange organization SSO policy', () => {
  it('refuses an interactive organization token the policy does not admit', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockResolvedValue(false);

    const response = await exchangeOrganizationToken();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: { code: 'sso_required', message: 'Single sign-on is required' },
    });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORGANIZATION,
      amr: undefined,
      tokenOrganizationId: ORGANIZATION,
    });
  });

  it('admits an interactive organization token the policy admits', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockResolvedValue(true);

    const response = await exchangeOrganizationToken({ amr: ['sso'] });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      tenant: { type: 'organization', id: ORGANIZATION },
    });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORGANIZATION,
      amr: ['sso'],
      tokenOrganizationId: ORGANIZATION,
    });
  });

  it('refuses a mismatched sso_org, admits a matching sso_org, and keeps legacy undefined admitted', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
    );

    const mismatched = await exchangeOrganizationToken({ amr: ['sso'], sso_org: 'org_other' });
    expect(mismatched.status).toBe(403);
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
        ssoOrganizationId: 'org_other',
      }
    );

    const matching = await exchangeOrganizationToken({ amr: ['sso'], sso_org: 'org_target' });
    expect(matching.status).toBe(200);
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
        ssoOrganizationId: 'org_target',
      }
    );

    const legacy = await exchangeOrganizationToken({ amr: ['sso'] });
    expect(legacy.status).toBe(200);
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORGANIZATION,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION,
      }
    );
  });
});
