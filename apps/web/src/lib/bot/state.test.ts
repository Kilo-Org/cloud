import { EventEmitter } from 'node:events';
import type { Logger } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createRedisState } from '@chat-adapter/state-redis';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createChatState } from './state';

const mockRedisConnect = jest.fn<Promise<void>, []>(async () => {});
const mockRedisClient = new EventEmitter();

jest.mock(
  '@chat-adapter/state-redis',
  () => ({
    createRedisState: jest.fn((options?: { url?: string; logger?: Logger }) => {
      mockRedisClient.on('error', (error: Error) => {
        options?.logger?.error('Redis client error', { error });
      });
      return {
        connect: mockRedisConnect,
        disconnect: jest.fn(async () => {}),
        get: jest.fn(async () => options?.url ?? process.env.REDIS_URL),
      };
    }),
  }),
  { virtual: true }
);

jest.mock(
  '@chat-adapter/state-memory',
  () => ({
    createMemoryState: jest.fn(() => ({ get: jest.fn(async () => 'memory') })),
  }),
  { virtual: true }
);

const initialRead = globalThis.__kilocodeServerSecretRead;
const envUrl = 'redis://env.example.test:6379';
const stsUrl = 'redis://selected.example.test:6379';

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = initialRead;
  mockRedisClient.removeAllListeners('error');
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

function setSource(source: string | undefined, url: string | undefined): void {
  jest.replaceProperty(process, 'env', { ...process.env, SECRETS_SOURCE: source, REDIS_URL: url });
}

it.each([undefined, 'env'])(
  'keeps legacy adapters and constructor arguments with %s',
  async source => {
    setSource(source, undefined);
    await expect(createChatState().get('key')).resolves.toBe('memory');
    setSource(source, envUrl);
    await expect(createChatState().get('key')).resolves.toBe(envUrl);
    expect(createRedisState).toHaveBeenCalledWith(expect.objectContaining({ url: undefined }));
  }
);

it('reads only on use and shares a single adapter across operations', async () => {
  setSource('sts', envUrl);
  const read = jest.fn<Promise<string>, [string, string]>(async () => stsUrl);
  const adapter = createChatState();
  expect(read).not.toHaveBeenCalled();
  installServerSecretRead(Object.assign(read, { fromSts: () => true }));

  await adapter.connect();
  await expect(adapter.get('key')).resolves.toBe(stsUrl);
  expect(createRedisState).toHaveBeenCalledWith(expect.objectContaining({ url: stsUrl }));
  expect(createRedisState).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
});

it('does not use the environment or a memory adapter when the selected read rejects', async () => {
  setSource('sts', envUrl);
  installServerSecretRead(async () => {
    throw new Error('STS unavailable');
  });

  await expect(createChatState().connect()).rejects.toThrow('STS unavailable');
  expect(createRedisState).not.toHaveBeenCalled();
  expect(createMemoryState).not.toHaveBeenCalled();
});

it('does not log a credential echoed by a Redis error event', async () => {
  setSource('sts', envUrl);
  installServerSecretRead(async () => stsUrl);
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  await createChatState().connect();

  const marker = 'synthetic-auth-marker';
  const error = Object.assign(new Error(`AUTH refused ${marker}`), { name: marker });
  mockRedisClient.emit('error', error);

  expect(log.mock.calls).toEqual([['Bot Redis adapter error', { errorClass: 'Error' }]]);
});

it.each(['constructor', 'connection'])('sanitizes a Redis %s error', async failure => {
  const malformed = 'redis://fixture:fixture-password@example.test:invalid';
  setSource('sts', envUrl);
  installServerSecretRead(async () => malformed);
  const rejectUrl = (): never => {
    throw new Error(new URL(malformed).hostname);
  };
  if (failure === 'constructor') {
    jest.mocked(createRedisState).mockImplementationOnce(rejectUrl);
  } else {
    mockRedisConnect.mockImplementationOnce(async () => rejectUrl());
  }

  const result = await createChatState()
    .connect()
    .catch((error: unknown) => error);
  expect(result).toEqual(new Error('Bot Redis state is unavailable'));
  expect(result).not.toHaveProperty('input');
  expect(result).not.toHaveProperty('cause');
  expect(String(result)).not.toContain('fixture-password');
});
