import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { ADMISSION_RECOVERY_FAILED } from '@/lib/auth/auth-error-messages';
import { postAuth, type PostAuthFailure } from '@/lib/auth/auth-fetch';
import {
  authorizePasskeyManagementWithCode,
  collectPasskeyManagementSso,
  requestManagementCode,
  startPasskeyManagementSso,
} from '@/lib/auth/passkey-management';
import { resolveAdmission } from '@/lib/auth/resolve-admission';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { ACCOUNT_SECURITY_WRITE_SCOPE } from '@/lib/auth/uts-config';

vi.mock('@/lib/auth/auth-fetch', () => ({ postAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-header', () => ({
  buildAuthHeaders: (token: string | null) => (token ? { Authorization: `Bearer ${token}` } : {}),
}));
// The management routes mint their authorization from the grant, which a Node test has none of.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: vi.fn() }));
vi.mock('@/lib/auth/resolve-admission', () => ({ resolveAdmission: vi.fn() }));

const postAuthMock = vi.mocked(postAuth);
const kiloApiAccessTokenMock = vi.mocked(kiloApiAccessToken);
const resolveAdmissionMock = vi.mocked(resolveAdmission);

const ADMISSION = {
  platform: 'ios' as const,
  kind: 'assertion' as const,
  challenge: 'device-challenge',
  payload: 'device-proof',
};

const ok = (data: unknown) => ({ ok: true as const, data });

function refusal(
  errorCode: string,
  httpStatus: number,
  ssoOrganizationId?: string
): PostAuthFailure {
  return { ok: false, errorCode, ssoOrganizationId, httpStatus, terminal: false };
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function settleTurn() {
  await Promise.resolve();
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, 0);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  kiloApiAccessTokenMock.mockReset();
  kiloApiAccessTokenMock.mockResolvedValue('token');
  resolveAdmissionMock.mockResolvedValue({ admission: ADMISSION });
});

/**
 * The management wire: which server answer means "this domain needs the
 * browser approval", and what each leg of that approval actually sends.
 *
 * `SSO_ERROR` is two answers. A 403 that names the organization requires
 * single sign-on, so the app hands off to the browser. A 503 is the domain's
 * SSO policy or provider being unreachable, which the approval page cannot
 * fix; treating it as a handoff would trap the person in a loop that cannot
 * succeed.
 */
describe('management proof refusals', () => {
  it('treats a 403 SSO_ERROR naming the organization as the browser handoff', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_ERROR', 403, 'org-1'));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'sso-required',
    });
  });

  it('keeps a 503 SSO_ERROR retryable instead of routing to the browser', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_ERROR', 503));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
    });
  });

  it('does not hand off on a 403 that names no organization', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_ERROR', 403));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
    });
  });

  it('classifies the mint the same way as the code request', async () => {
    postAuthMock.mockResolvedValueOnce(refusal('SSO_ERROR', 403, 'org-1'));
    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'sso-required' });

    postAuthMock.mockResolvedValueOnce(refusal('SSO_ERROR', 503));
    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'retryable' });
  });

  it('sends the fresh device proof with the OTP code request', async () => {
    postAuthMock.mockResolvedValue(
      ok({ success: true, challengeId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f' })
    );

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'sent',
      challengeId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
    });

    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/email-code',
      {
        admission: ADMISSION,
      },
      { Authorization: 'Bearer token' }
    );
  });

  it('sends no proofless OTP request when the device cannot attest', async () => {
    resolveAdmissionMock.mockResolvedValue({ admission: undefined });

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('sends no OTP request when the admission challenge fails', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('admission_challenge_failed'));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
      reported: true,
    });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('keeps a server ADMISSION_REQUIRED refusal as admission-required, not retryable', async () => {
    postAuthMock.mockResolvedValue(refusal('ADMISSION_REQUIRED', 403));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).toHaveBeenCalledTimes(1);
  });

  it('maps send RATE_LIMITED, UNAUTHORIZED, and device-unsupported refusals to distinct failures', async () => {
    postAuthMock.mockResolvedValueOnce(refusal('RATE_LIMITED', 429));
    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'rate-limited',
    });

    postAuthMock.mockResolvedValueOnce(refusal('UNAUTHORIZED', 401));
    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'session-ended',
    });

    postAuthMock.mockResolvedValueOnce(refusal('invalid_token', 401));
    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'session-ended',
    });

    postAuthMock.mockResolvedValueOnce(refusal('PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED', 403));
    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'device-unsupported',
    });
  });

  it('keeps a failed unknown-key recovery retryable rather than terminal', async () => {
    postAuthMock.mockResolvedValue(refusal(ADMISSION_RECOVERY_FAILED, 403));

    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'retryable' });
  });

  it('sends the device proof with the code it redeems', async () => {
    postAuthMock.mockResolvedValue(ok({ authorization: 'grant-1', expiresIn: 300 }));

    await authorizePasskeyManagementWithCode({
      operation: 'remove',
      email: 'user@example.test',
      code: '123456',
      challengeId: 'challenge-1',
    });

    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/authorize',
      {
        proof: 'email',
        operation: 'remove',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
        admission: ADMISSION,
      },
      { Authorization: 'Bearer token' }
    );
  });
});

