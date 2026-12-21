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

  test('creates all collection indexes in a single request before loading', async () => {
    const { ensureCollectionExists } = await import('./milvus');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      Response.json({
        code: 0,
        data: String(input).endsWith('/collections/has') ? { has: false } : {},
      })
    );

    await ensureCollectionExists('synthetic-collection', 256);

    const calls = fetchSpy.mock.calls.map(([input, init]) => ({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    }));
    const indexCalls = calls.filter(call => call.url.endsWith('/v2/vectordb/indexes/create'));
    expect(indexCalls).toHaveLength(1);
    expect(indexCalls[0].body).toEqual({
      collectionName: 'synthetic-collection',
      indexParams: [
        { fieldName: 'vector', indexType: 'AUTOINDEX', metricType: 'COSINE' },
        { fieldName: 'organization_id', indexType: 'INVERTED' },
        { fieldName: 'project_id', indexType: 'INVERTED' },
        { fieldName: 'git_branch', indexType: 'INVERTED' },
        { fieldName: 'file_path', indexType: 'INVERTED' },
      ],
    });
    expect(calls.map(call => call.url)).toContain(
      'https://milvus.invalid/v2/vectordb/collections/load'
    );
  });

  test('defaults the collection vector dimension to the shared embedding dimension', async () => {
    const { ensureCollectionExists } = await import('./milvus');
    const { DEFAULT_EMBEDDING_DIMENSIONS } = await import('../embeddings/embedding-providers');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      Response.json({
        code: 0,
        data: String(input).endsWith('/collections/has') ? { has: false } : {},
      })
    );

    await ensureCollectionExists('synthetic-collection');

    const createCall = fetchSpy.mock.calls.find(([input]) =>
      String(input).endsWith('/v2/vectordb/collections/create')
    );
    const body = JSON.parse(String(createCall?.[1]?.body)) as {
      schema: {
        fields: { fieldName: string; elementTypeParams?: { dim?: string } }[];
      };
    };
    expect(
      body.schema.fields.find(field => field.fieldName === 'vector')?.elementTypeParams?.dim
    ).toBe(String(DEFAULT_EMBEDDING_DIMENSIONS));
  });

  test('honors an explicit vector dimension override', async () => {
    const { ensureCollectionExists } = await import('./milvus');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      Response.json({
        code: 0,
        data: String(input).endsWith('/collections/has') ? { has: false } : {},
      })
    );

    await ensureCollectionExists('synthetic-collection', 128);

    const createCall = fetchSpy.mock.calls.find(([input]) =>
      String(input).endsWith('/v2/vectordb/collections/create')
    );
    const body = JSON.parse(String(createCall?.[1]?.body)) as {
      schema: {
        fields: { fieldName: string; elementTypeParams?: { dim?: string } }[];
      };
    };
    expect(
      body.schema.fields.find(field => field.fieldName === 'vector')?.elementTypeParams?.dim
    ).toBe('128');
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
