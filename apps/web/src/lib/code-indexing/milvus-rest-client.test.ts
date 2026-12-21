import { afterEach, describe, expect, it } from '@jest/globals';
import { MilvusRestClient } from './milvus-rest-client';

const MARKER = 'synthetic-milvus-provider-detail';
const client = new MilvusRestClient({ address: 'https://milvus.synthetic.invalid' });
const checkCollection = () => client.hasCollection({ collection_name: 'synthetic-collection' });

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Milvus REST errors', () => {
  it('rejects a malformed bearer token without dispatch or credential details', async () => {
    const malformed = new MilvusRestClient({
      address: 'https://milvus.synthetic.invalid',
      token: `prefix\n${MARKER}`,
    });
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(MARKER));

    const failure: unknown = await malformed
      .hasCollection({ collection_name: 'synthetic-collection' })
      .catch((reason: unknown) => reason);
    expect(failure).toEqual(new Error('Milvus API request failed'));
    expect(failure).not.toHaveProperty('cause');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains the HTTP status but does not read the error body or include status text', async () => {
    const response = new Response(MARKER, { status: 503, statusText: MARKER });
    const text = jest.spyOn(response, 'text');
    const json = jest.spyOn(response, 'json');
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);

    await expect(checkCollection()).rejects.toEqual(new Error('Milvus API HTTP error (503)'));
    expect(text).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
  });

  it('replaces an application error message on HTTP success', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ code: 1, message: MARKER }));

    await expect(checkCollection()).rejects.toEqual(new Error('Milvus API rejected the request'));
  });

  it.each([MARKER, JSON.stringify({ code: MARKER }), 'null'])(
    'replaces malformed response details (%s)',
    async body => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));

      await expect(checkCollection()).rejects.toEqual(
        new Error('Milvus API returned an invalid response')
      );
    }
  );

  it.each([
    [new TypeError(MARKER, { cause: new Error(MARKER) }), 'Milvus API request failed'],
    [new DOMException(MARKER, 'AbortError'), 'Milvus API request timed out'],
  ])('replaces transport details (%s)', async (error, message) => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(error);

    const failure: unknown = await checkCollection().catch((reason: unknown) => reason);
    expect(failure).toEqual(new Error(message));
    expect(failure).not.toHaveProperty('cause');
  });

  it('still returns data from a successful response', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ code: 0, data: { has: true } }));

    await expect(checkCollection()).resolves.toEqual({ value: true });
  });
});
