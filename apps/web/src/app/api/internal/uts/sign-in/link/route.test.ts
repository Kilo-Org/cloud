import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import type * as UtsSignupImport from '@/lib/auth/uts-signup-import';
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
const mockCaptureException = jest.fn();
const mockReadContinuity = jest.fn<Promise<AccountImportContinuityRead>, []>();
const mockCreateContinuityReader = jest.fn(() => mockReadContinuity);
const mockPlanLinkImport = jest.fn();

jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: (...args: unknown[]) => mockVerifyInternalServiceCall(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-config', () => ({
  webAccountCopyEnabled: () => mockWebAccountCopyEnabled(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-provider-registration', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/account-import-provider-registration'),
  createUtsImportContinuityReader: () => mockCreateContinuityReader(),
}));
jest.mock('@/lib/auth/uts-signup-import', () => {
  const actual = jest.requireActual<typeof UtsSignupImport>('@/lib/auth/uts-signup-import');
  return {
    ...actual,
    planLinkImport: (...args: Parameters<typeof actual.planLinkImport>) =>
      mockPlanLinkImport(...args),
  };
});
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
const recentObservedAt = () => new Date().toISOString();

function makeRequest(body: Record<string, unknown>) {
  return new Request('http://localhost:3000/api/internal/uts/sign-in/link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function drainMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

const LINK_BODY = {
  accountId: USER.id,
  provider: 'github',
  subject: '998877',
  email: 'octo@example.com',
  emailVerified: true,
  clientId: 'github-client-1',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockWebAccountCopyEnabled.mockReturnValue(true);
  mockVerifyInternalServiceCall.mockResolvedValue({
    ok: true,
    deployment: { environment: 'production' },
  });
  mockFindUserById.mockResolvedValue(USER);
  mockAuthorizeSignInMethodChange.mockResolvedValue({ refusal: null, ssoAuthority: null });
  mockIsEmailBlacklisted.mockResolvedValue(false);
  mockLinkAccountToExistingUser.mockResolvedValue({ success: true, user: USER });
  mockSettleMirror.mockResolvedValue({ outcome: 'ready', accountId: USER.id });
  mockCreateContinuityReader.mockImplementation(() => mockReadContinuity);
  mockPlanLinkImport.mockImplementation((...args: unknown[]) => {
    const actual = jest.requireActual<typeof UtsSignupImport>('@/lib/auth/uts-signup-import');
    return actual.planLinkImport(...(args as Parameters<typeof actual.planLinkImport>));
  });
  mockReadContinuity.mockResolvedValue({
    status: 'read',
    registrations: {
      anthropic: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'same_registration',
          legacy: { issuer: CLAUDE_OIDC_ISSUER, clientId: 'claude-client-1', teamId: null },
          uts: { issuer: CLAUDE_OIDC_ISSUER, clientId: 'claude-client-1', teamId: null },
          utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
          evidence: 'test-evidence',
        },
      },
      openai: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'same_registration',
          legacy: { issuer: OPENAI_ISSUER, clientId: 'openai-client-1', teamId: null },
          uts: { issuer: OPENAI_ISSUER, clientId: 'openai-client-1', teamId: null },
          utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
          evidence: 'test-evidence',
        },
      },
      anaconda: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'public_oidc_subject',
          legacy: {
            issuer: 'https://auth.anaconda.com/api/auth',
            clientId: 'anaconda-web-client',
            teamId: null,
          },
          uts: {
            issuer: 'https://auth.anaconda.com/api/auth',
            clientId: 'anaconda-uts-client',
            teamId: null,
          },
          utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
          evidence: 'test-evidence',
        },
      },
    },
  });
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
        clientId: 'github-client-1',
        observedAt: recentObservedAt(),
      })
    );
    expect(res.status).toBe(404);
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('links an OAuth method with UTS import proof, explicit notice context, and settles the mirror', async () => {
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '998877',
        email: 'octo@example.com',
        emailVerified: true,
        clientId: 'github-client-1',
        name: 'Octo Cat',
        imageUrl: 'https://avatars.githubusercontent.com/u/998877',
        observedAt: recentObservedAt(),
        clientIp: '198.51.100.7',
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
        google_user_name: 'Octo Cat',
      }),
      undefined,
      expect.objectContaining({
        auditRequest: { route: '/api/internal/uts/sign-in/link', ip: '198.51.100.7' },
        existingUser: USER,
        noticeRequest: expect.objectContaining({
          actor: 'owner',
          ip: '198.51.100.7',
          location: null,
          device: null,
        }),
        utsImportProof: expect.objectContaining({
          provider: 'github',
          providerAccountId: '998877',
          subject: '998877',
          issuer: 'https://github.com/login/oauth',
          clientId: 'github-client-1',
          verifiedEmail: 'octo@example.com',
          sourceEnvironment: 'production',
        }),
      })
    );
    expect(mockSettleMirror).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: USER.id,
        sso: false,
        expected: { provider: 'github', subject: '998877' },
      })
    );
  });

  it('never writes an unproven email or substitutes the primary email on non-Anaconda methods', async () => {
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: 'unverified-sub',
        email: 'unverified@example.com',
        emailVerified: false,
        clientId: 'github-client-1',
        observedAt: recentObservedAt(),
      })
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'linked' });
    expect(mockLinkAccountToExistingUser).toHaveBeenCalledWith(
      USER.id,
      expect.objectContaining({
        provider: 'github',
        provider_account_id: 'unverified-sub',
        google_user_email: '',
      }),
      undefined,
      expect.objectContaining({
        existingUser: USER,
        utsImportProof: expect.objectContaining({
          verifiedEmail: null,
        }),
      })
    );
  });

  it('refuses Anaconda links with unverified or missing email without writing any row', async () => {
    for (const payload of [
      { email: 'person@example.com', emailVerified: false },
      { email: null, emailVerified: false },
      { email: null, emailVerified: true },
    ]) {
      const res = await POST(
        makeRequest({
          accountId: USER.id,
          provider: 'anaconda',
          subject: 'ana-sub-1',
          ...payload,
          clientId: 'anaconda-uts-client',
          observedAt: recentObservedAt(),
        })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'refused', reason: 'email_unverified' });
    }
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('refuses continuity-unqualified methods before writing any DB row', async () => {
    // OpenAI requires continuity approval; without UTS_ACCOUNT_IMPORT_PROVIDERS approval, refuse.
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'openai',
        subject: 'oai-sub-1',
        email: 'owner@example.com',
        emailVerified: true,
        clientId: 'oai-client-unapproved',
        observedAt: recentObservedAt(),
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; reason?: string };
    expect(body.outcome).toBe('refused');
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('qualifies Claude subjects with CLAUDE_OIDC_ISSUER when continuity is approved', async () => {
    const prior = process.env;
    process.env = {
      ...prior,
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      UTS_BROWSER_SESSIONS: 'on',
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'claude',
      CLAUDE_SIGN_IN_CLIENT_ID: 'claude-client-1',
    };
    try {
      const res = await POST(
        makeRequest({
          accountId: USER.id,
          provider: 'anthropic',
          subject: 'claude-sub-1',
          email: 'owner@example.com',
          emailVerified: true,
          clientId: 'claude-client-1',
          observedAt: recentObservedAt(),
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'linked' });
      expect(mockLinkAccountToExistingUser).toHaveBeenCalledWith(
        USER.id,
        expect.objectContaining({
          provider: 'claude',
          provider_account_id: `${CLAUDE_OIDC_ISSUER}#claude-sub-1`,
        }),
        undefined,
        expect.objectContaining({
          existingUser: USER,
          utsImportProof: expect.objectContaining({
            provider: 'claude',
            issuer: CLAUDE_OIDC_ISSUER,
            subject: 'claude-sub-1',
          }),
        })
      );
    } finally {
      process.env = prior;
    }
  });

  it('qualifies OpenAI subjects with OPENAI_ISSUER when continuity is approved', async () => {
    const prior = process.env;
    process.env = {
      ...prior,
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      UTS_BROWSER_SESSIONS: 'on',
      UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
      OPENAI_CLIENT_ID: 'openai-client-1',
    };
    try {
      const res = await POST(
        makeRequest({
          accountId: USER.id,
          provider: 'openai',
          subject: 'oai-sub-1',
          email: 'owner@example.com',
          emailVerified: true,
          clientId: 'openai-client-1',
          observedAt: recentObservedAt(),
        })
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'linked' });
      expect(mockLinkAccountToExistingUser).toHaveBeenCalledWith(
        USER.id,
        expect.objectContaining({
          provider: 'openai',
          provider_account_id: `${OPENAI_ISSUER}#oai-sub-1`,
        }),
        undefined,
        expect.objectContaining({
          existingUser: USER,
          utsImportProof: expect.objectContaining({
            provider: 'openai',
            issuer: OPENAI_ISSUER,
            subject: 'oai-sub-1',
          }),
        })
      );
    } finally {
      process.env = prior;
    }
  });

  it('returns sso_required when organization SSO policy forbids linking the provider', async () => {
    mockAuthorizeSignInMethodChange.mockResolvedValue({
      refusal: 'ssoLinkNotAllowed',
      ssoAuthority: null,
    });
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '998877',
        email: 'octo@example.com',
        emailVerified: true,
        clientId: 'github-client-1',
        observedAt: recentObservedAt(),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: 'sso_required' });
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('maps ACCOUNT-ALREADY-LINKED, PROVIDER-ALREADY-LINKED, and WebAuthorityHoldUnavailable cleanly', async () => {
    const base = {
      accountId: USER.id,
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      observedAt: recentObservedAt(),
    };

    mockLinkAccountToExistingUser.mockResolvedValueOnce({
      success: false,
      error: 'ACCOUNT-ALREADY-LINKED',
    });
    expect(await (await POST(makeRequest(base))).json()).toEqual({ outcome: 'method_in_use' });

    mockLinkAccountToExistingUser.mockResolvedValueOnce({
      success: false,
      error: 'PROVIDER-ALREADY-LINKED',
    });
    expect(await (await POST(makeRequest(base))).json()).toEqual({
      outcome: 'provider_already_linked',
    });

    mockLinkAccountToExistingUser.mockRejectedValueOnce(new WebAuthorityHoldUnavailable('hold'));
    expect(await (await POST(makeRequest(base))).json()).toEqual({ outcome: 'retry' });
  });

  it('propagates settleMirror retry and refusal outcomes instead of returning false linked', async () => {
    const base = {
      accountId: USER.id,
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      observedAt: recentObservedAt(),
    };

    mockSettleMirror.mockResolvedValueOnce({ outcome: 'retry' });
    expect(await (await POST(makeRequest(base))).json()).toEqual({ outcome: 'retry' });

    mockSettleMirror.mockResolvedValueOnce({ outcome: 'refused', reason: 'unsupported_snapshot' });
    expect(await (await POST(makeRequest(base))).json()).toEqual({
      outcome: 'refused',
      reason: 'unsupported_snapshot',
    });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);

    mockSettleMirror.mockRejectedValueOnce(new Error('network blip'));
    expect(await (await POST(makeRequest(base))).json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'UTS sign-in link mirror settlement failed' }),
      {
        tags: { operation: 'uts_sign_in_link', provider: 'github', stage: 'settle_mirror' },
        extra: { error: { name: 'Error' } },
      }
    );
  });

  it('reports sanitized settleMirror exceptions without leaking sensitive details', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const base = {
      accountId: USER.id,
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      observedAt: recentObservedAt(),
    };

    const sensitiveError = Object.assign(new Error('token=secret-account-token'), {
      name: 'Bad Name!',
      status: 503,
      cause: { code: 'UPSTREAM_TIMEOUT' },
    });
    mockSettleMirror.mockRejectedValueOnce(sensitiveError);
    let res = await POST(makeRequest(base));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'UTS sign-in link mirror settlement failed' }),
      {
        tags: { operation: 'uts_sign_in_link', provider: 'github', stage: 'settle_mirror' },
        extra: { error: { name: 'Error', status: 503, code: 'UPSTREAM_TIMEOUT' } },
      }
    );

    const subclassError = Object.assign(new Error('secret-message'), {
      name: 'TimeoutError',
      code: 'unsafe code!',
    });
    mockSettleMirror.mockRejectedValueOnce(subclassError);
    res = await POST(makeRequest(base));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'UTS sign-in link mirror settlement failed' }),
      {
        tags: { operation: 'uts_sign_in_link', provider: 'github', stage: 'settle_mirror' },
        extra: { error: { name: 'TimeoutError' } },
      }
    );

    mockSettleMirror.mockRejectedValueOnce('secret raw string rejection');
    res = await POST(makeRequest(base));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'UTS sign-in link mirror settlement failed' }),
      {
        tags: { operation: 'uts_sign_in_link', provider: 'github', stage: 'settle_mirror' },
        extra: { error: { name: 'string' } },
      }
    );

    expect(mockCaptureException).toHaveBeenCalledTimes(3);
    const serializedCalls = JSON.stringify(mockCaptureException.mock.calls);
    expect(serializedCalls).not.toContain('secret-account-token');
    expect(serializedCalls).not.toContain('secret-message');
    expect(serializedCalls).not.toContain('secret raw string rejection');
    expect(serializedCalls).not.toContain('unsafe code!');
    expect(serializedCalls).not.toContain(USER.id);
    expect(serializedCalls).not.toContain('octo@example.com');
    expect(serializedCalls).not.toContain('998877');

    expect(warn).toHaveBeenCalledTimes(3);
    const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toEqual([
      {
        event: 'uts.sign_in_link.settle_error',
        provider: 'github',
        error: { name: 'Error', status: 503, code: 'UPSTREAM_TIMEOUT' },
      },
      {
        event: 'uts.sign_in_link.settle_error',
        provider: 'github',
        error: { name: 'TimeoutError' },
      },
      {
        event: 'uts.sign_in_link.settle_error',
        provider: 'github',
        error: { name: 'string' },
      },
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret');
    warn.mockRestore();
  });

  it('refuses blocked or missing accounts without writing', async () => {
    mockFindUserById.mockResolvedValueOnce(null);
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '998877',
            email: null,
            emailVerified: false,
            clientId: 'github-client-1',
            observedAt: recentObservedAt(),
          })
        )
      ).json()
    ).toEqual({ outcome: 'refused', reason: 'account_not_found' });

    mockFindUserById.mockResolvedValueOnce(
      defineTestUser({
        id: USER.id,
        blocked_at: '2026-12-01T00:00:00.000Z',
        blocked_reason: 'spam',
      })
    );
    expect(
      await (
        await POST(
          makeRequest({
            accountId: USER.id,
            provider: 'github',
            subject: '998877',
            email: 'octo@example.com',
            emailVerified: true,
            clientId: 'github-client-1',
            observedAt: recentObservedAt(),
          })
        )
      ).json()
    ).toEqual({ outcome: 'refused', reason: 'account_blocked' });
  });

  it('refuses stale (>10m) and future (>60s) observedAt timestamps without writing', async () => {
    const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    for (const observedAt of [stale, future]) {
      const res = await POST(
        makeRequest({
          accountId: USER.id,
          provider: 'github',
          subject: 'skew-sub',
          email: 'octo@example.com',
          emailVerified: true,
          clientId: 'github-client-1',
          observedAt,
        })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ outcome: 'refused', reason: 'proof_unavailable' });
    }
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('returns 503 retry and reports to Sentry when an unexpected dependency error escapes', async () => {
    mockFindUserById.mockRejectedValueOnce(new Error('pg pool timeout'));
    const res = await POST(
      makeRequest({
        accountId: USER.id,
        provider: 'github',
        subject: '998877',
        email: 'octo@example.com',
        emailVerified: true,
        clientId: 'github-client-1',
        observedAt: recentObservedAt(),
      })
    );

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('starts planLinkImport before preflight gates finish and reuses the shared continuity reader', async () => {
    const pendingUser = deferred<typeof USER | null>();
    mockFindUserById.mockReturnValueOnce(pendingUser.promise);

    const responsePromise = POST(makeRequest({ ...LINK_BODY, observedAt: recentObservedAt() }));
    await drainMicrotasks();

    expect(mockPlanLinkImport).toHaveBeenCalledTimes(1);
    expect(mockCreateContinuityReader).toHaveBeenCalledTimes(1);
    expect(mockPlanLinkImport).toHaveBeenCalledWith(
      expect.objectContaining({ subject: '998877' }),
      { readContinuity: mockReadContinuity }
    );
    expect(mockAuthorizeSignInMethodChange).not.toHaveBeenCalled();

    pendingUser.resolve(USER);
    const response = await responsePromise;
    expect(await response.json()).toEqual({ outcome: 'linked' });
    expect(mockSettleMirror).toHaveBeenCalledWith(
      expect.objectContaining({ readContinuity: mockReadContinuity })
    );
  });

  it('handles an early planning rejection without unhandled rejections and preserves refusal precedence', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const pendingUser = deferred<typeof USER | null>();
      mockFindUserById.mockReturnValueOnce(pendingUser.promise);
      mockPlanLinkImport.mockRejectedValueOnce(new Error('early planning failure'));
      mockAuthorizeSignInMethodChange.mockResolvedValue({
        refusal: 'ssoLinkNotAllowed',
        ssoAuthority: null,
      });

      const responsePromise = POST(makeRequest({ ...LINK_BODY, observedAt: recentObservedAt() }));
      await drainMicrotasks();
      expect(mockPlanLinkImport).toHaveBeenCalledTimes(1);

      pendingUser.resolve(USER);
      const response = await responsePromise;
      expect(await response.json()).toEqual({ outcome: 'sso_required' });
      await drainMicrotasks();

      expect(unhandled).toEqual([]);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not start import planning when observedAt is invalid and preserves earlier refusal precedence', async () => {
    const stale = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    mockFindUserById.mockResolvedValueOnce(null);
    const missing = await POST(makeRequest({ ...LINK_BODY, observedAt: stale }));
    expect(await missing.json()).toEqual({ outcome: 'refused', reason: 'account_not_found' });
    expect(mockPlanLinkImport).not.toHaveBeenCalled();
    expect(mockCreateContinuityReader).not.toHaveBeenCalled();

    const unavailable = await POST(makeRequest({ ...LINK_BODY, observedAt: stale }));
    expect(await unavailable.json()).toEqual({ outcome: 'refused', reason: 'proof_unavailable' });
    expect(mockPlanLinkImport).not.toHaveBeenCalled();
    expect(mockCreateContinuityReader).not.toHaveBeenCalled();
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('propagates a planning rejection to the retry handler after all preflight gates pass', async () => {
    mockPlanLinkImport.mockRejectedValueOnce(new Error('planning failed'));
    const response = await POST(makeRequest({ ...LINK_BODY, observedAt: recentObservedAt() }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ outcome: 'retry' });
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockLinkAccountToExistingUser).not.toHaveBeenCalled();
  });

  it('returns 413 when the POST body exceeds the byte bound', async () => {
    const res = await POST(makeRequest({ pad: 'x'.repeat(33 * 1024) }));

    expect(res.status).toBe(413);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(mockFindUserById).not.toHaveBeenCalled();
  });
});
