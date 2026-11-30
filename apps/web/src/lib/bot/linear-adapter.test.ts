import { describe, expect, test } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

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

// Force every Linear env var to the empty-string value getEnvVariable returns
// when the var is missing. config.server snapshots these at module load time.
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  LINEAR_CLIENT_ID: '',
  LINEAR_CLIENT_SECRET: '',
  LINEAR_WEBHOOK_SECRET: '',
}));

describe('linear-adapter module', () => {
  test('imports without throwing when LINEAR_* env vars are unset', async () => {
    await expect(import('./linear-adapter')).resolves.toBeDefined();
  });

  test('creates the configured Linear adapter on first use', async () => {
    const { getLinearAdapter } = await import('./linear-adapter');
    await expect(getLinearAdapter()).resolves.toBeDefined();
  });

  test('does not use the cached environment adapter if an enrolled read fails', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const { getLinearAdapter } = await import('./linear-adapter');
    const envAdapter = await getLinearAdapter();
    const error = new Error('credential unavailable');
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) => {
          if (name === 'LINEAR_CLIENT_SECRET') throw error;
          return envValue;
        },
        { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' }
      )
    );

    try {
      await expect(getLinearAdapter()).rejects.toThrow('Linear adapter credentials unavailable');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
    await expect(getLinearAdapter()).resolves.toBe(envAdapter);
  });
});
