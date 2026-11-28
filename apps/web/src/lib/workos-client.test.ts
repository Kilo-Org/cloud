import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as ServerSecret from '@kilocode/web-shared/lib/server-secret';
import type * as WorkOSModule from '@workos-inc/node';
import type * as WorkOSClient from './workos-client';

const mockReadServerSecret = jest.fn<(name: string) => Promise<string>>();

// `jest.mock` from `@jest/globals` is not hoisted here, so both mocks are registered before the
// modules under test are imported; neither then binds the real reader or constructor.
jest.doMock('@kilocode/web-shared/lib/server-secret', () => {
  const actual = jest.requireActual<typeof ServerSecret>('@kilocode/web-shared/lib/server-secret');
  return {
    memoizeLatest: actual.memoizeLatest,
    readServerSecret: (name: string) => mockReadServerSecret(name),
  };
});
jest.doMock('@workos-inc/node', () => ({
  WorkOS: jest.fn().mockImplementation((apiKey: unknown) => ({ apiKey })),
}));

let MockWorkOS: jest.Mocked<typeof WorkOSModule.WorkOS>;
let getWorkOS: typeof WorkOSClient.getWorkOS;
let callsAtModuleLoad: { reads: number; builds: number };

beforeAll(async () => {
  MockWorkOS = jest.mocked((await import('@workos-inc/node')).WorkOS);
  ({ getWorkOS } = await import('./workos-client'));
  // Recorded before any `beforeEach` clears the mocks' history.
  callsAtModuleLoad = {
    reads: mockReadServerSecret.mock.calls.length,
    builds: MockWorkOS.mock.calls.length,
  };
});

describe('getWorkOS', () => {
  beforeEach(() => {
    mockReadServerSecret.mockReset();
  });

  it('reads nothing at module load', () => {
    expect(callsAtModuleLoad).toEqual({ reads: 0, builds: 0 });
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
