import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  isOpenAiModelServed,
  lookupOpenAiModelSupport,
  openAiServedModelsMetadataSource,
  resetServedModelIdsCache,
} from './served-models';
import { OPENAI_CHATGPT_API_URL } from './upstream';

const fetchMock = jest.fn<typeof fetch>();

function modelsResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ object: 'list', data: ids.map(id => ({ id })) }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('isOpenAiModelServed', () => {
  let originalApiKey: string | undefined;

  beforeEach(async () => {
    originalApiKey = process.env.OPENAI_CHATGPT_API_KEY;
    process.env.OPENAI_CHATGPT_API_KEY = 'partner-key';
    await db.delete(ai_gateway_metadata_cache).where(sql`true`);
    resetServedModelIdsCache();
    fetchMock.mockReset();
    global.fetch = fetchMock as typeof fetch;
  });

  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.OPENAI_CHATGPT_API_KEY;
    else process.env.OPENAI_CHATGPT_API_KEY = originalApiKey;
    resetServedModelIdsCache();
    jest.restoreAllMocks();
  });

  it('uses a supplied partner key without reading the secret store', async () => {
    const read = jest.fn(async () => 'env-key');
    installServerSecretRead(read);
    try {
      await db.insert(ai_gateway_metadata_cache).values({
        url: openAiServedModelsMetadataSource.url,
        data: { object: 'list', data: [{ id: 'gpt-5.6-luna' }] },
      });
      await expect(lookupOpenAiModelSupport('gpt-5.6-luna', 'resolved-key')).resolves.toBe(true);
    } finally {
      delete globalThis.__kilocodeServerSecretRead;
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('uses a supplied partner key for a live fetch without reading the secret store', async () => {
    const read = jest.fn(async () => 'env-key');
    installServerSecretRead(read);
    try {
      fetchMock.mockResolvedValue(modelsResponse(['gpt-5-nano']));

      await expect(lookupOpenAiModelSupport('gpt-5-nano', 'resolved-key')).resolves.toBe(true);
    } finally {
      delete globalThis.__kilocodeServerSecretRead;
    }
    expect(fetchMock).toHaveBeenCalledWith(
      `${OPENAI_CHATGPT_API_URL}/models`,
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: ['Bearer', 'resolved-key'].join(' '),
        }),
      })
    );
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])(
    'treats a %s supplied partner key as missing, keeping the route without calling OpenAI',
    async (_label, key) => {
      const read = jest.fn(async () => 'env-key');
      installServerSecretRead(read);
      try {
        await expect(lookupOpenAiModelSupport('gpt-5.6-luna-pro', key)).resolves.toBeNull();
        await expect(isOpenAiModelServed('gpt-5.6-luna-pro', key)).resolves.toBe(true);
      } finally {
        delete globalThis.__kilocodeServerSecretRead;
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    }
  );

  it('asks the delegated upstream for its model list', async () => {
    fetchMock.mockResolvedValue(modelsResponse(['gpt-5-nano']));

    await isOpenAiModelServed('gpt-5-nano');

    expect(fetchMock).toHaveBeenCalledWith(
      `${OPENAI_CHATGPT_API_URL}/models`,
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer partner-key' }),
      })
    );
  });

  it('uses the stored list without asking the upstream', async () => {
    await db.insert(ai_gateway_metadata_cache).values({
      url: openAiServedModelsMetadataSource.url,
      data: { object: 'list', data: [{ id: 'gpt-5.6-luna' }] },
    });

    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses an old stored list without asking the upstream', async () => {
    await db.insert(ai_gateway_metadata_cache).values({
      url: openAiServedModelsMetadataSource.url,
      data: { object: 'list', data: [{ id: 'gpt-5.6-luna' }] },
      updated_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks the upstream when the stored list is unusable', async () => {
    await db.insert(ai_gateway_metadata_cache).values({
      url: openAiServedModelsMetadataSource.url,
      data: { object: 'list', data: [] },
    });
    fetchMock.mockResolvedValue(modelsResponse(['gpt-5-nano']));

    await expect(isOpenAiModelServed('gpt-5-nano')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a model the project does not serve', async () => {
    fetchMock.mockResolvedValue(modelsResponse(['gpt-5.6-luna', 'gpt-5-nano']));

    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(false);
  });

  it('fetches the list once and reuses it', async () => {
    fetchMock.mockResolvedValue(modelsResponse(['gpt-5-nano']));

    await isOpenAiModelServed('gpt-5-nano');
    await isOpenAiModelServed('gpt-5-nano');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The lookup is not stored by the framework: a stored copy would keep
    // answering with an unusable body past the short failure window.
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty('next');
  });

  it('keeps the route when the list cannot be read', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }));

    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(true);
  });

  it('distinguishes unknown support during an outage and backoff while keeping Responses eligible', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(lookupOpenAiModelSupport('gpt-5.6-luna-pro')).resolves.toBeNull();
    await expect(lookupOpenAiModelSupport('gpt-5-nano')).resolves.toBeNull();
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no data field', { object: 'list' }],
    ['an empty list', { object: 'list', data: [] }],
    ['entries without ids', { object: 'list', data: [{ object: 'model' }, {}] }],
  ])('treats a 200 with %s as a failed lookup', async (_label, payload) => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );

    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(true);
    // The unusable answer is remembered for the short failure window, not cached
    // as an empty catalog for the hour a real list is reused for.
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('re-asks after the failure window instead of hiding the route for an hour', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ object: 'list' }), { status: 200 }))
      .mockResolvedValueOnce(modelsResponse(['gpt-5.6-luna']));

    await isOpenAiModelServed('gpt-5.6-luna');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 30_000);
    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    // The recovered list is authoritative again and rejects the unserved slug.
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves the ids it could read from a partially malformed list', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.6-luna' }, { id: 7 }] }), {
        status: 200,
      })
    );

    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(false);
  });

  it('remembers a failed lookup instead of retrying it per request', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }));

    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);
    await expect(isOpenAiModelServed('gpt-5.6-luna')).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries the lookup after the failure window passes', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }));

    await isOpenAiModelServed('gpt-5.6-luna');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_000_000 + 30_000);
    await isOpenAiModelServed('gpt-5.6-luna');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the route without a key, and does not call OpenAI', async () => {
    process.env.OPENAI_CHATGPT_API_KEY = '   ';

    await expect(isOpenAiModelServed('gpt-5.6-luna-pro')).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds only the request path, leaving the batch timeout to fetchMetadata', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    fetchMock.mockResolvedValue(modelsResponse(['gpt-5-nano']));

    await isOpenAiModelServed('gpt-5-nano');

    expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toContain(2_000);
    // The shared descriptor must stay unset: the metadata-cache cron reads it and
    // keeps fetchMetadata's own batch bound.
    expect(openAiServedModelsMetadataSource.timeoutMs).toBeUndefined();
  });
});
