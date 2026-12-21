import { captureMessage } from '@sentry/nextjs';
import { NextRequest, NextResponse } from 'next/server';
import { verifyTurnstileJWT } from '@/lib/auth/verify-turnstile-jwt';
import { getAllUserProviders, getWorkOSOrganization } from '@/lib/user';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isNewAccountEligibleForMagicLink } from '@/lib/auth/email-signin-eligibility';
import { invalidateAllSsoDiscoveryWorkosFallback } from '@/lib/auth/sso-discovery-workos-fallback';

jest.mock('@sentry/nextjs');
jest.mock('@/lib/auth/verify-turnstile-jwt');
jest.mock('@/lib/user');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy');
jest.mock('@/lib/auth/email-signin-eligibility');

let mockClaudeClientId: string | undefined = 'configured-client';

jest.mock('@kilocode/web-shared/lib/auth/claude/config', () => ({
  get CLAUDE_SIGN_IN_CLIENT_ID() {
    return mockClaudeClientId;
  },
}));

import { POST } from './route';

const mockCaptureMessage = jest.mocked(captureMessage);
const mockVerifyTurnstileJWT = jest.mocked(verifyTurnstileJWT);
const mockGetAllUserProviders = jest.mocked(getAllUserProviders);
const mockGetWorkOSOrganization = jest.mocked(getWorkOSOrganization);
const mockResolveSsoAuthorityForDomain = jest.mocked(resolveSsoAuthorityForDomain);
const mockIsNewAccountEligibleForMagicLink = jest.mocked(isNewAccountEligibleForMagicLink);

const request = (body: unknown) =>
  new NextRequest('http://localhost:3000/api/sso/organizations', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      Host: 'example.test',
      Origin: 'https://example.test',
      'Sec-Fetch-Site': 'same-origin',
    },
  });

const turnstileToken = {
  guid: '00000000-0000-0000-0000-000000000000',
  ip: '192.168.1.1',
  action: 'sso-discovery' as const,
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 600,
};

