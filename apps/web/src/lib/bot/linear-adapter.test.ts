import { describe, expect, test } from '@jest/globals';
import { createLinearAdapter } from '@chat-adapter/linear';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { getLinearAdapter } from './linear-adapter';

// Stub the chat-adapter Linear package to avoid pulling in network/runtime
// initialization. The real adapter just receives a config object.
jest.mock(
  '@chat-adapter/linear',
  () => ({
    createLinearAdapter: jest.fn((config: unknown) => ({
      __isStub: true,
      config,
      name: 'linear',
    })),
    LinearAdapter: class LinearAdapter {},
  }),
  { virtual: true }
);

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  LINEAR_CLIENT_ID: 'linear-client-id',
}));

const mockedCreateLinearAdapter = jest.mocked(createLinearAdapter);

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  mockedCreateLinearAdapter.mockClear();
});

describe('getLinearAdapter', () => {
  test('imports without reading a secret or building the adapter', async () => {
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async () => 'unused');
    installServerSecretRead(read);

    await jest.isolateModulesAsync(async () => {
      // A fresh module registry, so this import is the module's first load.
      await expect(import('./linear-adapter')).resolves.toBeDefined();
    });

    expect(read).not.toHaveBeenCalled();
    expect(mockedCreateLinearAdapter).not.toHaveBeenCalled();
  });

  test('passes the secrets it read and reuses the adapter until one changes', async () => {
    const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(
      async name => `sts-${name}`
    );
    installServerSecretRead(read);

    const first = await getLinearAdapter();
    expect(await getLinearAdapter()).toBe(first);
    expect(mockedCreateLinearAdapter).toHaveBeenCalledTimes(1);
    expect(mockedCreateLinearAdapter).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'linear-client-id',
        clientSecret: 'sts-LINEAR_CLIENT_SECRET',
        webhookSecret: 'sts-LINEAR_WEBHOOK_SECRET',
        mode: 'agent-sessions',
      })
    );
    expect(read).toHaveBeenCalledWith('LINEAR_CLIENT_SECRET', false);
    expect(read).toHaveBeenCalledWith('LINEAR_WEBHOOK_SECRET', false);

    read.mockImplementation(async name =>
      name === 'LINEAR_WEBHOOK_SECRET' ? 'sts-rotated' : `sts-${name}`
    );
    expect(await getLinearAdapter()).not.toBe(first);
    expect(mockedCreateLinearAdapter).toHaveBeenCalledTimes(2);
  });

  test('rejects without building an adapter when a read fails', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(getLinearAdapter()).rejects.toThrow('STS unavailable');
    expect(mockedCreateLinearAdapter).not.toHaveBeenCalled();
  });
});
