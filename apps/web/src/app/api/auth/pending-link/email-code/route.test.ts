jest.mock('@/lib/auth/pending-link', () => ({
  getPendingLinkBySecret: jest.fn(),
  issuePendingLinkEmailCode: jest.fn(),
  readPendingLinkSecret: jest.fn(),
  releaseEmailCodeSend: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens', () => ({
  deleteSignInCode: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendAccountLinkCodeEmail: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));
jest.mock('@/lib/auth/email-signin-eligibility', () => ({
  checkDomainSignInEligibility: jest.fn(),
  isSendBudgetRefused: jest.fn(),
}));
jest.mock('@/lib/user', () => {
  const actual = jest.requireActual('@/lib/user') as Record<string, unknown>;
  const actualMailbox = actual.accountMailboxProofStanding as (...args: unknown[]) => unknown;
  return {
    ...actual,
    accountMailboxProofStanding: jest.fn((...args: unknown[]) => actualMailbox(...args)),
  };
});

import { eq } from 'drizzle-orm';
import { PENDING_LINK_FAILURES } from '@kilocode/app-shared/auth';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { uts_web_authority_versions } from '@kilocode/db/schema';
import { POST } from './route';
import {
  getPendingLinkBySecret,
  issuePendingLinkEmailCode,
  readPendingLinkSecret,
  releaseEmailCodeSend,
} from '@/lib/auth/pending-link';
import { deleteSignInCode } from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { sendAccountLinkCodeEmail } from '@kilocode/web-shared/lib/email';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { accountMailboxProofStanding } from '@/lib/user';
import {
  checkDomainSignInEligibility,
  isSendBudgetRefused,
} from '@/lib/auth/email-signin-eligibility';
import { AUTH_REFUSAL_CODES } from '@/lib/auth/refusal-codes';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockIssue = jest.mocked(issuePendingLinkEmailCode);
const mockRelease = jest.mocked(releaseEmailCodeSend);
const mockDeleteCode = jest.mocked(deleteSignInCode);
const mockSend = jest.mocked(sendAccountLinkCodeEmail);
const mockFindUser = jest.mocked(findUserById);
const mockMailbox = jest.mocked(accountMailboxProofStanding);
const mockDomain = jest.mocked(checkDomainSignInEligibility);
const mockBudget = jest.mocked(isSendBudgetRefused);

const liveRow = {
  id: 'pending-1',
  kilo_user_id: 'user-1',
  provider: 'github',
  email_code_allowed: true,
} as never;

const requestUrl = 'http://localhost:3000/api/auth/pending-link/email-code';
const appOrigin = new URL(requestUrl).origin;
const appHost = new URL(requestUrl).host;

function codeRequest(headers: Record<string, string> = {}) {
  return new Request(requestUrl, {
    method: 'POST',
    headers: { Origin: appOrigin, Host: appHost, ...headers },
  });
}

describe('POST /api/auth/pending-link/email-code', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue('secret-1');
    mockGetPending.mockResolvedValue(liveRow);
    mockFindUser.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'user@example.com',
      blocked_reason: null,
    } as never);
    mockDomain.mockResolvedValue({ ok: true, existingUser: true } as never);
    mockBudget.mockResolvedValue(false);
  });

  it('answers 429 TOO_MANY_CODES when the per-row send cap is spent', async () => {
    mockIssue.mockResolvedValue({ status: 'too_many_codes' });

    const response = await POST(codeRequest());

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: 'TOO_MANY_CODES' });
    expect(mockIssue).toHaveBeenCalledWith('secret-1', 'user@example.com');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('answers 404 EXPIRED when issuance finds the pending link no longer live', async () => {
    mockIssue.mockResolvedValue({ status: 'expired' });

    const response = await POST(codeRequest());

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: PENDING_LINK_FAILURES.expired });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses email codes once live quarantine withdraws the verified primary address', async () => {
    const userId = `pending-email-code-${crypto.randomUUID()}`;
    mockGetPending.mockResolvedValue({ ...(liveRow as object), kilo_user_id: userId } as never);
    mockFindUser.mockResolvedValue({
      id: userId,
      google_user_email: 'user@example.com',
      blocked_reason: null,
    } as never);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: userId,
      source_version: 5,
      mailbox_unconfirmed: true,
    });
    try {
      const response = await POST(codeRequest());

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
      expect(mockIssue).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, userId));
    }
  });

  it('refuses an account whose block timestamp is set', async () => {
    mockFindUser.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'user@example.com',
      blocked_at: '2026-01-15T12:00:00.000Z',
      blocked_reason: null,
    } as never);

    const response = await POST(codeRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'BLOCKED' });
    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('issues the code and send in one call, then sends the email', async () => {
    mockIssue.mockResolvedValue({ status: 'issued', code: '123456', challengeId: 'challenge-1' });
    mockSend.mockResolvedValue({ sent: true });

    const response = await POST(codeRequest());

    expect(response.status).toBe(200);
    expect(mockIssue).toHaveBeenCalledWith('secret-1', 'user@example.com');
    expect(mockRelease).not.toHaveBeenCalled();
    expect(mockDeleteCode).not.toHaveBeenCalled();
  });

  it('reads the user once and reuses it for mailbox and domain eligibility', async () => {
    mockIssue.mockResolvedValue({ status: 'issued', code: '123456', challengeId: 'challenge-1' });
    mockSend.mockResolvedValue({ sent: true });

    const response = await POST(codeRequest());

    expect(response.status).toBe(200);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
    const user = expect.objectContaining({
      id: 'user-1',
      google_user_email: 'user@example.com',
    });
    expect(mockMailbox).toHaveBeenCalledWith(expect.anything(), user);
    expect(mockDomain).toHaveBeenCalledWith('user@example.com', { knownExistingUser: user });
  });

  it('starts mailbox proof and domain eligibility together before either resolves', async () => {
    let resolveMailbox!: (value: { quarantined: boolean; verified: boolean }) => void;
    let resolveDomain!: (value: { ok: true; existingUser: boolean }) => void;
    mockMailbox.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMailbox = resolve;
        }) as never
    );
    mockDomain.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDomain = resolve;
        }) as never
    );
    mockIssue.mockResolvedValue({ status: 'issued', code: '123456', challengeId: 'challenge-1' });
    mockSend.mockResolvedValue({ sent: true });

    const pending = POST(codeRequest());
    for (
      let attempt = 0;
      attempt < 50 && (mockMailbox.mock.calls.length === 0 || mockDomain.mock.calls.length === 0);
      attempt++
    ) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    expect(mockMailbox).toHaveBeenCalledTimes(1);
    expect(mockDomain).toHaveBeenCalledTimes(1);

    resolveMailbox({ quarantined: false, verified: true });
    resolveDomain({ ok: true, existingUser: true });
    const response = await pending;

    expect(response.status).toBe(200);
  });

  it('refuses EMAIL_CODE_NOT_ALLOWED before spending send budget or evaluating domain refusals', async () => {
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockDomain.mockResolvedValueOnce({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
    } as never);

    const response = await POST(codeRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
    expect(mockBudget).not.toHaveBeenCalled();
  });

  it('returns a mailbox refusal without waiting for the domain check to settle', async () => {
    let resolveDomain!: (value: { ok: true; existingUser: boolean }) => void;
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockDomain.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDomain = resolve;
        }) as never
    );

    const response = await POST(codeRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
    expect(mockBudget).not.toHaveBeenCalled();
    resolveDomain({ ok: true, existingUser: true });
  });

  it('refuses a spent send budget before a domain eligibility refusal', async () => {
    mockDomain.mockResolvedValueOnce({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
    } as never);
    mockBudget.mockResolvedValueOnce(true);

    const response = await POST(codeRequest());

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: AUTH_REFUSAL_CODES.rateLimited });
    expect(mockIssue).not.toHaveBeenCalled();
  });

  it('returns a budget refusal without waiting for a pending domain check', async () => {
    let resolveDomain!: (value: { ok: true; existingUser: boolean }) => void;
    mockDomain.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDomain = resolve;
        }) as never
    );
    mockBudget.mockResolvedValueOnce(true);

    const response = await POST(codeRequest());

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: AUTH_REFUSAL_CODES.rateLimited });
    expect(mockIssue).not.toHaveBeenCalled();
    resolveDomain({ ok: true, existingUser: true });
  });

  it('handles a domain check rejection on a refused path without an unhandled rejection', async () => {
    let rejectDomain!: (reason: unknown) => void;
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockDomain.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDomain = reject;
        }) as never
    );

    const response = await POST(codeRequest());

    expect(response.status).toBe(403);
    rejectDomain(new Error('domain eligibility unavailable'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('returns the domain eligibility refusal when the budget allows a send', async () => {
    mockDomain.mockResolvedValueOnce({
      ok: false,
      status: 503,
      errorCode: 'SSO_ERROR',
    } as never);

    const response = await POST(codeRequest());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'SSO_ERROR' });
    expect(mockIssue).not.toHaveBeenCalled();
  });

  it('propagates a domain check rejection on the allowed send path without side effects', async () => {
    const domainError = new Error('domain eligibility unavailable');
    mockDomain.mockRejectedValueOnce(domainError);
    mockIssue.mockResolvedValue({ status: 'issued', code: '123456', challengeId: 'challenge-1' });
    mockSend.mockResolvedValue({ sent: true });

    await expect(POST(codeRequest())).rejects.toBe(domainError);

    expect(mockIssue).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('releases the claimed send and deletes the code when delivery fails', async () => {
    mockIssue.mockResolvedValue({ status: 'issued', code: '123456', challengeId: 'challenge-1' });
    mockSend.mockResolvedValue({ sent: false, reason: 'provider_not_configured' });

    const response = await POST(codeRequest());

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'EMAIL_DELIVERY_FAILED' });
    expect(mockRelease).toHaveBeenCalledWith('secret-1');
    expect(mockDeleteCode).toHaveBeenCalledWith('user@example.com', '123456', 'account_link');
  });

  it.each<[string, Record<string, string>]>([
    ['a foreign Origin', { Origin: 'https://evil.example' }],
    ['a cross-site Fetch Metadata report', { 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses %s before reading the link', async (_label, headers) => {
    const response = await POST(codeRequest(headers));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'INVALID_ORIGIN' });
    expect(mockReadSecret).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });
});
