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
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  hashInternalReadProxyMintParams,
} from '@kilocode/sts-contracts';
import {
  InternalReadProxyDeadlineExceededError,
  InternalReadProxyStepUpRequiredError,
  listInternalReadProxyTokens,
  mintInternalReadProxyToken,
  revokeInternalReadProxySubject,
  revokeInternalReadProxyToken,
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

  it.each([
    undefined,
    { ...session, generation: null },
    { ...session, reservationLive: true },
    { ...session, expiresAt: Math.floor(Date.now() / 1000) - 1 },
  ])(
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

  it('rejects an oversized declared response before parsing it', async () => {
    jest
      .mocked(fetch)
      .mockResolvedValue(
        Response.json(
          { status: 'revoked', revokedCount: 1 },
          { headers: { 'content-length': String(2 * 1024 * 1024) } }
        )
      );
    await expect(
      revokeInternalReadProxySubject({
        operationId: 'op-1',
        subject: 'user-1',
        maxGeneration: 1,
        reason: 'permission_revoked',
      })
    ).rejects.toMatchObject({ status: 502, code: 'unexpected_response', reason: 'upstream' });
  });

  it('cancels the body of a declared-oversize response', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ status: 'revoked', revokedCount: 1 }))
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    jest
      .mocked(fetch)
      .mockResolvedValue(
        new Response(stream, { headers: { 'content-length': String(2 * 1024 * 1024) } })
      );
    await expect(
      revokeInternalReadProxySubject({
        operationId: 'op-1',
        subject: 'user-1',
        maxGeneration: 1,
        reason: 'permission_revoked',
      })
    ).rejects.toMatchObject({ status: 502, code: 'unexpected_response', reason: 'upstream' });
    expect(cancelled).toBe(true);
  });

  it('rejects a streamed response that crosses the decoded-byte cap', async () => {
    const body = JSON.stringify({ status: 'revoked', revokedCount: 1 });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.enqueue(new TextEncoder().encode('x'.repeat(2 * 1024 * 1024)));
        controller.close();
      },
    });
    jest.mocked(fetch).mockResolvedValue(new Response(stream));
    await expect(
      revokeInternalReadProxySubject({
        operationId: 'op-1',
        subject: 'user-1',
        maxGeneration: 1,
        reason: 'permission_revoked',
      })
    ).rejects.toMatchObject({ status: 502, code: 'unexpected_response', reason: 'upstream' });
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

  it('clears the request timer after a fast response so its signal never aborts', async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      jest.mocked(fetch).mockImplementation(async (_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return Response.json({ status: 'revoked', revokedCount: 1 });
      });
      await expect(
        revokeInternalReadProxySubject({
          operationId: 'op-1',
          subject: 'user-1',
          maxGeneration: 1,
          reason: 'permission_revoked',
        })
      ).resolves.toMatchObject({ status: 'revoked' });
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      await jest.advanceTimersByTimeAsync(10_000);
      // The timer was cleared in `finally`; advancing past the bound must not abort.
      expect(capturedSignal?.aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts a hung fetch when the clearable request timer fires', async () => {
    jest.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      jest.mocked(fetch).mockImplementation((_input, init) => {
        const signal = init?.signal;
        capturedSignal = signal ?? undefined;
        const { promise, reject } = Promise.withResolvers<Response>();
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        return promise;
      });
      const assertion = expect(
        revokeInternalReadProxySubject({
          operationId: 'op-1',
          subject: 'user-1',
          maxGeneration: 1,
          reason: 'permission_revoked',
        })
      ).rejects.toMatchObject({ status: 503, code: 'unavailable', reason: 'upstream' });
      await jest.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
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

  it('sends canonical readProxyMint binding target on mint and omits it on list/revoke', async () => {
    const r2Input = {
      service: 'r2' as const,
      name: 'R2 debug',
      ttlDays: 1 as const,
      permissionGeneration: 1,
      allowedBuckets: ['kilocode-sessions', 'cloud-agent-runtime'] as (
        | 'kilocode-sessions'
        | 'cloud-agent-runtime'
      )[],
    };
    const expectedHash = await hashInternalReadProxyMintParams(r2Input);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        Response.json(
          {
            status: 'minted',
            token: `kilo_irp_r2_${'A'.repeat(43)}`,
            summary: {
              tokenId: '11111111-1111-4111-8111-111111111111',
              service: 'r2',
              name: 'R2 debug',
              lastFour: 'AAAA',
              createdAt: '2026-12-10T00:00:00.000Z',
              expiresAt: '2026-12-11T00:00:00.000Z',
              lastUsedAt: null,
              revokedAt: null,
              allowedBuckets: ['kilocode-sessions', 'cloud-agent-runtime'],
            },
          },
          { status: 201 }
        )
      )
      .mockResolvedValueOnce(Response.json({ status: 'listed', tokens: [] }))
      .mockResolvedValueOnce(Response.json({ status: 'revoked', revokedCount: 1 }));

    await mintInternalReadProxyToken(ctx, r2Input);
    expect(mockMintAccountToken).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: {
          scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
          readProxyMint: {
            service: 'r2',
            ttl_days: 1,
            params_hash: expectedHash,
          },
        },
      })
    );

    await listInternalReadProxyTokens(ctx, { service: 'r2' });
    expect(mockMintAccountToken).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE },
      })
    );

    await revokeInternalReadProxyToken(ctx, {
      tokenId: '11111111-1111-4111-8111-111111111111',
      service: 'r2',
    });
    expect(mockMintAccountToken).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: { scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE },
      })
    );
  });
});
