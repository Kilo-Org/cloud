const mockExistingBrowserSessionSetup = jest.fn();
const mockMintAccountToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: (...args: unknown[]) => mockExistingBrowserSessionSetup(...args),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  StsTokenTimeoutError: class StsTokenTimeoutError extends Error {},
  localStsIssuer: () => 'http://localhost:8825',
  stsServiceToken: jest.fn(async () => 'sts-token'),
  stsServiceTokenFrom: jest.fn(async () => 'sts-token'),
  stsServiceTokenWithin: jest.fn(async () => 'sts-token'),
}));

import { InternalReadProxyStepUpRequiredError, mintInternalReadProxyToken } from './client';

describe('internal-read-proxy web client', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistingBrowserSessionSetup.mockReturnValue({
      client: { mintAccountToken: mockMintAccountToken },
    });
  });

  it('refuses token minting when utsBrowserSession has reservationLive or null generation', async () => {
    await expect(
      mintInternalReadProxyToken(
        {
          handle: 'handle-1',
          expiresAt: 9999999999,
          generation: '1',
          reservationLive: true,
          sso: null,
        },
        {
          service: 'db',
          name: 'test',
          ttlDays: 7,
          permissionGeneration: 1,
        }
      )
    ).rejects.toThrow(InternalReadProxyStepUpRequiredError);
    expect(mockMintAccountToken).not.toHaveBeenCalled();

    await expect(
      mintInternalReadProxyToken(
        {
          handle: 'handle-1',
          expiresAt: 9999999999,
          generation: null,
          reservationLive: false,
          sso: null,
        },
        {
          service: 'db',
          name: 'test',
          ttlDays: 7,
          permissionGeneration: 1,
        }
      )
    ).rejects.toThrow(InternalReadProxyStepUpRequiredError);
    expect(mockMintAccountToken).not.toHaveBeenCalled();

    await expect(
      mintInternalReadProxyToken(undefined, {
        service: 'db',
        name: 'test',
        ttlDays: 7,
        permissionGeneration: 1,
      })
    ).rejects.toThrow(InternalReadProxyStepUpRequiredError);
    expect(mockMintAccountToken).not.toHaveBeenCalled();
  });
});
