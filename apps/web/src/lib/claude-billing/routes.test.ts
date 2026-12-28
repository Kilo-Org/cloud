jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type { ClaudeBillingOwner } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  checkClaudeBillingOrganizationSso,
  claudeBillingOutcomeRedirect,
  rejectClaudeBillingAuthorizationHeader,
} from './routes';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

const personalOwner: ClaudeBillingOwner = { kind: 'personal', kiloUserId: 'user-1' };
const organizationOwner: ClaudeBillingOwner = {
  kind: 'organization',
  organizationId: ORGANIZATION_ID,
};

const auth = {
  ssoSourceOrganizationId: ORGANIZATION_ID,
} as never;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(assertOrganizationSso).mockResolvedValue(undefined);
});

describe('claudeBillingOutcomeRedirect', () => {
  it('sets claude_billing on the APP_URL base for personal owners', () => {
    const response = claudeBillingOutcomeRedirect('/byok', personalOwner, 'connected');
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(new URL(APP_URL).origin);
    expect(location.pathname).toBe('/byok');
    expect(location.searchParams.get('claude_billing')).toBe('connected');
    expect(location.searchParams.has('claude_billing_organization')).toBe(false);
  });

  it('sets claude_billing_organization for organization owners', () => {
    const response = claudeBillingOutcomeRedirect(
      '/organizations/111/usage',
      organizationOwner,
      'forbidden'
    );
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/organizations/111/usage');
    expect(location.searchParams.get('claude_billing_organization')).toBe('forbidden');
    expect(location.searchParams.has('claude_billing')).toBe(false);
  });
});

describe('rejectClaudeBillingAuthorizationHeader', () => {
  it('allows requests without an Authorization header', () => {
    const request = new NextRequest('https://kilo.ai/claude/billing/connect');
    expect(rejectClaudeBillingAuthorizationHeader(request)).toBeNull();
  });

  it('rejects requests carrying an Authorization header with a non-cacheable 403', async () => {
    const request = new NextRequest('https://kilo.ai/claude/billing/connect', {
      headers: { authorization: 'Bearer token' },
    });
    const response = rejectClaudeBillingAuthorizationHeader(request);
    expect(response?.status).toBe(403);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.json()).toEqual({ error: 'Authorization header is not allowed' });
  });
});

describe('checkClaudeBillingOrganizationSso', () => {
  it('skips SSO enforcement for personal owners', async () => {
    await expect(
      checkClaudeBillingOrganizationSso('/byok', personalOwner, auth)
    ).resolves.toBeNull();
    expect(assertOrganizationSso).not.toHaveBeenCalled();
  });

  it('returns null when the organization SSO check passes', async () => {
    await expect(
      checkClaudeBillingOrganizationSso('/byok', organizationOwner, auth)
    ).resolves.toBeNull();
    expect(assertOrganizationSso).toHaveBeenCalledWith(
      { browserSso: { ssoOrganizationId: ORGANIZATION_ID } },
      ORGANIZATION_ID
    );
  });

  it('redirects with failed when SSO is unavailable', async () => {
    jest
      .mocked(assertOrganizationSso)
      .mockRejectedValue(new TRPCError({ code: 'SERVICE_UNAVAILABLE' }));

    const response = await checkClaudeBillingOrganizationSso('/byok', organizationOwner, auth);
    const location = new URL(response?.headers.get('location') ?? '');
    expect(location.searchParams.get('claude_billing_organization')).toBe('failed');
  });

  it('redirects with forbidden on other TRPC errors', async () => {
    jest.mocked(assertOrganizationSso).mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));

    const response = await checkClaudeBillingOrganizationSso('/byok', organizationOwner, auth);
    const location = new URL(response?.headers.get('location') ?? '');
    expect(location.searchParams.get('claude_billing_organization')).toBe('forbidden');
  });

  it('rethrows non-TRPC errors', async () => {
    jest.mocked(assertOrganizationSso).mockRejectedValue(new Error('unexpected'));

    await expect(
      checkClaudeBillingOrganizationSso('/byok', organizationOwner, auth)
    ).rejects.toThrow('unexpected');
  });
});
