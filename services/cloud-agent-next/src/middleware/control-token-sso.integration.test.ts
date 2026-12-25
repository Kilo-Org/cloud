import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '@kilocode/db/client';
import type * as OrganizationMembershipModule from '@kilocode/worker-utils/organization-membership';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import type { OrganizationSsoRow } from '@kilocode/app-shared/organizations/sso-policy';
import { authMiddleware } from './auth.js';
import type { HonoContext } from '../hono-context.js';
import { requireInteractiveSessionSso } from '../interactive-session-sso.js';
import type { Env } from '../types.js';

const SECRET = 'integration-test-nextauth-secret-at-least-32-bytes';
const USER_ID = 'user-sso-synthetic';
const PEPPER = 'pepper-live-1';
const PRIMARY_ORG_ID = '11111111-1111-4111-8111-111111111111';
const PRIMARY_WORKOS_ORG_ID = 'org_workos_primary_synthetic';
const PARENT_ORG_ID = '22222222-2222-4222-8222-222222222222';
const PARENT_WORKOS_ORG_ID = 'org_workos_parent_synthetic';
const CHILD_ORG_ID = '33333333-3333-4333-8333-333333333333';

const ssoRowsByOrgId = vi.hoisted(() => new Map<string, OrganizationSsoRow>());

// Mock only the DB boundary; token signing, verifyKiloBearerAgainstCurrentPepper,
// validateKiloToken, authMiddleware, admitsInteractiveOrganizationCredential, and
// admitsSsoPolicy all execute real code.
vi.mock('@kilocode/worker-utils/organization-membership', async importOriginal => {
  const actual = await importOriginal<typeof OrganizationMembershipModule>();
  return {
    ...actual,
    hasEffectiveOrganizationAccess: vi.fn(async () => true),
  };
});

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  const mockDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () =>
            Promise.resolve([
              {
                api_token_pepper: PEPPER,
                blocked_at: null,
                blocked_reason: null,
              },
            ]),
        }),
        leftJoin: () => ({
          where: () => Promise.resolve([...ssoRowsByOrgId.values()]),
        }),
      }),
    }),
  };
  return {
    ...actual,
    getWorkerDb: vi.fn(() => mockDb),
  };
});

function setLiveSsoRow(row: OrganizationSsoRow) {
  ssoRowsByOrgId.clear();
  ssoRowsByOrgId.set(row.id, row);
}

const primarySsoRow: OrganizationSsoRow = {
  id: PRIMARY_ORG_ID,
  deletedAt: null,
  domains: ['primary.example'],
  parentOrganizationId: null,
  parentId: null,
  parentDeletedAt: null,
  parentDomains: [],
  parentParentOrganizationId: null,
  workosOrganizationId: PRIMARY_WORKOS_ORG_ID,
  parentWorkosOrganizationId: null,
  domainAuthorities: [
    {
      id: PRIMARY_ORG_ID,
      domain: 'primary.example',
      matchedDomain: 'primary.example',
      parentOrganizationId: null,
      workosOrganizationId: PRIMARY_WORKOS_ORG_ID,
    },
  ],
};

const childSsoRow: OrganizationSsoRow = {
  id: CHILD_ORG_ID,
  deletedAt: null,
  domains: [],
  parentOrganizationId: PARENT_ORG_ID,
  parentId: PARENT_ORG_ID,
  parentDeletedAt: null,
  parentDomains: ['parent.example'],
  parentParentOrganizationId: null,
  workosOrganizationId: null,
  parentWorkosOrganizationId: PARENT_WORKOS_ORG_ID,
  domainAuthorities: [
    {
      id: PARENT_ORG_ID,
      domain: 'parent.example',
      matchedDomain: 'parent.example',
      parentOrganizationId: null,
      workosOrganizationId: PARENT_WORKOS_ORG_ID,
    },
  ],
};

