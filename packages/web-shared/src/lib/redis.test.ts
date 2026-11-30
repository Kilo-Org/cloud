import { Redis } from '@upstash/redis';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { getDeferredRedisClient, getRedisClient } from '@kilocode/web-shared/lib/redis';

jest.mock('@upstash/redis', () => ({
  Redis: jest.fn(),
}));

const MockedRedis = jest.mocked(Redis);

function installRead(token: () => Promise<string>) {
  const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(token);
  installServerSecretRead(read);
  return read;
}

beforeEach(() => {
  MockedRedis.mockClear();
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  delete process.env.UPSTASH_REDIS_REST_URL;
});

describe('getRedisClient', () => {
  it('builds nothing at import and reads the token on each call', async () => {
    expect(MockedRedis).not.toHaveBeenCalled();
    const read = installRead(async () => 'token-a');

    const first = await getRedisClient();
    expect(await getRedisClient()).toBe(first);

    expect(read.mock.calls).toEqual([
      ['UPSTASH_REDIS_REST_TOKEN', ''],
      ['UPSTASH_REDIS_REST_TOKEN', ''],
    ]);
    expect(MockedRedis).toHaveBeenCalledTimes(1);
    expect(MockedRedis).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://redis.example.test',
        token: 'token-a',
        automaticDeserialization: false,
        retry: false,
      })
    );
  });

  it('builds a new client after the token changes', async () => {
    const read = installRead(async () => 'token-b');
    const first = await getRedisClient();
    read.mockResolvedValue('token-c');

    expect(await getRedisClient()).not.toBe(first);
    expect(MockedRedis).toHaveBeenCalledTimes(2);
  });

  it('keeps the deferred client separate', async () => {
    installRead(async () => 'token-d');

    expect(await getDeferredRedisClient()).not.toBe(await getRedisClient());
  });

  it('rejects without building a client when the token is unset', async () => {
    installRead(async () => '');

    await expect(getRedisClient()).rejects.toThrow('UPSTASH_REDIS_REST_TOKEN is not configured');
    expect(MockedRedis).not.toHaveBeenCalled();
  });

  it('rejects without reading the token when the URL is unset', async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    const read = installRead(async () => 'token-a');

    await expect(getRedisClient()).rejects.toThrow('UPSTASH_REDIS_REST_URL is not configured');
    expect(read).not.toHaveBeenCalled();
    expect(MockedRedis).not.toHaveBeenCalled();
  });

  it('rejects when the token read fails', async () => {
    installRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(getDeferredRedisClient()).rejects.toThrow('STS unavailable');
    expect(MockedRedis).not.toHaveBeenCalled();
  });
});