/**
 * The two legs of the SSO approval. The start proves the device and opens the
 * page; the poll carries the request id and the bearer only, because the
 * device proof was already verified and a poll must stay cheap.
 */
describe('SSO approval wire', () => {
  it('starts with the operation and the device proof', async () => {
    postAuthMock.mockResolvedValue(
      ok({
        requestId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
        approvalUrl: 'https://app.kilo.ai/passkey-approval?request=5e0d2c9e',
        expiresIn: 600,
      })
    );

    const started = await startPasskeyManagementSso({ operation: 'enroll' });

    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/sso/start',
      { operation: 'enroll', admission: ADMISSION },
      { Authorization: 'Bearer token' }
    );
    expect(started).toEqual({
      status: 'approval-required',
      requestId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
      approvalUrl: 'https://app.kilo.ai/passkey-approval?request=5e0d2c9e',
      expiresAtMs: expect.any(Number),
    });
  });

  it('reports an admission read that never produced a request', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('challenge failed'));

    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'reported',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('separates a domain that needs no SSO from an SSO provider that is down', async () => {
    postAuthMock.mockResolvedValueOnce(refusal('SSO_NOT_REQUIRED', 403));
    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'sso-not-required',
    });

    postAuthMock.mockResolvedValueOnce(refusal('SSO_ERROR', 503));
    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'sso-unavailable',
    });
  });

  it('keeps a failed unknown-key recovery retryable on the SSO start leg', async () => {
    postAuthMock.mockResolvedValue(refusal(ADMISSION_RECOVERY_FAILED, 403));

    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
    });
  });

  it('polls with the request id only', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_APPROVAL_PENDING', 425));

    await expect(collectPasskeyManagementSso({ requestId: 'request-1' })).resolves.toEqual({
      status: 'pending',
    });
    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/sso/collect',
      { requestId: 'request-1' },
      { Authorization: 'Bearer token' }
    );
  });

  it('returns the grant the browser leg minted', async () => {
    postAuthMock.mockResolvedValue(ok({ authorization: 'grant-1', expiresIn: 300 }));

    const collected = await collectPasskeyManagementSso({ requestId: 'request-1' });

    expect(collected).toEqual({
      status: 'authorized',
      authorization: 'grant-1',
      expiresAtMs: expect.any(Number),
    });
    if (collected.status === 'authorized') {
      // The window comes from the server's own answer, never from the client.
      expect(collected.expiresAtMs).toBeGreaterThan(Date.now());
      expect(collected.expiresAtMs).toBeLessThanOrEqual(Date.now() + 300_000);
    }
  });

  it('stops polling on a request the server no longer holds', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_APPROVAL_INVALID', 403));

    await expect(collectPasskeyManagementSso({ requestId: 'request-1' })).resolves.toEqual({
      status: 'error',
      failure: 'expired',
    });
  });
});

/**
 * Admission proof and the scoped write token are independent I/O operations.
 * These tests hold each one open in turn to prove the token request is already
 * in flight while admission is pending, and that an admission failure still
 * returns immediately without an unhandled rejection from the unused token.
 */