describe('POST /api/sso/organizations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    invalidateAllSsoDiscoveryWorkosFallback();
    mockVerifyTurnstileJWT.mockResolvedValue({
      success: true,
      token: turnstileToken,
    } as Awaited<ReturnType<typeof verifyTurnstileJWT>>);
    mockGetAllUserProviders.mockResolvedValue({ kind: 'not_found' });
    mockIsNewAccountEligibleForMagicLink.mockResolvedValue(true);
    mockClaudeClientId = 'configured-client';
    mockResolveSsoAuthorityForDomain.mockImplementation(async domain => ({
      status: 'not_required',
      domain,
    }));
  });

  it('requires a valid Turnstile proof before discovery', async () => {
    mockVerifyTurnstileJWT.mockResolvedValue({
      success: false,
      response: NextResponse.json({ error: 'Security verification required' }, { status: 401 }),
    });

    const response = await POST(request({ email: 'user@example.com' }));
    expect(response.status).toBe(401);
    expect(mockGetAllUserProviders).not.toHaveBeenCalled();
  });

  it('rejects invalid request email', async () => {
    const response = await POST(request({ email: 'not-an-email' }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid email address.' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin submission before Turnstile', async () => {
    const response = await POST(
      new NextRequest('https://example.test/api/sso/organizations', {
        method: 'POST',
        body: JSON.stringify({ email: 'user@example.com' }),
        headers: {
          'Content-Type': 'application/json',
          Host: 'example.test',
          Origin: 'https://other.example',
        },
      })
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_ORIGIN' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  it('rotates a consumed discovery token to a single-use OAuth follow-up', async () => {
    const response = await POST(request({ email: 'user@example.com' }));

    expect(response.status).toBe(200);
    expect(mockVerifyTurnstileJWT).toHaveBeenCalledWith('sso-organizations', 'sso-discovery');
    const cookie = response.cookies.get('turnstile_jwt');
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.sameSite).toBe('lax');
    const payload = JSON.parse(
      Buffer.from((cookie?.value ?? '').split('.')[1] ?? '', 'base64url').toString()
    ) as { action?: string; exp?: number; guid?: string };
    expect(payload.action).toBe('post-discovery');
    expect(payload.exp).toBe(turnstileToken.exp);
    expect(payload.guid).not.toBe(turnstileToken.guid);
  });

  it('clears the consumed token when discovery finds no providers', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: { kiloUserId: 'user-1', providers: [], primaryEmail: 'user@example.com' },
    });

    const response = await POST(request({ email: 'user@example.com' }));

    expect(response.status).toBe(200);
    expect(response.cookies.get('turnstile_jwt')?.value).toBe('');
  });

  it('returns one existing provider for automatic client continuation', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: { kiloUserId: 'user-1', providers: ['google'], primaryEmail: 'user@example.com' },
    });

    const response = await POST(request({ email: 'user@example.com' }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ kind: 'existing', providers: ['google'] });
  });

  it('returns all linked providers for an existing account', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['github', 'google', 'email'],
        primaryEmail: 'user@example.com',
      },
    });

    await expect((await POST(request({ email: 'user@example.com' }))).json()).resolves.toEqual({
      kind: 'existing',
      providers: ['github', 'google', 'email'],
    });
  });

  it.each([false, true])(
    'filters only Claude from existing methods when its sign-in provider is not configured (%s)',
    async configured => {
      mockClaudeClientId = configured ? 'configured-client' : undefined;
      mockGetAllUserProviders.mockResolvedValue({
        kind: 'found',
        user: {
          kiloUserId: 'user-1',
          providers: ['claude', 'google'],
          primaryEmail: 'different-primary@example.com',
        },
      });
      const body = await (await POST(request({ email: 'employee@kilocode.ai' }))).json();
      expect(body).toEqual({
        kind: 'existing',
        providers: configured ? ['claude', 'google'] : ['google'],
      });
    }
  );

  it('keeps Email for a normalized existing Gmail plus alias', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['google', 'email'],
        primaryEmail: 'first.last@gmail.com',
      },
    });

    await expect(
      (await POST(request({ email: 'first.last+sign-in@gmail.com' }))).json()
    ).resolves.toEqual({ kind: 'existing', providers: ['google', 'email'] });
    expect(mockIsNewAccountEligibleForMagicLink).not.toHaveBeenCalled();
  });

  it('enforces required SSO', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-org-1' } as Awaited<
      ReturnType<typeof getWorkOSOrganization>
    >);

    await expect((await POST(request({ email: 'user@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-org-1',
    });
  });

  it('reuses a bound WorkOS organization id for a new user without calling WorkOS', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: 'workos-bound-org',
    });

    await expect((await POST(request({ email: 'new@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-bound-org',
    });
    expect(mockGetWorkOSOrganization).not.toHaveBeenCalled();
  });

  it('reuses a bound WorkOS organization id for a linked WorkOS hosted domain without calling WorkOS', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['google'],
        primaryEmail: 'employee@example.com',
        workosHostedDomain: 'example.com',
      },
    });
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: 'workos-bound-org',
    });

    await expect((await POST(request({ email: 'employee@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-bound-org',
    });
    expect(mockGetWorkOSOrganization).not.toHaveBeenCalled();
    expect(mockResolveSsoAuthorityForDomain).toHaveBeenCalledTimes(1);
  });

  it('reuses a bound WorkOS organization id for a primary email domain without calling WorkOS', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['google'],
        primaryEmail: 'employee@example.com',
      },
    });
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: 'workos-bound-org',
    });

    await expect((await POST(request({ email: 'employee@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-bound-org',
    });
    expect(mockGetWorkOSOrganization).not.toHaveBeenCalled();
  });

  it('treats a blank bound WorkOS organization id as unbound legacy SSO', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: '   ',
    });
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-org-1' } as Awaited<
      ReturnType<typeof getWorkOSOrganization>
    >);

    await expect((await POST(request({ email: 'user@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-org-1',
    });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledWith('example.com');
  });

  it('caches legacy fallback WorkOS lookups across discovery requests', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-org-1' } as Awaited<
      ReturnType<typeof getWorkOSOrganization>
    >);

    await expect((await POST(request({ email: 'one@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-org-1',
    });
    await expect((await POST(request({ email: 'two@example.com' }))).json()).resolves.toEqual({
      kind: 'sso',
      organizationId: 'workos-org-1',
    });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledTimes(1);
  });

  it('does not repeat the domain authority lookup when workosHostedDomain matches primaryEmailDomain', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: 'user-1',
        providers: ['google'],
        primaryEmail: 'employee@example.com',
        workosHostedDomain: 'example.com',
      },
    });

    await expect((await POST(request({ email: 'employee@example.com' }))).json()).resolves.toEqual({
      kind: 'existing',
      providers: ['google'],
    });
    expect(mockResolveSsoAuthorityForDomain).toHaveBeenCalledTimes(1);
    expect(mockGetWorkOSOrganization).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy WorkOS fallback lookup errors', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockRejectedValue(new Error('WorkOS unavailable'));

    const response = await POST(request({ email: 'user@example.com' }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Unable to find sign-in methods. Please try again.',
    });
  });

  it('enforces required SSO for a second claimed domain', async () => {
    mockResolveSsoAuthorityForDomain.mockImplementation(async domain =>
      domain === 'second.example.com'
        ? { status: 'required', domain, sourceOrganizationId: 'org-1', workosOrganizationId: null }
        : { status: 'not_required', domain }
    );
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-org-1' } as Awaited<
      ReturnType<typeof getWorkOSOrganization>
    >);

    await expect(
      (await POST(request({ email: 'user@second.example.com' }))).json()
    ).resolves.toEqual({ kind: 'sso', organizationId: 'workos-org-1' });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledWith('second.example.com');
  });

  it('enforces required SSO before returning rowless UUID account Email discovery', async () => {
    mockGetAllUserProviders.mockResolvedValue({
      kind: 'found',
      user: {
        kiloUserId: '123e4567-e89b-42d3-a456-426614174000',
        providers: ['email'],
        primaryEmail: 'rowless-email@example.com',
      },
    });
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'organization-1',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-organization-1' } as never);

    await expect(
      (await POST(request({ email: 'rowless-email@example.com' }))).json()
    ).resolves.toEqual({ kind: 'sso', organizationId: 'workos-organization-1' });
    expect(mockIsNewAccountEligibleForMagicLink).not.toHaveBeenCalled();
  });

  it('returns server-authorized account-creation choices for an eligible unknown email', async () => {
    await expect((await POST(request({ email: 'new@example.com' }))).json()).resolves.toEqual({
      kind: 'new',
      providers: expect.arrayContaining(['google', 'email']),
    });
  });

  it.each([false, true])(
    'offers Claude to a new address only when its sign-in provider is configured (%s)',
    async configured => {
      mockClaudeClientId = configured ? 'configured-client' : undefined;
      const body = await (await POST(request({ email: 'new@example.com' }))).json();
      expect(body.kind).toBe('new');
      expect(body.providers.includes('claude')).toBe(configured);
    }
  );

  it.each(['blacklisted@example.com', 'blocked@example.top'])(
    'omits Email for an unknown address rejected by static signup eligibility: %s',
    async email => {
      mockIsNewAccountEligibleForMagicLink.mockResolvedValue(false);

      await expect((await POST(request({ email }))).json()).resolves.toEqual({
        kind: 'new',
        providers: expect.not.arrayContaining(['email']),
      });
      expect(mockIsNewAccountEligibleForMagicLink).toHaveBeenCalledWith(email);
    }
  );

  describe('while email signups are disabled', () => {
    beforeEach(() => {
      process.env.EMAIL_SIGNUPS_ENABLED = 'false';
      mockIsNewAccountEligibleForMagicLink.mockResolvedValue(false);
    });
    afterEach(() => {
      process.env.EMAIL_SIGNUPS_ENABLED = 'true';
    });

    it('offers a new address only non-email providers and flags the pause', async () => {
      const body = await (await POST(request({ email: 'new@example.com' }))).json();

      expect(body).toEqual({
        kind: 'new',
        providers: expect.arrayContaining(['google', 'github']),
        emailSignupDisabled: true,
      });
      expect(body.providers).not.toContain('email');
    });

    it('keeps Email for an existing account', async () => {
      mockGetAllUserProviders.mockResolvedValue({
        kind: 'found',
        user: { kiloUserId: 'user-1', providers: ['email'], primaryEmail: 'user@example.com' },
      });

      await expect((await POST(request({ email: 'user@example.com' }))).json()).resolves.toEqual({
        kind: 'existing',
        providers: ['email'],
      });
    });
  });

  it('keeps an unknown Gmail plus alias new and ineligible for Email', async () => {
    mockIsNewAccountEligibleForMagicLink.mockResolvedValue(false);

    await expect(
      (await POST(request({ email: 'unknown+sign-in@gmail.com' }))).json()
    ).resolves.toEqual({
      kind: 'new',
      providers: expect.not.arrayContaining(['email']),
    });
    expect(mockGetAllUserProviders).toHaveBeenCalledWith('unknown+sign-in@gmail.com');
    expect(mockIsNewAccountEligibleForMagicLink).toHaveBeenCalledWith('unknown+sign-in@gmail.com');
  });

  it('fails closed for missing WorkOS configuration', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'misconfigured',
      domain: 'example.com',
      reason: 'ambiguous_domain',
    });

    expect((await POST(request({ email: 'user@example.com' }))).status).toBe(503);
  });

  it('fails closed when a required SSO domain has no WorkOS organization', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockResolvedValue(null);

    expect((await POST(request({ email: 'user@example.com' }))).status).toBe(503);
  });

  it('fails closed before new-account eligibility when exact and normalized email sources conflict', async () => {
    mockGetAllUserProviders.mockResolvedValue({ kind: 'ambiguous' });

    const response = await POST(request({ email: 'shared@example.com' }));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Unable to find sign-in methods. Please try again.',
    });
    expect(mockCaptureMessage).toHaveBeenCalledWith('Ambiguous sign-in provider lookup', {
      level: 'warning',
      tags: { source: 'sso-organizations' },
      extra: undefined,
    });
    expect(mockIsNewAccountEligibleForMagicLink).not.toHaveBeenCalled();
  });

  it('fails closed before new-account eligibility for a normalized account collision', async () => {
    mockGetAllUserProviders.mockResolvedValue({ kind: 'ambiguous' });

    expect((await POST(request({ email: 'first.last+tag@gmail.com' }))).status).toBe(503);
    expect(mockIsNewAccountEligibleForMagicLink).not.toHaveBeenCalled();
  });
});
