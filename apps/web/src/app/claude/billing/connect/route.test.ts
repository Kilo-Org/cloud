jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/lib/claude-billing/profile', () => ({ ensureClaudeBillingProfile: jest.fn() }));
jest.mock('@/lib/claude-billing/pending', () => ({ saveClaudeBillingPending: jest.fn() }));
jest.mock('@/lib/claude-billing/protocol', () => ({
  pushClaudeAuthorizationRequest: jest.fn(),
}));
jest.mock('@/lib/claude-billing/access', () => ({
  canManageClaudeBillingOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@/lib/claude-billing/delete', () => ({
  cleanupRemovedClaudeProfilesForUser: jest.fn(),
}));
jest.mock('@/lib/after-response', () => ({ runAfterResponse: jest.fn() }));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { ensureClaudeBillingProfile } from '@/lib/claude-billing/profile';
import { saveClaudeBillingPending } from '@/lib/claude-billing/pending';
import { pushClaudeAuthorizationRequest } from '@/lib/claude-billing/protocol';
import { canManageClaudeBillingOrganization } from '@/lib/claude-billing/access';
import { cleanupRemovedClaudeProfilesForUser } from '@/lib/claude-billing/delete';
import { runAfterResponse } from '@/lib/after-response';
import { GET } from './route';

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize?state=state';

const scheduled: Array<() => Promise<void>> = [];

function connect(query = '') {
  return GET(new NextRequest(`https://kilo.ai/claude/billing/connect${query}`));
}

beforeEach(() => {
  jest.clearAllMocks();
  scheduled.length = 0;
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: { id: USER_ID },
    authFailedResponse: null,
  } as never);
  jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(true);
  jest.mocked(assertOrganizationSso).mockResolvedValue(undefined);
  jest.mocked(ensureClaudeBillingProfile).mockResolvedValue({
    userProfileId: 'uprof_1',
    connectionVersion: '2026-01-01T00:00:00.000Z',
  });
  jest.mocked(pushClaudeAuthorizationRequest).mockResolvedValue(AUTHORIZE_URL);
  jest.mocked(saveClaudeBillingPending).mockResolvedValue(undefined);
  jest.mocked(cleanupRemovedClaudeProfilesForUser).mockResolvedValue(undefined);
  jest.mocked(runAfterResponse).mockImplementation(async work => {
    scheduled.push(work);
  });
});

