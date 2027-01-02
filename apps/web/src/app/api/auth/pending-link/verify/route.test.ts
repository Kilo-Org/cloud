jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));
jest.mock('@/lib/auth/pending-link', () => ({
  clearPendingLinkCookie: jest.fn(),
  completePendingLink: jest.fn(),
  getPendingLinkBySecret: jest.fn(),
  readPendingLinkSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/auth/magic-link-tokens', () => ({
  commitSignInCode: jest.fn(),
  consumeSignInCode: jest.fn(),
  createMagicLinkToken: jest.fn(),
  findEmailCodeChallengePurpose: jest.fn(),
  releaseSignInCode: jest.fn(),
  reserveSignInCode: jest.fn(),
  SIGN_IN_CODE_MAX_ATTEMPTS: 5,
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));
jest.mock('@/lib/auth/email-signin-eligibility', () => ({
  checkDomainSignInEligibility: jest.fn(),
}));
jest.mock('@/lib/user', () => {
  const actual = jest.requireActual('@/lib/user') as Record<string, unknown>;
  const actualMailbox = actual.accountMailboxProofStanding as (...args: unknown[]) => unknown;
  return {
    ...actual,
    accountMailboxProofStanding: jest.fn((...args: unknown[]) => actualMailbox(...args)),
  };
});

import { captureException } from '@sentry/nextjs';
import { POST } from './route';
import {
  completePendingLink,
  getPendingLinkBySecret,
  readPendingLinkSecret,
} from '@/lib/auth/pending-link';
import {
  commitSignInCode,
  consumeSignInCode,
  createMagicLinkToken,
  findEmailCodeChallengePurpose,
  releaseSignInCode,
  reserveSignInCode,
} from '@kilocode/web-shared/lib/auth/magic-link-tokens';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { accountMailboxProofStanding } from '@/lib/user';
import { checkDomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';
import { eq } from 'drizzle-orm';
import {
  auth_audit_logs,
  magic_link_tokens,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  authAuditEmailHash,
  setAuthActionSinkForTest,
  type AuthActionEvent,
} from '@/lib/auth/auth-audit';

const mockReadSecret = jest.mocked(readPendingLinkSecret);
const mockGetPending = jest.mocked(getPendingLinkBySecret);
const mockComplete = jest.mocked(completePendingLink);
const mockReserve = jest.mocked(reserveSignInCode);
const mockCommit = jest.mocked(commitSignInCode);
const mockConsume = jest.mocked(consumeSignInCode);
const mockMagic = jest.mocked(createMagicLinkToken);
const mockFindPurpose = jest.mocked(findEmailCodeChallengePurpose);
const mockRelease = jest.mocked(releaseSignInCode);
const mockFindUser = jest.mocked(findUserById);
const mockMailbox = jest.mocked(accountMailboxProofStanding);
const mockEligibility = jest.mocked(checkDomainSignInEligibility);
const mockCaptureException = jest.mocked(captureException);

async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function pendingRow(challengeId: string | null) {
  return {
    id: 'pending-1',
    kilo_user_id: 'user-1',
    kind: 'existing_account',
    provider: 'github',
    email_code_allowed: true,
    email_code_challenge_id: challengeId,
    callback_path: null,
  } as never;
}

const requestUrl = 'http://localhost:3000/api/auth/pending-link/verify';
const appOrigin = new URL(requestUrl).origin;
const appHost = new URL(requestUrl).host;

function verifyRequest(headers: Record<string, string> = {}) {
  return new Request(requestUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: appOrigin, Host: appHost, ...headers },
    body: JSON.stringify({ code: '123456' }),
  });
}