describe('concurrent admission and management token acquisition', () => {
  it('starts the code-request token while admission is still pending', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    const token = deferred<string>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockReturnValue(token.promise);
    postAuthMock.mockResolvedValue(
      ok({ success: true, challengeId: '00000000-0000-4000-8000-000000000001' })
    );

    const pending = requestManagementCode('user@example.test');
    await settleTurn();

    expect(kiloApiAccessTokenMock).toHaveBeenCalledWith(
      ACCOUNT_SECURITY_WRITE_SCOPE,
      expect.any(Number)
    );
    expect(postAuthMock).not.toHaveBeenCalled();

    token.resolve('fresh-token');
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({
      status: 'sent',
      challengeId: '00000000-0000-4000-8000-000000000001',
    });
    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/email-code',
      { admission: ADMISSION },
      { Authorization: 'Bearer fresh-token' }
    );
  });

  it('starts the authorization token while admission is still pending', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    const token = deferred<string>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockReturnValue(token.promise);
    postAuthMock.mockResolvedValue(ok({ authorization: 'grant-1', expiresIn: 300 }));

    const pending = authorizePasskeyManagementWithCode({
      operation: 'rename',
      email: 'user@example.test',
      code: '123456',
      challengeId: 'challenge-1',
    });
    await settleTurn();

    expect(kiloApiAccessTokenMock).toHaveBeenCalledWith(
      ACCOUNT_SECURITY_WRITE_SCOPE,
      expect.any(Number)
    );
    expect(postAuthMock).not.toHaveBeenCalled();

    token.resolve('fresh-token');
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({
      status: 'authorized',
      authorization: 'grant-1',
      expiresAtMs: expect.any(Number),
    });
    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/authorize',
      {
        proof: 'email',
        operation: 'rename',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
        admission: ADMISSION,
      },
      { Authorization: 'Bearer fresh-token' }
    );
  });

  it('starts the SSO start token while admission is still pending', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    const token = deferred<string>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockReturnValue(token.promise);
    postAuthMock.mockResolvedValue(
      ok({
        requestId: 'request-1',
        approvalUrl: 'https://app.kilo.ai/passkey-approval?request=request-1',
        expiresIn: 600,
      })
    );

    const pending = startPasskeyManagementSso({ operation: 'enroll' });
    await settleTurn();

    expect(kiloApiAccessTokenMock).toHaveBeenCalledWith(
      ACCOUNT_SECURITY_WRITE_SCOPE,
      expect.any(Number)
    );
    expect(postAuthMock).not.toHaveBeenCalled();

    token.resolve('fresh-token');
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({
      status: 'approval-required',
      requestId: 'request-1',
      approvalUrl: 'https://app.kilo.ai/passkey-approval?request=request-1',
      expiresAtMs: expect.any(Number),
    });
    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/sso/start',
      { operation: 'enroll', admission: ADMISSION },
      { Authorization: 'Bearer fresh-token' }
    );
  });

  it('returns the admission failure for the code request when both proofs reject', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('admission_challenge_failed'));
    kiloApiAccessTokenMock.mockRejectedValue(new Error('token failed'));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
      reported: true,
    });
    expect(postAuthMock).not.toHaveBeenCalled();
    await settleTurn();
  });

  it('returns the admission failure from mintAuthorization when the token throws synchronously', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('admission_challenge_failed'));
    kiloApiAccessTokenMock.mockImplementation(() => {
      throw new Error('token failed');
    });

    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'remove',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'retryable', reported: true });
    expect(postAuthMock).not.toHaveBeenCalled();
    await settleTurn();
  });

  it('returns the reported admission failure on SSO start when the token rejects asynchronously', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('admission_challenge_failed'));
    kiloApiAccessTokenMock.mockRejectedValue(new Error('token failed'));

    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'reported',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
    await settleTurn();
  });

  it('returns admission-required without an unhandled rejection when the token fails', async () => {
    resolveAdmissionMock.mockResolvedValue({ admission: undefined });
    kiloApiAccessTokenMock.mockRejectedValue(new Error('token failed'));

    await expect(requestManagementCode('user@example.test')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
    await settleTurn();
  });

  it('propagates an asynchronous token rejection when admission succeeds', async () => {
    kiloApiAccessTokenMock.mockRejectedValue(new Error('token failed'));

    await expect(requestManagementCode('user@example.test')).rejects.toThrow('token failed');
    expect(postAuthMock).not.toHaveBeenCalled();

    await expect(startPasskeyManagementSso({ operation: 'enroll' })).rejects.toThrow(
      'token failed'
    );
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('propagates a synchronous token throw when admission succeeds', async () => {
    kiloApiAccessTokenMock.mockImplementation(() => {
      throw new Error('token failed');
    });

    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'user@example.test',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).rejects.toThrow('token failed');
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('does not send the code request when the auth epoch changes during admission', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockResolvedValue('stale-token');
    const pending = requestManagementCode('user@example.test');
    await settleTurn();
    bumpAuthEpoch();
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({ status: 'error', failure: 'session-ended' });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('does not send the authorization when the auth epoch changes during admission', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockResolvedValue('stale-token');
    const pending = authorizePasskeyManagementWithCode({
      operation: 'rename',
      email: 'user@example.test',
      code: '123456',
      challengeId: 'challenge-1',
    });
    await settleTurn();
    bumpAuthEpoch();
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({ status: 'error', failure: 'session-ended' });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('does not start SSO approval when the auth epoch changes during admission', async () => {
    const admission = deferred<{ admission: typeof ADMISSION }>();
    resolveAdmissionMock.mockReturnValue(admission.promise);
    kiloApiAccessTokenMock.mockResolvedValue('stale-token');
    const pending = startPasskeyManagementSso({ operation: 'enroll' });
    await settleTurn();
    bumpAuthEpoch();
    admission.resolve({ admission: ADMISSION });

    await expect(pending).resolves.toEqual({ status: 'error', failure: 'session-ended' });
    expect(postAuthMock).not.toHaveBeenCalled();
  });
});
