import { verifyTurnstileJWT } from '@/lib/auth/verify-turnstile-jwt';
import {
  createMagicLinkToken,
  type MagicLinkTokenWithPlaintext,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendMagicLinkEmail } from '@kilocode/web-shared/lib/email';
import { findUserByNormalizedEmail, getWorkOSOrganization } from '@/lib/user';
import { checkRateLimit } from '@vercel/firewall';
import { NextResponse } from 'next/server';
import { NextRequest } from 'next/server';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedTLD } from '@kilocode/web-shared/lib/user/domain-gates';

jest.mock('@vercel/firewall');
jest.mock('@/lib/auth/verify-turnstile-jwt');
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens');
jest.mock('@kilocode/web-shared/lib/email');
jest.mock('@/lib/user');
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy');
jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({ isBlockedTLD: jest.fn() }));

import { POST } from './route';

const mockVerifyTurnstileJWT = jest.mocked(verifyTurnstileJWT);
const mockCreateMagicLinkToken = jest.mocked(createMagicLinkToken);
const mockSendMagicLinkEmail = jest.mocked(sendMagicLinkEmail);
const mockFindUserByNormalizedEmail = jest.mocked(findUserByNormalizedEmail);
const mockGetWorkOSOrganization = jest.mocked(getWorkOSOrganization);
const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockResolveSsoAuthorityForDomain = jest.mocked(resolveSsoAuthorityForDomain);
const turnstileIssuedAt = Math.floor(Date.now() / 1000);
const turnstileExpiresAt = turnstileIssuedAt + 600;

