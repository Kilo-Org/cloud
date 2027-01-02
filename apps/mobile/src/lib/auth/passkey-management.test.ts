import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ADMISSION_RECOVERY_FAILED } from '@/lib/auth/auth-error-messages';
import { postAuth, type PostAuthFailure } from '@/lib/auth/auth-fetch';
import {
  authorizePasskeyManagementWithCode,
  authorizePasskeyManagementWithTicket,
  collectPasskeyManagementSso,
  requestManagementCode,
  startPasskeyManagementSso,
} from '@/lib/auth/passkey-management';
import { resolveAdmission } from '@/lib/auth/resolve-admission';

const { tokenMock } = vi.hoisted(() => ({
  tokenMock: vi.fn(() => Promise.resolve('token')),
}));

vi.mock('@/lib/auth/auth-fetch', () => ({ postAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-header', () => ({ buildAuthHeaders: () => ({}) }));
// The management routes mint their authorization from the grant, which a Node test has none of.
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: tokenMock }));
vi.mock('@/lib/auth/resolve-admission', () => ({ resolveAdmission: vi.fn() }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.kilo.ai' }));

const postAuthMock = vi.mocked(postAuth);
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

beforeEach(() => {
  vi.clearAllMocks();
  tokenMock.mockImplementation(() => Promise.resolve('token'));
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

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'sso-required',
    });
  });

  it('keeps a 503 SSO_ERROR retryable instead of routing to the browser', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_ERROR', 503));

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
    });
  });

  it('does not hand off on a 403 that names no organization', async () => {
    postAuthMock.mockResolvedValue(refusal('SSO_ERROR', 403));

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
    });
  });

  it('classifies the mint the same way as the code request', async () => {
    postAuthMock.mockResolvedValueOnce(refusal('SSO_ERROR', 403, 'org-1'));
    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'person@example.com',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'sso-required' });

    postAuthMock.mockResolvedValueOnce(refusal('SSO_ERROR', 503));
    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'person@example.com',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'retryable' });
  });

  it('sends the fresh device proof with the OTP code request', async () => {
    postAuthMock.mockResolvedValue(
      ok({ success: true, challengeId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f' })
    );

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'sent',
      challengeId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
    });

    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/email-code',
      {
        admission: ADMISSION,
      },
      {}
    );
  });

  it('sends no proofless OTP request when the device cannot attest', async () => {
    resolveAdmissionMock.mockResolvedValue({ admission: undefined });

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('sends no OTP request when the admission challenge fails', async () => {
    resolveAdmissionMock.mockRejectedValue(new Error('admission_challenge_failed'));

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
      reported: true,
    });
    expect(postAuthMock).not.toHaveBeenCalled();
  });

  it('keeps a server ADMISSION_REQUIRED refusal as admission-required, not retryable', async () => {
    postAuthMock.mockResolvedValue(refusal('ADMISSION_REQUIRED', 403));

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).toHaveBeenCalledTimes(1);
  });

  it('maps send RATE_LIMITED, UNAUTHORIZED, and device-unsupported refusals to distinct failures', async () => {
    postAuthMock.mockResolvedValueOnce(refusal('RATE_LIMITED', 429));
    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'rate-limited',
    });

    postAuthMock.mockResolvedValueOnce(refusal('UNAUTHORIZED', 401));
    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'session-ended',
    });

    postAuthMock.mockResolvedValueOnce(refusal('invalid_token', 401));
    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'session-ended',
    });

    postAuthMock.mockResolvedValueOnce(refusal('PASSKEY_MANAGEMENT_DEVICE_UNSUPPORTED', 403));
    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'device-unsupported',
    });
  });

  it('keeps a failed unknown-key recovery retryable rather than terminal', async () => {
    postAuthMock.mockResolvedValue(refusal(ADMISSION_RECOVERY_FAILED, 403));

    await expect(
      authorizePasskeyManagementWithCode({
        operation: 'rename',
        email: 'person@example.com',
        code: '123456',
        challengeId: 'challenge-1',
      })
    ).resolves.toEqual({ status: 'error', failure: 'retryable' });
  });

  it('sends the device proof with the code it redeems', async () => {
    postAuthMock.mockResolvedValue(ok({ authorization: 'grant-1', expiresIn: 300 }));

    await authorizePasskeyManagementWithCode({
      operation: 'remove',
      email: 'person@example.com',
      code: '123456',
      challengeId: 'challenge-1',
    });

    expect(postAuthMock).toHaveBeenCalledWith(
      '/api/auth/passkey/management/authorize',
      {
        proof: 'email',
        operation: 'remove',
        email: 'person@example.com',
        code: '123456',
        challengeId: 'challenge-1',
        admission: ADMISSION,
      },
      {}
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
      {}
    );
    expect(started).toEqual({
      status: 'approval-required',
      requestId: '5e0d2c9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
      approvalUrl: 'https://app.kilo.ai/passkey-approval?request=5e0d2c9e',
      expiresAtMs: expect.any(Number),
    });
  });

  it.each([
    ['an untrusted origin', 'https://evil.example/passkey-approval?request=request-1'],
    ['the web origin with another path', 'https://app.kilo.ai/other?request=request-1'],
  ])('refuses an approval URL with %s', async (_label, approvalUrl) => {
    postAuthMock.mockResolvedValue(
      ok({
        requestId: 'request-1',
        approvalUrl,
        expiresIn: 600,
      })
    );

    await expect(startPasskeyManagementSso({ operation: 'enroll' })).resolves.toEqual({
      status: 'error',
      failure: 'retryable',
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
      {}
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

describe('admission and token overlap', () => {
  const CODE_AUTH = {
    operation: 'rename' as const,
    email: 'person@example.com',
    code: '123456',
    challengeId: 'challenge-1',
  };
  const admittedActions = [
    { action: 'requestManagementCode', run: () => requestManagementCode('person@example.com') },
    {
      action: 'authorizePasskeyManagementWithCode',
      run: () => authorizePasskeyManagementWithCode(CODE_AUTH),
    },
    {
      action: 'authorizePasskeyManagementWithTicket',
      run: () => authorizePasskeyManagementWithTicket({ operation: 'rename', ticket: 'ticket-1' }),
    },
    {
      action: 'startPasskeyManagementSso',
      run: () => startPasskeyManagementSso({ operation: 'enroll' }),
    },
  ];

  it.each(admittedActions)(
    'acquires the token while admission is pending and waits for both before posting: $action',
    async ({ run }) => {
      postAuthMock.mockResolvedValue(
        ok({
          success: true,
          challengeId: 'challenge-1',
          authorization: 'grant-1',
          expiresIn: 300,
          requestId: 'request-1',
          approvalUrl: 'https://app.kilo.ai/passkey-approval?request=request-1',
        })
      );

      const admission = Promise.withResolvers<Awaited<ReturnType<typeof resolveAdmission>>>();
      const token = Promise.withResolvers<string>();
      resolveAdmissionMock.mockReturnValueOnce(admission.promise);
      tokenMock.mockReturnValueOnce(token.promise);
      const pending = run();

      expect(tokenMock).toHaveBeenCalledTimes(1);
      expect(postAuthMock).not.toHaveBeenCalled();
      admission.resolve({ admission: ADMISSION });
      await Promise.resolve();
      await Promise.resolve();
      expect(postAuthMock).not.toHaveBeenCalled();
      token.resolve('token');
      await expect(pending).resolves.toBeDefined();
      expect(postAuthMock).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    {
      action: 'authorizePasskeyManagementWithCode',
      run: () => authorizePasskeyManagementWithCode(CODE_AUTH),
      expected: { status: 'error', failure: 'retryable', reported: true },
    },
    {
      action: 'requestManagementCode',
      run: () => requestManagementCode('person@example.com'),
      expected: { status: 'error', failure: 'retryable', reported: true },
    },
    {
      action: 'startPasskeyManagementSso',
      run: () => startPasskeyManagementSso({ operation: 'enroll' }),
      expected: { status: 'error', failure: 'reported' },
    },
  ])(
    'returns admission failures immediately and handles a late token rejection: $action',
    async ({ run, expected }) => {
      const token = Promise.withResolvers<string>();
      tokenMock.mockReturnValueOnce(token.promise);
      resolveAdmissionMock.mockRejectedValueOnce(new Error('challenge failed'));

      await expect(run()).resolves.toEqual(expected);
      expect(postAuthMock).not.toHaveBeenCalled();
      expect(tokenMock).toHaveBeenCalledTimes(1);
      token.reject(new Error('token failed'));
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    }
  );

  it('returns admission-required immediately when the device cannot attest', async () => {
    const token = Promise.withResolvers<string>();
    tokenMock.mockReturnValueOnce(token.promise);
    resolveAdmissionMock.mockResolvedValueOnce({ admission: undefined });

    await expect(requestManagementCode('person@example.com')).resolves.toEqual({
      status: 'error',
      failure: 'admission-required',
    });
    expect(postAuthMock).not.toHaveBeenCalled();
    expect(tokenMock).toHaveBeenCalledTimes(1);
    token.reject(new Error('token failed'));
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0);
    });
  });

  it.each(admittedActions)(
    'rethrows the original token error when token acquisition fails before admission settles: $action',
    async ({ run }) => {
      const tokenError = new Error('token unavailable');
      const admission = Promise.withResolvers<Awaited<ReturnType<typeof resolveAdmission>>>();
      resolveAdmissionMock.mockReturnValueOnce(admission.promise);
      tokenMock.mockRejectedValueOnce(tokenError);
      const pending = run();
      admission.resolve({ admission: ADMISSION });
      await expect(pending).rejects.toBe(tokenError);
      expect(postAuthMock).not.toHaveBeenCalled();
    }
  );

  it.each(admittedActions)(
    'rethrows the original token error when token acquisition fails after admission settles: $action',
    async ({ run }) => {
      const tokenError = new Error('token unavailable');
      const admission = Promise.withResolvers<Awaited<ReturnType<typeof resolveAdmission>>>();
      const token = Promise.withResolvers<string>();
      resolveAdmissionMock.mockReturnValueOnce(admission.promise);
      tokenMock.mockReturnValueOnce(token.promise);
      const pending = run();
      admission.resolve({ admission: ADMISSION });
      token.reject(tokenError);
      await expect(pending).rejects.toBe(tokenError);
      expect(postAuthMock).not.toHaveBeenCalled();
    }
  );
});
