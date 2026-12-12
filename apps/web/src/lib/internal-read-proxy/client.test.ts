const mockExistingBrowserSessionSetup = jest.fn();
const mockMintAccountToken = jest.fn();
const mockWorkloadToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: (...args: unknown[]) => mockExistingBrowserSessionSetup(...args),
  mintFromRequestSession: (...args: unknown[]) => mockMintAccountToken(...args),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  StsTokenTimeoutError: class StsTokenTimeoutError extends Error {},
  localStsIssuer: () => 'http://localhost:8825',
  stsServiceToken: () => mockWorkloadToken(),
  stsServiceTokenFrom: () => mockWorkloadToken(),
  stsServiceTokenWithin: jest.fn(async () => 'sts-token'),
}));

import { InternalReadProxyStepUpRequiredError, mintInternalReadProxyToken } from './client';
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
    mockExistingBrowserSessionSetup.mockReturnValue({ environment: 'development' });
    mockMintAccountToken.mockResolvedValue({ kind: 'issued', token: 'staff-token' });
    mockWorkloadToken.mockResolvedValue('sts-token');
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

  it('refuses an unconfigured browser setup without starting a workload mint', async () => {
    mockExistingBrowserSessionSetup.mockReturnValue(null);
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      code: 'not_configured',
    });
    expect(mockWorkloadToken).not.toHaveBeenCalled();
  });

  it('classifies a workload mint rejection as service unavailable', async () => {
    mockWorkloadToken.mockRejectedValue(new Error('STS is down'));
    await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
      status: 503,
      code: 'unavailable',
    });
  });

  it('classifies a structured upstream outage as service unavailable', async () => {
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ status: 'unavailable', retryAfterSeconds: 30 }, { status: 503 })
      );
    try {
      await expect(mintInternalReadProxyToken(ctx, input)).rejects.toMatchObject({
        status: 503,
        code: 'unavailable',
      });
    } finally {
      fetch.mockRestore();
    }
  });
});