describe('GET /claude/billing/connect', () => {
  it('redirects without synchronous cleanup and schedules cleanup afterward', async () => {
    const response = await connect();

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(1);

    await scheduled[0]();

    expect(cleanupRemovedClaudeProfilesForUser).toHaveBeenCalledWith(USER_ID, {
      limit: 3,
      timeoutMs: 3_000,
    });
  });

  it('swallows cleanup failures inside the scheduled work', async () => {
    jest
      .mocked(cleanupRemovedClaudeProfilesForUser)
      .mockRejectedValue(new Error('Anthropic unavailable'));

    await connect();
    await expect(scheduled[0]()).resolves.toBeUndefined();
  });

  it('does not schedule cleanup for an unauthenticated request', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json({ success: false }, { status: 401 }),
    } as never);

    const response = await connect();

    expect(response.headers.get('location')).toContain('/users/sign_in');
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
  });

  it('does not schedule cleanup for a refused account', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json({ success: false }, { status: 403 }),
      authorizationRefused: true,
    } as never);

    const response = await connect();

    expect(response.headers.get('location')).toContain('claude_billing=forbidden');
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
  });

  it('does not schedule cleanup for an unauthorized organization owner', async () => {
    jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(false);

    const response = await connect(`?owner=${USER_ID}`);

    expect(response.headers.get('location')).toContain('claude_billing_organization=forbidden');
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
  });

  it('does not schedule cleanup when authorization preparation fails', async () => {
    jest.mocked(pushClaudeAuthorizationRequest).mockRejectedValue(new Error('provider down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await connect();

    expect(response.headers.get('location')).toContain('claude_billing=failed');
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
  });

  it('refuses a tenant-scoped credential targeting personal scope', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: ORGANIZATION_ID,
    } as never);

    const response = await connect('?owner=personal');

    expect(response.headers.get('location')).toContain('claude_billing=forbidden');
    expect(ensureClaudeBillingProfile).not.toHaveBeenCalled();
    expect(pushClaudeAuthorizationRequest).not.toHaveBeenCalled();
    expect(saveClaudeBillingPending).not.toHaveBeenCalled();
    expect(assertOrganizationSso).not.toHaveBeenCalled();
  });

  it('refuses an organization-scoped credential targeting another organization', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      signedOrganizationId: OTHER_ORGANIZATION_ID,
    } as never);

    const response = await connect(`?owner=${ORGANIZATION_ID}`);

    expect(response.headers.get('location')).toContain('claude_billing_organization=forbidden');
    expect(canManageClaudeBillingOrganization).not.toHaveBeenCalled();
    expect(ensureClaudeBillingProfile).not.toHaveBeenCalled();
    expect(assertOrganizationSso).not.toHaveBeenCalled();
  });

  it('refuses a personal-scope-only credential targeting an organization', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      utsPersonalScopeOnly: true,
    } as never);

    const response = await connect(`?owner=${ORGANIZATION_ID}`);

    expect(response.headers.get('location')).toContain('claude_billing_organization=forbidden');
    expect(canManageClaudeBillingOrganization).not.toHaveBeenCalled();
    expect(ensureClaudeBillingProfile).not.toHaveBeenCalled();
  });

  it('canonicalizes the organization UUID and enforces its live SSO policy', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      webSessionId: 'session-1',
      ssoSourceOrganizationId: ORGANIZATION_ID,
    } as never);

    const response = await connect(`?owner=${ORGANIZATION_ID.toUpperCase()}`);

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(canManageClaudeBillingOrganization).toHaveBeenCalledWith(USER_ID, ORGANIZATION_ID);
    expect(assertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { ssoOrganizationId: ORGANIZATION_ID } },
      ORGANIZATION_ID
    );
    expect(saveClaudeBillingPending).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: { kind: 'organization', organizationId: ORGANIZATION_ID },
      })
    );
  });

  it('passes interactive UTS bearer SSO claims to the organization SSO check', async () => {
    const utsInteractiveSso = { amr: ['sso'], ssoOrganizationId: 'workos_org' };
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: USER_ID },
      authFailedResponse: null,
      userBearerFamily: 'uts',
      utsInteractiveSso,
      signedOrganizationId: ORGANIZATION_ID,
    } as never);

    const response = await connect(`?owner=${ORGANIZATION_ID}`);

    expect(response.headers.get('location')).toBe(AUTHORIZE_URL);
    expect(assertOrganizationSso).toHaveBeenCalledWith(
      { userBearerFamily: 'uts', utsInteractiveSso, signedOrganizationId: ORGANIZATION_ID },
      ORGANIZATION_ID
    );
  });

  it('refuses a non-SSO session for an SSO-enforced organization without side effects', async () => {
    jest
      .mocked(assertOrganizationSso)
      .mockRejectedValue(
        new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
      );

    const response = await connect(`?owner=${ORGANIZATION_ID}`);

    expect(response.headers.get('location')).toContain('claude_billing_organization=forbidden');
    expect(assertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORGANIZATION_ID);
    expect(ensureClaudeBillingProfile).not.toHaveBeenCalled();
    expect(pushClaudeAuthorizationRequest).not.toHaveBeenCalled();
    expect(saveClaudeBillingPending).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
  });

  it('fails closed when the organization SSO policy is unavailable', async () => {
    jest.mocked(assertOrganizationSso).mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await connect(`?owner=${ORGANIZATION_ID}`);

    expect(response.headers.get('location')).toContain('claude_billing_organization=failed');
    expect(ensureClaudeBillingProfile).not.toHaveBeenCalled();
    expect(pushClaudeAuthorizationRequest).not.toHaveBeenCalled();
    expect(saveClaudeBillingPending).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
  });
});
