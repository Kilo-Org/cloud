import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  installServerSecretRead,
  isSecretUnavailableError,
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
  LINEAR_CLIENT_ID: 'fixture-linear-client-id',
}));

afterEach(() => {
  jest.restoreAllMocks();
});

describe('linear-adapter module', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env });
  });

  test('imports without throwing when Linear secrets are unset', async () => {
    delete process.env.LINEAR_CLIENT_SECRET;
    delete process.env.LINEAR_WEBHOOK_SECRET;
    // Load a fresh module instance after removing credentials to exercise its import boundary.
    await jest.isolateModulesAsync(async () => {
      await expect(import('./linear-adapter')).resolves.toBeDefined();
    });
  });

  test('creates the configured Linear adapter on first use', async () => {
    process.env.LINEAR_CLIENT_SECRET = ' fixture-client-secret\n';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
    await expect(getLinearAdapter()).resolves.toMatchObject({
      config: {
        clientSecret: ' fixture-client-secret\n',
        webhookSecret: 'fixture-webhook-secret',
      },
    });
  });

  test('preserves SecretUnavailableError as the cause of credential failures', async () => {
    process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const secretError = Object.assign(new Error('hidden secret'), {
      name: 'SecretUnavailableError',
    });
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) => {
          if (name === 'LINEAR_CLIENT_SECRET') throw secretError;
          return envValue;
        },
        { fromSts: (name: string) => name === 'LINEAR_CLIENT_SECRET' }
      )
    );

    try {
      let caught: unknown;
      try {
        await getLinearAdapter();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('Linear adapter credentials unavailable');
      expect(isSecretUnavailableError(caught)).toBe(true);
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  test('does not use the cached environment adapter if an enrolled read fails', async () => {
    process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret';
    process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
    const originalReader = globalThis.__kilocodeServerSecretRead;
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

  test.each([
    ['LINEAR_CLIENT_SECRET', ''],
    ['LINEAR_WEBHOOK_SECRET', ' \t\n'],
  ])(
    'rejects blank selected %s instead of using its environment value',
    async (secretName, value) => {
      process.env.LINEAR_CLIENT_SECRET = 'fixture-client-secret';
      process.env.LINEAR_WEBHOOK_SECRET = 'fixture-webhook-secret';
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(async (name: string, env: string) => (name === secretName ? value : env), {
          fromSts: (name: string) => name === secretName,
        })
      );

      try {
        await expect(getLinearAdapter()).rejects.toThrow('Linear adapter credentials unavailable');
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
    }
  );
});
