import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as ServerSecret from '@kilocode/web-shared/lib/server-secret';

const mockReadServerSecret = jest.fn<(name: string) => Promise<string>>();

jest.mock('@kilocode/web-shared/lib/server-secret', () => {
  const actual = jest.requireActual<typeof ServerSecret>('@kilocode/web-shared/lib/server-secret');
  return {
    memoizeLatest: actual.memoizeLatest,
    readServerSecret: (name: string) => mockReadServerSecret(name),
  };
});
jest.mock('@workos-inc/node', () => ({
  WorkOS: jest.fn().mockImplementation((apiKey: unknown) => ({ apiKey })),
}));

import { WorkOS } from '@workos-inc/node';
import { getWorkOS } from './workos-client';

const MockWorkOS = jest.mocked(WorkOS);

describe('getWorkOS', () => {
  beforeEach(() => {
    mockReadServerSecret.mockReset();
  });

  it('reads nothing at module load', () => {
    expect(mockReadServerSecret).not.toHaveBeenCalled();
    expect(MockWorkOS).not.toHaveBeenCalled();
  });

  it('reads WORKOS_API_KEY per call and reuses the client while the key is unchanged', async () => {
    mockReadServerSecret.mockResolvedValue('workos-key-a');

    const first = await getWorkOS();
    const second = await getWorkOS();

    expect(second).toBe(first);
    expect(mockReadServerSecret).toHaveBeenCalledTimes(2);
    expect(mockReadServerSecret).toHaveBeenCalledWith('WORKOS_API_KEY');
    expect(MockWorkOS).toHaveBeenCalledTimes(1);
    expect(MockWorkOS).toHaveBeenLastCalledWith('workos-key-a');
  });

  it('builds a new client when the key rotates', async () => {
    mockReadServerSecret.mockResolvedValueOnce('workos-key-a');
    const before = await getWorkOS();
    mockReadServerSecret.mockResolvedValueOnce('workos-key-b');
    const after = await getWorkOS();

    expect(after).not.toBe(before);
    expect(MockWorkOS).toHaveBeenLastCalledWith('workos-key-b');
  });

  it('rejects without building a client when the secret read fails', async () => {
    const callsBefore = MockWorkOS.mock.calls.length;
    mockReadServerSecret.mockRejectedValue(new Error('secret unavailable'));

    await expect(getWorkOS()).rejects.toThrow('secret unavailable');
    expect(MockWorkOS).toHaveBeenCalledTimes(callsBefore);
  });
});