describe('POST /api/auth/pending-link/verify', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadSecret.mockResolvedValue('secret-1');
    mockFindUser.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'user@example.com',
      blocked_reason: null,
    } as never);
    mockEligibility.mockResolvedValue({ ok: true, existingUser: true } as never);
    mockFindPurpose.mockResolvedValue('account_link');
  });

  it('refuses verification once live quarantine withdraws the verified primary address', async () => {
    const userId = `pending-verify-${crypto.randomUUID()}`;
    mockGetPending.mockResolvedValue({
      ...(pendingRow('challenge-1') as object),
      kilo_user_id: userId,
    } as never);
    mockFindUser.mockResolvedValue({
      id: userId,
      google_user_email: 'user@example.com',
      blocked_reason: null,
    } as never);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: userId,
      source_version: 3,
      mailbox_unconfirmed: true,
    });
    try {
      const response = await POST(verifyRequest());

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
      expect(mockReserve).not.toHaveBeenCalled();
      expect(mockComplete).not.toHaveBeenCalled();
    } finally {
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, userId));
      await db.delete(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
    }
  });

  it('reports remaining attempts from challenge-bound attempts only', async () => {
    const userId = `pending-verify-${crypto.randomUUID()}`;
    const challengeId = crypto.randomUUID();
    const tokenHash = `pending-verify-${crypto.randomUUID()}`;
    mockGetPending.mockResolvedValue({
      ...(pendingRow(challengeId) as object),
      kilo_user_id: userId,
    } as never);
    mockFindUser.mockResolvedValue({
      id: userId,
      google_user_email: 'user@example.com',
      blocked_reason: null,
    } as never);
    mockReserve.mockResolvedValue('invalid');
    await db.insert(magic_link_tokens).values({
      token_hash: tokenHash,
      email: 'user@example.com',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      purpose: 'account_link',
      challenge_id: challengeId,
      attempts: 1,
      legacy_attempts: 4,
    });
    try {
      const response = await POST(verifyRequest());

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'INVALID_CODE', attemptsLeft: 4 });
    } finally {
      await db.delete(magic_link_tokens).where(eq(magic_link_tokens.token_hash, tokenHash));
      await db.delete(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
    }
  });

  it('answers 409 CODE_NOT_REQUESTED and never reserves without a challenge', async () => {
    mockGetPending.mockResolvedValue(pendingRow(null));

    const response = await POST(verifyRequest());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'CODE_NOT_REQUESTED' });
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it('reserves with the stored challenge and completes the link on success', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockReserve.mockResolvedValue('ok');
    mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });
    mockCommit.mockResolvedValue(true);

    const response = await POST(verifyRequest());

    expect(response.status).toBe(200);
    expect(mockReserve).toHaveBeenCalledWith(
      'user@example.com',
      '123456',
      'challenge-1',
      'account_link'
    );
    expect(await response.json()).toMatchObject({
      callbackUrl: '/users/after-sign-in',
      provider: 'github',
    });
    expect(mockMagic).not.toHaveBeenCalled();
  });

  it('does not attach the provider link or mint a token when the code can no longer be settled', async () => {
    mockGetPending.mockResolvedValue(pendingRow('00000000-0000-4000-8000-000000000001'));
    mockReserve.mockResolvedValue('ok');
    mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });
    mockCommit.mockResolvedValue(false);
    mockConsume.mockResolvedValue(false);

    const response = await POST(verifyRequest());

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'INVALID_CODE' });
    expect(mockComplete).not.toHaveBeenCalled();
    expect(mockMagic).not.toHaveBeenCalled();
  });

  it.each([
    { attempts: 2, legacyAttempts: 4, expectedAttemptsLeft: 3 },
    { attempts: 6, legacyAttempts: 0, expectedAttemptsLeft: 0 },
  ])(
    'reports settlement-failure attemptsLeft from the challenge token only (attempts=$attempts)',
    async ({ attempts, legacyAttempts, expectedAttemptsLeft }) => {
      const userId = `pending-verify-${crypto.randomUUID()}`;
      const challengeId = crypto.randomUUID();
      const tokenHash = `pending-verify-${crypto.randomUUID()}`;
      mockGetPending.mockResolvedValue({
        ...(pendingRow(challengeId) as object),
        kilo_user_id: userId,
      } as never);
      mockFindUser.mockResolvedValue({
        id: userId,
        google_user_email: 'user@example.com',
        blocked_reason: null,
      } as never);
      mockReserve.mockResolvedValue('ok');
      mockCommit.mockResolvedValue(false);
      mockConsume.mockResolvedValue(false);
      mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });
      await db.insert(magic_link_tokens).values({
        token_hash: tokenHash,
        email: 'user@example.com',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        purpose: 'account_link',
        challenge_id: challengeId,
        attempts,
        legacy_attempts: legacyAttempts,
      });
      try {
        const response = await POST(verifyRequest());

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
          error: 'INVALID_CODE',
          attemptsLeft: expectedAttemptsLeft,
        });
        expect(mockRelease).toHaveBeenCalledWith(
          'user@example.com',
          '123456',
          challengeId,
          'account_link'
        );
        expect(mockComplete).not.toHaveBeenCalled();
        expect(mockMagic).not.toHaveBeenCalled();
      } finally {
        await db.delete(magic_link_tokens).where(eq(magic_link_tokens.token_hash, tokenHash));
        await db.delete(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
      }
    }
  );

  it('releases the reservation and propagates when code settlement throws', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockReserve.mockResolvedValue('ok');
    mockCommit.mockRejectedValue(new Error('settlement db down'));
    mockRelease.mockResolvedValue(undefined);
    mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });

    await expect(POST(verifyRequest())).rejects.toThrow('settlement db down');

    expect(mockRelease).toHaveBeenCalledWith(
      'user@example.com',
      '123456',
      'challenge-1',
      'account_link'
    );
    expect(mockConsume).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it('reports a failed release after a settlement error without leaking secrets', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockReserve.mockResolvedValue('ok');
    const primaryError = new Error('settlement db down');
    mockCommit.mockRejectedValue(primaryError);
    mockRelease.mockRejectedValue(
      Object.assign(new Error('release failed'), {
        name: 'DrizzleQueryError',
        code: '40001',
        query:
          "update magic_link_tokens set code = '123456' where email = 'user@example.com' and challenge_id = 'challenge-1'",
        params: ['123456', 'user@example.com', 'challenge-1'],
      })
    );
    mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(POST(verifyRequest())).rejects.toBe(primaryError);

      const logs = errorSpy.mock.calls.map(call => String(call[0]));
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toEqual({
        event: 'pending_link_verify.cleanup_failed',
        route: '/api/auth/pending-link/verify',
        operation: 'release_sign_in_code',
        reason: 'email_settlement_error',
        errorName: 'DrizzleQueryError',
        code: '40001',
      });
      for (const log of logs) {
        expect(log).not.toContain('123456');
        expect(log).not.toContain('user@example.com');
        expect(log).not.toContain('challenge-1');
      }
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [capturedError, context] = mockCaptureException.mock.calls[0]!;
      const captured = capturedError as Error & { code?: string; params?: unknown[] };
      expect(captured.message).not.toContain('123456');
      expect(captured.message).not.toContain('user@example.com');
      expect(captured.message).not.toContain('challenge-1');
      expect(captured.message).toContain('[redacted]');
      expect(captured.name).toBe('DrizzleQueryError');
      expect(captured.code).toBe('40001');
      expect(captured.params).toEqual(['[redacted]', '[redacted]', '[redacted]']);
      expect(context).toEqual({
        tags: {
          route: '/api/auth/pending-link/verify',
          operation: 'release_sign_in_code',
          reason: 'email_settlement_error',
        },
      });
      expect(mockConsume).not.toHaveBeenCalled();
      expect(mockComplete).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('reads the user once and reuses it for mailbox and domain eligibility', async () => {
    mockGetPending.mockResolvedValue(pendingRow(null));

    const response = await POST(verifyRequest());

    expect(response.status).toBe(409);
    expect(mockFindUser).toHaveBeenCalledTimes(1);
    const user = expect.objectContaining({
      id: 'user-1',
      google_user_email: 'user@example.com',
    });
    expect(mockMailbox).toHaveBeenCalledWith(expect.anything(), user);
    expect(mockEligibility).toHaveBeenCalledWith('user@example.com', {
      knownExistingUser: user,
    });
  });

  it('starts mailbox proof and domain eligibility together before either resolves', async () => {
    let resolveMailbox!: (value: { quarantined: boolean; verified: boolean }) => void;
    let resolveDomain!: (value: { ok: true; existingUser: boolean }) => void;
    mockGetPending.mockResolvedValue(pendingRow(null));
    mockMailbox.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveMailbox = resolve;
        }) as never
    );
    mockEligibility.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDomain = resolve;
        }) as never
    );

    const pending = POST(verifyRequest());
    await flushMicrotasks();

    expect(mockMailbox).toHaveBeenCalledTimes(1);
    expect(mockEligibility).toHaveBeenCalledTimes(1);

    resolveMailbox({ quarantined: false, verified: true });
    resolveDomain({ ok: true, existingUser: true });
    const response = await pending;

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'CODE_NOT_REQUESTED' });
  });

  it('returns a mailbox refusal without waiting for the domain check to settle', async () => {
    let resolveDomain!: (value: { ok: true; existingUser: boolean }) => void;
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockEligibility.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveDomain = resolve;
        }) as never
    );

    const response = await POST(verifyRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
    expect(mockReserve).not.toHaveBeenCalled();
    resolveDomain({ ok: true, existingUser: true });
  });

  it('refuses EMAIL_CODE_NOT_ALLOWED before a domain eligibility refusal', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockEligibility.mockResolvedValueOnce({
      ok: false,
      status: 403,
      errorCode: 'BLOCKED',
    } as never);

    const response = await POST(verifyRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
    expect(mockReserve).not.toHaveBeenCalled();
  });

  it('propagates a domain eligibility rejection when the mailbox is verified', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockEligibility.mockRejectedValueOnce(new Error('domain eligibility unavailable'));

    await expect(POST(verifyRequest())).rejects.toThrow('domain eligibility unavailable');
    expect(mockReserve).not.toHaveBeenCalled();
  });

  it('handles a domain rejection on an early mailbox refusal without an unhandled rejection', async () => {
    let rejectDomain!: (reason: unknown) => void;
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockMailbox.mockResolvedValueOnce({ quarantined: false, verified: false } as never);
    mockEligibility.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDomain = reject;
        }) as never
    );

    const response = await POST(verifyRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'EMAIL_CODE_NOT_ALLOWED' });
    rejectDomain(new Error('domain eligibility unavailable'));
    await flushMicrotasks();
  });

  it('propagates a mailbox rejection without an unhandled domain rejection', async () => {
    let rejectDomain!: (reason: unknown) => void;
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockMailbox.mockRejectedValueOnce(new Error('mailbox proof unavailable'));
    mockEligibility.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDomain = reject;
        }) as never
    );

    await expect(POST(verifyRequest())).rejects.toThrow('mailbox proof unavailable');
    rejectDomain(new Error('domain eligibility unavailable'));
    await flushMicrotasks();
  });

  it('refuses an account whose block timestamp is set', async () => {
    mockGetPending.mockResolvedValue(pendingRow('challenge-1'));
    mockFindUser.mockResolvedValue({
      id: 'user-1',
      google_user_email: 'user@example.com',
      blocked_at: '2026-01-15T12:00:00.000Z',
      blocked_reason: null,
    } as never);

    const response = await POST(verifyRequest());

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'BLOCKED' });
    expect(mockReserve).not.toHaveBeenCalled();
    expect(mockComplete).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>]>([
    ['a foreign Origin', { Origin: 'https://evil.example' }],
    ['a cross-site Fetch Metadata report', { 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses %s before reading the link', async (_label, headers) => {
    const response = await POST(verifyRequest(headers));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'INVALID_ORIGIN' });
    expect(mockReadSecret).not.toHaveBeenCalled();
    expect(mockReserve).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/pending-link/verify audit', () => {
  const userId = `pending-link-verify-${crypto.randomUUID()}`;
  let events: AuthActionEvent[];

  beforeEach(() => {
    jest.clearAllMocks();
    events = [];
    setAuthActionSinkForTest(event => events.push(event));
    mockReadSecret.mockResolvedValue('secret-1');
    mockGetPending.mockResolvedValue({
      ...(pendingRow(crypto.randomUUID()) as object),
      kilo_user_id: userId,
    } as never);
    mockFindUser.mockResolvedValue({
      id: userId,
      google_user_email: 'account@example.com',
      blocked_reason: null,
    } as never);
    mockEligibility.mockResolvedValue({ ok: true, existingUser: true } as never);
    mockFindPurpose.mockResolvedValue('account_link');
  });

  afterEach(async () => {
    setAuthActionSinkForTest(null);
    await db.delete(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
  });

  async function rows() {
    return db.select().from(auth_audit_logs).where(eq(auth_audit_logs.user_id, userId));
  }

  it('stores a wrong code under the target account and its email hash', async () => {
    mockReserve.mockResolvedValue('invalid');

    expect((await POST(verifyRequest())).status).toBe(401);

    expect(await rows()).toEqual([
      expect.objectContaining({
        action: 'auth.sign_in_method.link',
        outcome: 'failure',
        method: 'github',
        failure_reason: 'invalid_code',
        subject_email_hash: await authAuditEmailHash('account@example.com'),
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain('123456');
  });

  it('logs a locked-out code without a row', async () => {
    mockReserve.mockResolvedValue('too_many_attempts');

    expect((await POST(verifyRequest())).status).toBe(429);

    expect(await rows()).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ userId, failureReason: 'too_many_attempts', stored: false }),
    ]);
  });

  it('logs a missing pending link without a row', async () => {
    mockGetPending.mockResolvedValue(null as never);

    expect((await POST(verifyRequest())).status).toBe(404);

    expect(events).toEqual([
      expect.objectContaining({ userId: null, failureReason: 'expired', stored: false }),
    ]);
  });

  it('writes no row for a verified code, which the link records', async () => {
    mockReserve.mockResolvedValue('ok');
    mockComplete.mockResolvedValue({ status: 'linked', provider: 'github' });
    mockCommit.mockResolvedValue(true);

    expect((await POST(verifyRequest())).status).toBe(200);

    expect(await rows()).toEqual([]);
    expect(events).toEqual([]);
  });
});
