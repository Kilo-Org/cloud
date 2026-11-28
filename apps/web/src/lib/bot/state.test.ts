import { createMemoryState } from '@chat-adapter/state-memory';
import { createRedisState } from '@chat-adapter/state-redis';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { getChatState } from './state';

// Both state packages export only an `import` entry, which Jest's CommonJS resolver cannot load,
// so both factories are virtual stubs (as in `linear-adapter.test.ts`); no real adapter is built.
jest.mock(
  '@chat-adapter/state-redis',
  () => ({
    createRedisState: jest.fn((options: { url: string }) => ({ kind: 'redis', url: options.url })),
  }),
  { virtual: true }
);
jest.mock(
  '@chat-adapter/state-memory',
  () => ({ createMemoryState: jest.fn(() => ({ kind: 'memory' })) }),
  { virtual: true }
);

const mockedCreateRedisState = jest.mocked(createRedisState);
const mockedCreateMemoryState = jest.mocked(createMemoryState);

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  mockedCreateRedisState.mockClear();
  mockedCreateMemoryState.mockClear();
});

describe('getChatState', () => {
  it('uses one in-memory state when REDIS_URL is not configured', async () => {
    installServerSecretRead(async () => '');

    const first = await getChatState();

    expect(await getChatState()).toBe(first);
    expect(mockedCreateRedisState).not.toHaveBeenCalled();
    expect(mockedCreateMemoryState).toHaveBeenCalledTimes(1);
  });

  it('passes the URL it read to the Redis state and reuses it while the URL is unchanged', async () => {
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(
      async () => 'redis://first.example:6379'
    );
    installServerSecretRead(read);

    const first = await getChatState();
    expect(await getChatState()).toBe(first);
    expect(mockedCreateRedisState).toHaveBeenCalledTimes(1);
    expect(mockedCreateRedisState).toHaveBeenCalledWith({ url: 'redis://first.example:6379' });
    expect(read).toHaveBeenCalledWith('REDIS_URL', true);

    read.mockResolvedValue('redis://rotated.example:6379');
    expect(await getChatState()).not.toBe(first);
    expect(mockedCreateRedisState).toHaveBeenCalledTimes(2);
  });

  it('rejects when the read fails instead of falling back to the in-memory state', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(getChatState()).rejects.toThrow('STS unavailable');
    expect(mockedCreateRedisState).not.toHaveBeenCalled();
  });
});
