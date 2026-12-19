import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { CLAUDE_OIDC_ISSUER } from '@kilocode/web-shared/lib/auth/claude/config';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { WebAuthorityHoldUnavailable } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

const mockVerifyInternalServiceCall = jest.fn();
const mockWebAccountCopyEnabled = jest.fn(() => true);
const mockFindUserById = jest.fn();
const mockAuthorizeSignInMethodChange = jest.fn();
const mockIsEmailBlacklisted = jest.fn<Promise<boolean>, [string]>(async () => false);
const mockLinkAccountToExistingUser = jest.fn();
const mockSettleMirror = jest.fn();

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: (...args: unknown[]) => mockVerifyInternalServiceCall(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-config', () => ({
  webAccountCopyEnabled: () => mockWebAccountCopyEnabled(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));
jest.mock('@/lib/auth/sign-in-method-change', () => ({
  authorizeSignInMethodChange: (...args: unknown[]) => mockAuthorizeSignInMethodChange(...args),
}));
jest.mock('@kilocode/web-shared/lib/blacklist-domains-config', () => ({
  isEmailBlacklisted: (email: string) => mockIsEmailBlacklisted(email),
}));
jest.mock('@/lib/user', () => ({
  linkAccountToExistingUser: (...args: unknown[]) => mockLinkAccountToExistingUser(...args),
}));
jest.mock('@/lib/auth/uts-signin-settle', () => ({
  settleMirror: (...args: unknown[]) => mockSettleMirror(...args),
}));

import { POST } from './route';

const USER = defineTestUser({ id: 'user-link-1', google_user_email: 'owner@example.com' });

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost:3000/api/internal/uts/sign-in/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockWebAccountCopyEnabled.mockReturnValue(true);
  mockVerifyInternalServiceCall.mockResolvedValue({
    ok: true,
    deployment: { environment: 'production' },
  });
  mockFindUserById.mockResolvedValue(USER);
  mockAuthorizeSignInMethodChange.mockResolvedValue(null);
  mockIsEmailBlacklisted.mockResolvedValue(false);
  mockLinkAccountToExistingUser.mockResolvedValue({ success: true, user: USER });
  mockSettleMirror.mockResolvedValue({ outcome: 'ready', accountId: USER.id });
});

describe('POST /api/internal/uts/sign-in/link', () => {
  it('returns 404 when web account copy is disabled', async () => {
    mockWebAccountCopyEnabled.mockReturnValue(false);
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '998877',
        email: 'octo@example.com',
        emailVerified: true,
        observedAt: '2026-12-19T01:00:00.000Z',
      })
    );
    expect(res.status).toBe(404);
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('links GitHub, stores uts_import_proof, forwards client IP, and settles mirror', async () => {
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '998877',
        email: 'octo@example.com',
        emailVerified: true,
        clientId: 'gh-client-1',
        name: 'Octocat',
        observedAt: '2026-12-19T01:00:00.000Z',
        clientIp: '203.0.113.10',
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'linked' });
    expect(mockLinkAccountToExistingUser).toHaveBeenCalledWith(
      USER.id,
      expect.objectContaining({
        provider: 'github',
        provider_account_id: '998877',
        google_user_email: 'octo@example.com',
      }),
      undefined,
      expect.objectContaining({
        utsImportProof: expect.objectContaining({
          provider: 'github',
          providerAccountId: '998877',
          verifiedEmail: 'octo@example.com',
        }),
        auditRequest: { route: '/api/internal/uts/sign-in/link', ip: '203.0.113.10' },
      })
    );
    expect(mockSettleMirror).toHaveBeenCalledWith({
      subject: USER.id,
      sso: false,
      expected: { provider: 'github', subject: '998877' },
    });
  });

  it('maps anthropic to claude and openai with issuer-qualified provider_account_id', async () => {
    await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'anthropic',
        subject: 'anth-sub-1',
        email: 'owner@example.com',
        emailVerified: true,
        clientId: 'claude-client-1',
        observedAt: '2026-12-19T01:00:00.000Z',
      })
    );
    expect(mockLinkAccountToExistingUser).toHaveBeenLastCalledWith(
      USER.id,
      expect.objectContaining({
        provider: 'claude',
        provider_account_id: `${CLAUDE_OIDC_ISSUER}#anth-sub-1`,
      }),
      undefined,
      expect.anything()
    );

    await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'openai',
        subject: 'oai-sub-2',
        email: 'owner@example.com',
        emailVerified: true,
        clientId: 'oai-client-1',
        observedAt: '2026-12-19T01:00:00.000Z',
      })
    );
    expect(mockLinkAccountToExistingUser).toHaveBeenLastCalledWith(
      USER.id,
      expect.objectContaining({
        provider: 'openai',
        provider_account_id: `${OPENAI_ISSUER}#oai-sub-2`,
      }),
      undefined,
      expect.anything()
    );
  });

  it('returns sso_required when SSO policy forbids adding the method', async () => {
    mockAuthorizeSignInMethodChange.mockResolvedValue('ssoLinkNotAllowed');
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '1234',
        email: 'owner@example.com',
        emailVerified: true,
        observedAt: '2026-12-19T01:00:00.000Z',
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'sso_required' });
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('maps conflict, hold, and blocked account outcomes cleanly', async () => {
    mockLinkAccountToExistingUser.mockResolvedValueOnce({
      success: false,
      error: 'ACCOUNT-ALREADY-LINKED',
    });
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '1',
            email: 'a@example.com',
            emailVerified: true,
            observedAt: '2026-12-19T01:00:00.000Z',
          })
        )
      ).json()
    ).toEqual({ outcome: 'method_in_use' });

    mockLinkAccountToExistingUser.mockResolvedValueOnce({
      success: false,
      error: 'PROVIDER-ALREADY-LINKED',
    });
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '2',
            email: 'a@example.com',
            emailVerified: true,
            observedAt: '2026-12-19T01:00:00.000Z',
          })
        )
      ).json()
    ).toEqual({ outcome: 'provider_already_linked' });

    mockLinkAccountToExistingUser.mockRejectedValueOnce(new WebAuthorityHoldUnavailable());
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '3',
            email: 'a@example.com',
            emailVerified: true,
            observedAt: '2026-12-19T01:00:00.000Z',
          })
        )
      ).json()
    ).toEqual({ outcome: 'retry' });

    mockFindUserById.mockResolvedValueOnce({
      ...USER,
      blocked_reason: 'abuse',
      blocked_at: '2026-12-19T00:00:00.000Z',
    });
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '4',
            email: 'a@example.com',
            emailVerified: true,
            observedAt: '2026-12-19T01:00:00.000Z',
          })
        )
      ).json()
    ).toEqual({ outcome: 'refused', reason: 'account_blocked' });
  });
});
