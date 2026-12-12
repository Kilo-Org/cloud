const mockExistingBrowserSessionSetup = jest.fn();
const mockMintAccountToken = jest.fn();
const mockWorkloadToken = jest.fn();
const mockStsWithin = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: (...args: unknown[]) => mockExistingBrowserSessionSetup(...args),
  mintFromRequestSession: (...args: unknown[]) => mockMintAccountToken(...args),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  StsTokenTimeoutError: class StsTokenTimeoutError extends Error {},
  localStsIssuer: () => 'http://localhost:8825',
  stsServiceToken: () => mockWorkloadToken(),
  stsServiceTokenFrom: () => mockWorkloadToken(),
  stsServiceTokenWithin: (...args: unknown[]) => mockStsWithin(...args),
}));

import {
  InternalReadProxyDeadlineExceededError,
  InternalReadProxyStepUpRequiredError,
  REVOKE_DRAIN_TIMEOUT_MS,
  mintInternalReadProxyToken,
  revokeInternalReadProxySubject,
  warmRevocationToken,
} from './client';
import type { StaffBrowserContext } from '@/lib/admin/staff-credentials';
import type { RequestSessionMintSession } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const session: RequestSessionMintSession = {
  handle: 'handle-1',
  expiresAt: 2_000_000_000,
  generation: '1',
  reservationLive: false,
  sso: null,
};
const ctx: StaffBrowserContext = {
  user: { id: 'staff-1' },
  webSessionId: 'session-1',
  utsBrowserSession: session,
};
const input = { service: 'db', name: 'test', ttlDays: 7, permissionGeneration: 1 } as const;

