import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  MILVUS_ADDRESS: 'milvus.invalid',
}));

const name = 'MILVUS_TOKEN';
const token = 'synthetic-milvus-token';

describe('getMilvusClient', () => {
  let previousEnv: string | undefined;
  let previousReader: typeof globalThis.__kilocodeServerSecretRead;

  beforeEach(() => {
    previousEnv = process.env[name];
    previousReader = globalThis.__kilocodeServerSecretRead;
    process.env[name] = token;
  });

  afterEach(() => {
    if (previousEnv === undefined) delete process.env[name];
    else process.env[name] = previousEnv;
    globalThis.__kilocodeServerSecretRead = previousReader;
    jest.restoreAllMocks();
  });

  test('uses the runtime legacy token for authentication', async () => {
    const { getMilvusClient } = await import('./milvus');
    globalThis.__kilocodeServerSecretRead = undefined;
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ code: 0, data: { has: true } }));
    const client = await getMilvusClient();
    await expect(
      client.hasCollection({ collection_name: 'synthetic-collection' })
    ).resolves.toEqual({ value: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://milvus.invalid/v2/vectordb/collections/has',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
      })
    );
  });

  test.each(['', ' \t '])(
    'rejects a blank selected token before constructing the client (%j)',
    async value => {
      const { getMilvusClient } = await import('./milvus');
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('unexpected fetch'));
      const read = jest.fn(async (_name: string, _fallback: string) => value);
      installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
      await expect(getMilvusClient()).rejects.toMatchObject({ reason: 'missing' });
      expect(read).toHaveBeenCalledWith(name, '');
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );
});
