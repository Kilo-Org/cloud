import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from './uts-error';
import { fetchPersonalGatewayModels } from './uts-gateway';

const deps = vi.hoisted(() => ({
  currentAuthEpoch: vi.fn(),
  fetch: vi.fn(),
  gatewayAccessToken: vi.fn(),
  gatewayOrigin: vi.fn(),
}));

vi.mock('expo/fetch', () => ({ fetch: deps.fetch }));
vi.mock('./auth-epoch', () => ({ currentAuthEpoch: deps.currentAuthEpoch }));
vi.mock('./uts-api', () => ({
  gatewayAccessToken: deps.gatewayAccessToken,
  gatewayOrigin: deps.gatewayOrigin,
}));

describe('fetchPersonalGatewayModels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deps.currentAuthEpoch.mockReturnValue(7);
    deps.gatewayOrigin.mockReturnValue('https://gateway.example.com');
    deps.gatewayAccessToken.mockResolvedValue('token-1');
  });

  it('requests models with the captured epoch and gateway options', async () => {
    const response = Response.json({ data: [] });
    deps.fetch.mockResolvedValue(response);

    const result = await fetchPersonalGatewayModels();

    expect(result).toBe(response);
    expect(deps.gatewayOrigin).toHaveBeenCalledTimes(1);
    expect(deps.gatewayAccessToken).toHaveBeenCalledTimes(1);
    expect(deps.gatewayAccessToken).toHaveBeenCalledWith(7);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.fetch).toHaveBeenCalledWith('https://gateway.example.com/api/v1/models', {
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: 'Bearer token-1' },
    });
  });

  it('propagates a missing gateway origin without requesting a token or models', async () => {
    const error = new MobileUtsError('resource_not_available');
    deps.gatewayOrigin.mockImplementation(() => {
      throw error;
    });

    await expect(fetchPersonalGatewayModels()).rejects.toBe(error);

    expect(deps.gatewayAccessToken).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
  });
});