describe('internal-read-proxy web client', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      INTERNAL_READ_PROXY_URL: 'http://localhost:8828',
    });
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected proxy call'));
    mockExistingBrowserSessionSetup.mockReturnValue({ environment: 'development' });
    mockMintAccountToken.mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    mockWorkloadToken.mockResolvedValue('sts-token');
    mockStsWithin.mockResolvedValue('sts-token');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([undefined, { ...session, generation: null }, { ...session, reservationLive: true }])(
    'refuses an unavailable browser session before minting either credential',
    async mintSession => {
      await expect(
        mintInternalReadProxyToken({ ...ctx, utsBrowserSession: mintSession }, input)
      ).rejects.toThrow(InternalReadProxyStepUpRequiredError);
      expect(mockWorkloadToken).not.toHaveBeenCalled();
      expect(mockMintAccountToken).not.toHaveBeenCalled();
    }
  );

  it('refuses an invalid proxy URL before minting credentials or dispatching', async () => {
    process.env.INTERNAL_READ_PROXY_URL = 'invalid-proxy-url';
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      reason: 'not_configured',
    });
    expect(mockWorkloadToken).not.toHaveBeenCalled();
    expect(mockMintAccountToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an unconfigured browser setup without starting a workload mint', async () => {
    mockExistingBrowserSessionSetup.mockReturnValue(null);
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      reason: 'not_configured',
    });
    expect(mockWorkloadToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { issuer: 'workload', mint: mockWorkloadToken },
    { issuer: 'staff', mint: mockMintAccountToken },
  ])(
    'classifies a $issuer credential failure as preflight and does not dispatch',
    async ({ mint }) => {
      mint.mockRejectedValue(new Error('Issuer is down'));
      await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
        status: 503,
        code: 'unavailable',
        reason: 'preflight',
      });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('treats a thrown browser setup error as preflight without dispatching', async () => {
    const cause = new TypeError('Invalid URL');
    mockExistingBrowserSessionSetup.mockImplementationOnce(() => {
      throw cause;
    });
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      reason: 'preflight',
      cause,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves a proxy response that explicitly reports missing configuration', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValue(Response.json({ status: 'not_configured' }, { status: 503 }));
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      reason: 'not_configured',
    });
  });

  it.each([
    {
      label: 'a structured outage',
      response: () =>
        Response.json({ status: 'unavailable', retryAfterSeconds: 30 }, { status: 503 }),
      status: 503,
    },
    { label: 'a bare 5xx', response: () => new Response(null, { status: 500 }), status: 500 },
    {
      label: 'a success payload with a 5xx status',
      response: () => Response.json({ status: 'listed', tokens: [] }, { status: 500 }),
      status: 500,
    },
    { label: 'invalid JSON', response: () => new Response('<html>'), status: 502 },
  ])('classifies $label as a dispatched failure', async ({ response, status }) => {
    jest.mocked(fetch).mockResolvedValue(response());
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status,
      reason: 'upstream',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    new TypeError('fetch failed'),
    new DOMException('The operation timed out', 'TimeoutError'),
  ])('classifies a fetch %p as a dispatched failure', async error => {
    jest.mocked(fetch).mockRejectedValue(error);
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      code: 'unavailable',
      reason: 'upstream',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses cleartext http:// for non-loopback proxy hosts before sending credentials', async () => {
    process.env.INTERNAL_READ_PROXY_URL = 'http://internal-read-proxy.example.com';
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      code: 'not_configured',
      reason: 'not_configured',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('cancels a redirect response body without waiting before reporting unexpected_redirect', async () => {
    const stalled = Promise.withResolvers<void>();
    const cancel = jest.fn(() => stalled.promise);
    const response = new Response(null, { status: 302, headers: { location: 'https://other' } });
    Object.defineProperty(response, 'body', { value: { cancel } });
    jest.mocked(fetch).mockResolvedValue(response);

    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 502,
      code: 'unexpected_redirect',
      reason: 'upstream',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    stalled.resolve();
  });

  it('mints the subject-revocation sts token via the deadline-bounded shared client', async () => {
    jest.mocked(fetch).mockResolvedValue(Response.json({ status: 'revoked', revokedCount: 1 }));
    const deadlineMs = Date.now() + 5_000;
    const result = await revokeInternalReadProxySubject(
      { operationId: 'op-1', subject: 'user-1', maxGeneration: 1, reason: 'permission_revoked' },
      { deadlineMs }
    );
    expect(result.status).toBe('revoked');
    expect(mockStsWithin).toHaveBeenCalledTimes(1);
    expect(mockStsWithin).toHaveBeenCalledWith(
      'http://localhost:8825',
      expect.anything(),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    );
    const init = jest.mocked(fetch).mock.calls[0]?.[1];
    expect(init?.headers).toMatchObject({ authorization: 'Bearer sts-token' });
  });

  it('uses a pre-fetched workload token without minting and honors the drain timeout constant', async () => {
    expect(REVOKE_DRAIN_TIMEOUT_MS).toBe(5_000);
    jest.mocked(fetch).mockResolvedValue(Response.json({ status: 'revoked', revokedCount: 1 }));
    const result = await revokeInternalReadProxySubject(
      { operationId: 'op-1', subject: 'user-1', maxGeneration: 1, reason: 'permission_revoked' },
      { timeoutMs: REVOKE_DRAIN_TIMEOUT_MS, workloadToken: 'warmed-token' }
    );
    expect(result.status).toBe('revoked');
    expect(mockWorkloadToken).not.toHaveBeenCalled();
    expect(mockStsWithin).not.toHaveBeenCalled();
    const init = jest.mocked(fetch).mock.calls[0]?.[1];
    expect(init?.headers).toMatchObject({ authorization: 'Bearer warmed-token' });
  });

  it('warms the revocation token once through the shared mint', async () => {
    await expect(warmRevocationToken()).resolves.toBe('sts-token');
    expect(mockWorkloadToken).toHaveBeenCalledTimes(1);
    expect(mockStsWithin).not.toHaveBeenCalled();
  });

  it('warms the revocation token within a deadline via the bounded client', async () => {
    const deadlineMs = Date.now() + 5_000;
    await expect(warmRevocationToken({ deadlineMs })).resolves.toBe('sts-token');
    expect(mockStsWithin).toHaveBeenCalledTimes(1);
    expect(mockStsWithin).toHaveBeenCalledWith(
      'http://localhost:8825',
      expect.anything(),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    );
  });

  it('throws deadline-exceeded for a past deadline before minting', async () => {
    await expect(
      revokeInternalReadProxySubject(
        { operationId: 'op-1', subject: 'user-1', maxGeneration: 1, reason: 'permission_revoked' },
        { deadlineMs: Date.now() - 1 }
      )
    ).rejects.toBeInstanceOf(InternalReadProxyDeadlineExceededError);
    expect(mockStsWithin).not.toHaveBeenCalled();
  });
});