describe('POST /api/auth/magic-link', () => {
  const createRequest = (
    body: unknown,
    origin: string | null = 'http://localhost:3000',
    fetchSite?: string
  ) =>
    new NextRequest('http://localhost:3000/api/auth/magic-link', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'application/json',
        Host: 'localhost:3000',
        ...(origin === null ? {} : { Origin: origin }),
        ...(fetchSite === undefined ? {} : { 'Sec-Fetch-Site': fetchSite }),
      },
    });

  const mockMagicLinkToken: MagicLinkTokenWithPlaintext = {
    token_hash: 'hash123',
    email: 'user@example.com',
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    consumed_at: null,
    created_at: new Date().toISOString(),
    purpose: 'magic_link',
    plaintext_token: 'plaintext123',
  };

  beforeEach(() => {
    jest.clearAllMocks();

    // Default: Turnstile verification succeeds
    mockVerifyTurnstileJWT.mockResolvedValue({
      success: true,
      token: {
        ip: '192.168.1.1',
        // The token was minted moments ago; its lifetime stays inside the verification window.
        guid: '00000000-0000-0000-0000-000000000000',
        action: 'magic-link',
        iat: turnstileIssuedAt,
        exp: turnstileExpiresAt,
      },
    });

    // Default: Magic link creation succeeds
    mockCreateMagicLinkToken.mockResolvedValue(mockMagicLinkToken);
    mockSendMagicLinkEmail.mockResolvedValue({ sent: true });

    // Default: User does not exist (new user signup)
    mockFindUserByNormalizedEmail.mockResolvedValue(undefined);
    jest.mocked(isBlockedTLD).mockImplementation(async email => email.endsWith('.zzz'));

    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    mockResolveSsoAuthorityForDomain.mockImplementation(async domain => ({
      status: 'not_required',
      domain,
    }));
    mockGetWorkOSOrganization.mockResolvedValue({ id: 'workos-organization-id' } as Awaited<
      ReturnType<typeof getWorkOSOrganization>
    >);
  });

  it('should send magic link for valid email with valid JWT', async () => {
    const request = createRequest({ email: 'user@example.com' });
    const response = await POST(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({
      success: true,
      message: 'Magic link sent to your email',
    });

    expect(mockVerifyTurnstileJWT).toHaveBeenCalledWith('magic-link', 'magic-link');
    expect(response.cookies.get('turnstile_jwt')?.value).toBe('');
    expect(mockCheckRateLimit).toHaveBeenCalledWith('magic-link-email', {
      headers: { host: 'localhost:3000', 'x-forwarded-for': '', 'x-real-ip': '' },
      rateLimitKey: expect.stringMatching(/^magic-link-email:[A-Za-z0-9_-]+$/),
    });
    expect(mockCreateMagicLinkToken).toHaveBeenCalledWith('user@example.com');
    expect(mockSendMagicLinkEmail).toHaveBeenCalledWith(mockMagicLinkToken, undefined);
  });

  it('clears the spent verification cookie when a later step throws', async () => {
    mockCreateMagicLinkToken.mockRejectedValue(new Error('token store unavailable'));

    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'An internal error occurred. Please try again later.',
    });
    expect(response.cookies.get('turnstile_jwt')?.value).toBe('');
  });

  it.each([
    '/users/after-sign-in',
    '/users/after-sign-in?callbackPath=%2Fprofile&utm_source=test',
    '/profile',
  ])('accepts and forwards a valid callbackUrl: %s', async callbackUrl => {
    const response = await POST(createRequest({ email: 'user@example.com', callbackUrl }));

    expect(response.status).toBe(200);
    expect(mockSendMagicLinkEmail).toHaveBeenCalledWith(mockMagicLinkToken, callbackUrl);
  });

  it.each([
    'https://evil.example/steal',
    '//evil.example/steal',
    '/api/auth/pending-link/complete',
    '/admin/api/secrets',
    '/admin/secrets/../api/x',
    '/profile#fragment',
    '/profile\n',
    `/${'a'.repeat(2048)}`,
  ])('rejects invalid callbackUrl before Turnstile or email: %s', async callbackUrl => {
    const response = await POST(createRequest({ email: 'user@example.com', callbackUrl }));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'Invalid request data' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  it('refuses a cross-origin request before checking Turnstile or sending an email', async () => {
    const response = await POST(
      createRequest({ email: 'user@example.com' }, 'https://other.example')
    );

    expect(response.status).toBe(403);
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  it.each(['cross-site', 'same-site', 'none'])(
    'refuses a host-matching Origin that Fetch Metadata reports as %s',
    async fetchSite => {
      const response = await POST(
        createRequest({ email: 'user@example.com' }, 'http://localhost:3000', fetchSite)
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'INVALID_ORIGIN' });
      expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
      expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
    }
  );

  it('admits a same-origin request without an Origin on its Fetch Metadata', async () => {
    const response = await POST(createRequest({ email: 'user@example.com' }, null, 'same-origin'));

    expect(response.status).toBe(200);
    expect(mockSendMagicLinkEmail).toHaveBeenCalledWith(mockMagicLinkToken, undefined);
  });

  it('refuses a request that carries neither Origin nor Fetch Metadata', async () => {
    const response = await POST(createRequest({ email: 'user@example.com' }, null));

    expect(response.status).toBe(403);
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  describe('while email signups are disabled', () => {
    beforeEach(() => {
      process.env.EMAIL_SIGNUPS_ENABLED = 'false';
    });
    afterEach(() => {
      process.env.EMAIL_SIGNUPS_ENABLED = 'true';
    });

    it('masks the disabled signup without creating a token', async () => {
      const response = await POST(createRequest({ email: 'new@example.com' }));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        success: true,
        message: 'Magic link sent to your email',
      });
      expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
      expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
    });

    it('still sends a magic link to an existing user', async () => {
      mockFindUserByNormalizedEmail.mockResolvedValue({
        id: 'existing-user',
        google_user_email: 'user@example.com',
      } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);

      const response = await POST(createRequest({ email: 'user@example.com' }));

      expect(response.status).toBe(200);
      expect(mockCreateMagicLinkToken).toHaveBeenCalledWith('user@example.com');
      expect(mockSendMagicLinkEmail).toHaveBeenCalled();
    });
  });

  it('rejects magic links for an SSO-protected domain before creating a token', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'sso-organization-id',
      workosOrganizationId: null,
    });

    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Sign in with your organization SSO provider.',
      ssoOrganizationId: 'workos-organization-id',
    });
    expect(mockGetWorkOSOrganization).toHaveBeenCalledWith('example.com');
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
    const cookie = response.cookies.get('turnstile_jwt');
    expect(cookie?.value).toBeTruthy();
    const payload = JSON.parse(
      Buffer.from((cookie?.value ?? '').split('.')[1] ?? '', 'base64url').toString()
    ) as { action?: string; exp?: number };
    expect(payload.action).toBe('oauth');
    expect(payload.exp).toBe(turnstileExpiresAt);
  });

  it('fails closed when WorkOS is missing for an SSO-protected domain', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'sso-organization-id',
      workosOrganizationId: null,
    });
    mockGetWorkOSOrganization.mockResolvedValue(null);

    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'SSO configuration error. Contact your administrator.',
    });
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  it('uses an existing account primary domain for SSO enforcement', async () => {
    mockFindUserByNormalizedEmail.mockResolvedValue({
      id: 'existing-user-id',
      google_user_email: 'user@company.com',
    } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'required',
      domain: 'company.com',
      sourceOrganizationId: 'sso-organization-id',
      workosOrganizationId: null,
    });

    const response = await POST(createRequest({ email: 'user@personal.example' }));

    expect(response.status).toBe(403);
    expect(mockResolveSsoAuthorityForDomain).toHaveBeenCalledWith('company.com');
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
  });

  it('fails closed when the SSO authority is misconfigured', async () => {
    mockResolveSsoAuthorityForDomain.mockResolvedValue({
      status: 'misconfigured',
      domain: 'example.com',
      reason: 'ambiguous_domain',
    });

    const response = await POST(createRequest({ email: 'user@example.com' }));

    expect(response.status).toBe(503);
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
  });

  it('should return 429 when the email address is rate limited', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    const response = await POST(createRequest({ email: 'user@example.com' }));
    const data = await response.json();

    expect(response.status).toBe(429);
    expect(data).toEqual({
      success: false,
      error: 'Rate limit exceeded. Please try again later.',
    });
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  it('should use the same rate limit key for different email casing', async () => {
    mockFindUserByNormalizedEmail.mockResolvedValue({
      id: 'existing-user-id',
      google_user_email: 'user@example.com',
    } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);

    await POST(createRequest({ email: 'User@Example.com' }));
    await POST(createRequest({ email: 'user@example.com' }));

    expect(mockCheckRateLimit).toHaveBeenCalledTimes(4);
    const firstKey = mockCheckRateLimit.mock.calls[0]?.[1]?.rateLimitKey;
    const secondKey = mockCheckRateLimit.mock.calls[2]?.[1]?.rateLimitKey;
    expect(firstKey).toEqual(expect.stringMatching(/^magic-link-email:[A-Za-z0-9_-]+$/));
    expect(secondKey).toBe(firstKey);
  });

  it('uses the same rate limit key for aliases of the same mailbox', async () => {
    await POST(createRequest({ email: 'te.st+first@gmail.com' }));
    await POST(createRequest({ email: 'test+second@googlemail.com' }));

    const firstKey = mockCheckRateLimit.mock.calls[0]?.[1]?.rateLimitKey;
    const secondKey = mockCheckRateLimit.mock.calls[2]?.[1]?.rateLimitKey;
    expect(secondKey).toBe(firstKey);
  });

  it('should reject request with invalid Turnstile JWT', async () => {
    const errorResponse = NextResponse.json(
      { error: 'Security verification required' },
      { status: 401 }
    );

    mockVerifyTurnstileJWT.mockResolvedValue({
      success: false,
      response: errorResponse,
    });

    const response = await POST(createRequest({ email: 'user@example.com' }));
    const data = await response.json();

    expect(response.status).toBe(401);
    expect(data).toEqual({ error: 'Security verification required' });
    expect(mockCheckRateLimit).not.toHaveBeenCalled();
    expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
    expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
  });

  it('should reject request with invalid email format', async () => {
    const response = await POST(createRequest({ email: 'not-an-email' }));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'Invalid request data' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  it('should reject request with missing email', async () => {
    const response = await POST(createRequest({}));
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'Invalid request data' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  it('should return 400 for malformed JSON body', async () => {
    const request = new NextRequest('http://localhost:3000/api/auth/magic-link', {
      method: 'POST',
      body: 'not-json{',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Host: 'localhost:3000',
      },
    });
    const response = await POST(request);
    const data = await response.json();

    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'Invalid request data' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  it('should validate email format before checking Turnstile', async () => {
    // This test verifies the current behavior: email validation happens first
    // This is correct - we should fail fast on invalid request format
    const errorResponse = NextResponse.json(
      { error: 'Security verification required' },
      { status: 401 }
    );

    mockVerifyTurnstileJWT.mockResolvedValue({
      success: false,
      response: errorResponse,
    });

    const response = await POST(createRequest({ email: 'not-an-email' }));
    const data = await response.json();

    // Email validation fails first with 400, Turnstile check never runs
    expect(response.status).toBe(400);
    expect(data).toEqual({ success: false, error: 'Invalid request data' });
    expect(mockVerifyTurnstileJWT).not.toHaveBeenCalled();
  });

  describe('magic link signup email validation', () => {
    it.each(['User@Example.com', 'user+tag@example.com', 'user@example.zzz'])(
      'masks signup rejection for %s without sending',
      async email => {
        const response = await POST(createRequest({ email }));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          success: true,
          message: 'Magic link sent to your email',
        });
        expect(mockCreateMagicLinkToken).not.toHaveBeenCalled();
        expect(mockSendMagicLinkEmail).not.toHaveBeenCalled();
      }
    );

    it('should allow uppercase email for existing users (sign-in)', async () => {
      mockFindUserByNormalizedEmail.mockResolvedValue({
        id: 'existing-user-id',
        google_user_email: 'User@Example.com',
      } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);

      const response = await POST(createRequest({ email: 'User@Example.com' }));
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(mockCreateMagicLinkToken).toHaveBeenCalledWith('User@Example.com');
    });

    it('should allow email with + for existing users (sign-in)', async () => {
      mockFindUserByNormalizedEmail.mockResolvedValue({
        id: 'existing-user-id',
        google_user_email: 'user+tag@example.com',
      } as Awaited<ReturnType<typeof findUserByNormalizedEmail>>);

      const response = await POST(createRequest({ email: 'user+tag@example.com' }));
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(mockCreateMagicLinkToken).toHaveBeenCalledWith('user+tag@example.com');
    });

    it('should allow valid lowercase email without + for new users', async () => {
      mockFindUserByNormalizedEmail.mockResolvedValue(undefined); // New user

      const response = await POST(createRequest({ email: 'user@example.com' }));
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(mockCreateMagicLinkToken).toHaveBeenCalledWith('user@example.com');
    });
  });
});
