import { Redis } from '@upstash/redis';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  getDeferredRedisClient,
  getRedisClient,
  getReplicaReadRedisClient,
} from '@kilocode/web-shared/lib/redis';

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
  jest.restoreAllMocks();
});

describe('getRedisClient', () => {
  it('constructs Redis from only the KV aliases', async () => {
    const url = 'https://kv-unset.example.test';
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UPSTASH_REDIS_REST_URL: undefined,
      UPSTASH_REDIS_REST_TOKEN: undefined,
      KV_REST_API_URL: url,
      KV_REST_API_TOKEN: 'fixture-kv-token',
    });

    await getRedisClient();
    expect(MockedRedis).toHaveBeenCalledWith(
      expect.objectContaining({ url, token: 'fixture-kv-token' })
    );
  });

  it('prefers the Upstash names when both names are set', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UPSTASH_REDIS_REST_URL: 'https://upstash.example.test',
      UPSTASH_REDIS_REST_TOKEN: 'fixture-upstash-token',
      KV_REST_API_URL: 'https://kv.example.test',
      KV_REST_API_TOKEN: 'fixture-kv-token',
    });

    await getRedisClient();
    expect(MockedRedis).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://upstash.example.test',
        token: 'fixture-upstash-token',
      })
    );
  });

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

  it('keeps a replica read client without Read Your Writes', async () => {
    installRead(async () => 'token-e');

    const replicaRead = await getReplicaReadRedisClient();
    expect(replicaRead).not.toBe(await getRedisClient());
    expect(replicaRead).not.toBe(await getDeferredRedisClient());
    expect(await getReplicaReadRedisClient()).toBe(replicaRead);
    expect(MockedRedis).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'token-e', readYourWrites: false, retry: false })
    );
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