async function sendPrepare(token: string, downstreamOrgId?: string) {
  const app = new Hono<HonoContext>();
  let handlerCalled = false;
  let downstreamError: unknown;
  app.use('/trpc/*', authMiddleware);
  app.post('/trpc/prepareSession', async c => {
    handlerCalled = true;
    if (downstreamOrgId !== undefined) {
      try {
        await requireInteractiveSessionSso(c.env, downstreamOrgId);
      } catch (error) {
        downstreamError = error;
        return c.json({ ok: false }, 403);
      }
    }
    return c.json({ ok: true, userId: c.get('userId') });
  });
  const response = await app.request(
    '/trpc/prepareSession',
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    },
    {
      NEXTAUTH_SECRET: { get: async () => SECRET },
      HYPERDRIVE: { connectionString: 'postgres://fixture' },
      ENVIRONMENT: 'development',
    } as Env,
    { waitUntil: () => {}, props: {}, passThroughOnException: () => {} }
  );
  return { response, handlerCalled, downstreamError };
}

describe('browser control token SSO provenance through real validateKiloToken + authMiddleware + admitsSsoPolicy', () => {
  afterEach(() => {
    ssoRowsByOrgId.clear();
  });

  it('admits a web-minted org control token with matching WorkOS ssoOrganizationId for an SSO-required org', async () => {
    setLiveSsoRow(primarySsoRow);
    const { token } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        organizationId: PRIMARY_ORG_ID,
        ssoOrganizationId: PRIMARY_WORKOS_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });

    const { response, handlerCalled } = await sendPrepare(token);
    expect(response.status).toBe(200);
    expect(handlerCalled).toBe(true);
  });

  it('admits a web-minted child-org control token whose WorkOS ssoOrganizationId matches the SSO parent', async () => {
    setLiveSsoRow(childSsoRow);
    const { token } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        organizationId: CHILD_ORG_ID,
        ssoOrganizationId: PARENT_WORKOS_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });

    const { response, handlerCalled } = await sendPrepare(token);
    expect(response.status).toBe(200);
    expect(handlerCalled).toBe(true);
  });

  it('refuses 403 when the control token carries a foreign or rotated WorkOS ssoOrganizationId', async () => {
    setLiveSsoRow(primarySsoRow);
    const { token } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        organizationId: PRIMARY_ORG_ID,
        ssoOrganizationId: PARENT_WORKOS_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });

    const { response, handlerCalled } = await sendPrepare(token);
    expect(response.status).toBe(403);
    expect(handlerCalled).toBe(false);
    expect(await response.json()).toMatchObject({ error: { message: 'Session access denied' } });
  });

  it('still refuses 403 for a raw legacy API bearer or control token without ssoOrganizationId on an SSO-required org', async () => {
    setLiveSsoRow(primarySsoRow);
    const { token: legacyBearer } = await signKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      expiresInSeconds: 3600,
      extra: { organizationId: PRIMARY_ORG_ID },
    });
    const legacyAttempt = await sendPrepare(legacyBearer);
    expect(legacyAttempt.response.status).toBe(403);
    expect(legacyAttempt.handlerCalled).toBe(false);

    const { token: nonSsoControlToken } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        organizationId: PRIMARY_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });
    const nonSsoAttempt = await sendPrepare(nonSsoControlToken);
    expect(nonSsoAttempt.response.status).toBe(403);
    expect(nonSsoAttempt.handlerCalled).toBe(false);
  });

  it('propagates verified ssoOrganizationId from an unbound browser control token into downstream requireInteractiveSessionSso', async () => {
    setLiveSsoRow(primarySsoRow);
    const { token: matchingPersonal } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        ssoOrganizationId: PRIMARY_WORKOS_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });
    const admitted = await sendPrepare(matchingPersonal, PRIMARY_ORG_ID);
    expect(admitted.response.status).toBe(200);
    expect(admitted.handlerCalled).toBe(true);
    expect(admitted.downstreamError).toBeUndefined();

    const { token: foreignPersonal } = await signModernKiloToken({
      userId: USER_ID,
      pepper: PEPPER,
      secret: SECRET,
      env: 'development',
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'human-api',
      credentialExchange: false,
      expiresInSeconds: 3600,
      extra: {
        ssoOrganizationId: PARENT_WORKOS_ORG_ID,
        tokenSource: 'cloud-agent',
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: USER_ID,
          authorizationPepper: PEPPER,
        },
      },
    });
    const refused = await sendPrepare(foreignPersonal, PRIMARY_ORG_ID);
    expect(refused.response.status).toBe(403);
    expect(refused.handlerCalled).toBe(true);
    expect(refused.downstreamError).toMatchObject({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  });
});
