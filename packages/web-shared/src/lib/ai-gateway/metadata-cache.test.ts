import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as z from 'zod';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import {
  createCachedMetadataReader,
  fetchMetadata,
  getMetadata,
  readStoredMetadata,
  type MetadataFetchOptions,
  type MetadataSource,
} from './metadata-cache';

const ModelsSchema = z.object({ models: z.array(z.string()) });

const source: MetadataSource<z.infer<typeof ModelsSchema>> = {
  url: 'https://metadata.test/v1/models',
  headers: () => ({ authorization: 'Bearer test-key' }),
  parse: raw => ModelsSchema.parse(raw),
};

const NOT_FOUND_MARKER = { status: 404 };

const sourceWithNotFoundMarker: MetadataSource<z.infer<typeof ModelsSchema>> = {
  ...source,
  rawWhenNotFound: NOT_FOUND_MARKER,
  parse: raw =>
    z.strictObject({ status: z.literal(404) }).safeParse(raw).success
      ? { models: [] }
      : ModelsSchema.parse(raw),
};

let fetchSpy: jest.SpiedFunction<typeof fetch>;

function storeRow(data: unknown) {
  return db.insert(ai_gateway_metadata_cache).values({ url: source.url, data });
}

beforeEach(async () => {
  await db.delete(ai_gateway_metadata_cache).where(sql`true`);
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json({ models: ['live'] }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('readStoredMetadata', () => {
  it('returns the parsed stored row', async () => {
    await storeRow({ models: ['stored'] });

    await expect(readStoredMetadata(source, db)).resolves.toEqual({ models: ['stored'] });
  });

  it('returns null when no row is stored', async () => {
    await expect(readStoredMetadata(source, db)).resolves.toBeNull();
  });

  it('returns null when the stored row no longer parses', async () => {
    await storeRow({ models: 'not-a-list' });

    await expect(readStoredMetadata(source, db)).resolves.toBeNull();
  });
});

describe('getMetadata', () => {
  it('uses the stored row without fetching', async () => {
    await storeRow({ models: ['stored'] });

    await expect(getMetadata(source, db)).resolves.toEqual({ models: ['stored'] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses a stored not-found marker without fetching', async () => {
    await storeRow(NOT_FOUND_MARKER);

    await expect(getMetadata(sourceWithNotFoundMarker, db)).resolves.toEqual({ models: [] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches when no row is stored', async () => {
    await expect(getMetadata(source, db)).resolves.toEqual({ models: ['live'] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('uses the given fallback when no row is stored', async () => {
    await expect(getMetadata(source, db, async () => ({ models: ['fallback'] }))).resolves.toEqual({
      models: ['fallback'],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('fetchMetadata', () => {
  it('returns the raw body and its parsed form, bypassing the framework data cache', async () => {
    await expect(fetchMetadata(source)).resolves.toEqual({
      raw: { models: ['live'] },
      data: { models: ['live'] },
    });
    expect(fetchSpy).toHaveBeenCalledWith(source.url, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: 'Bearer test-key' },
      cache: 'no-store',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
  });

  it('rejects a non-ok response', async () => {
    fetchSpy.mockResolvedValue(
      new Response(null, { status: 503, statusText: 'Service Unavailable' })
    );

    await expect(fetchMetadata(source)).rejects.toThrow(
      `Fetching ${source.url} failed: 503 Service Unavailable`
    );
  });

  it('stops reading a response that never ends', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let cancelled = false;
    fetchSpy.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull: controller => controller.enqueue(chunk),
          cancel() {
            cancelled = true;
          },
        })
      )
    );

    await expect(fetchMetadata(source)).rejects.toThrow('response exceeds');
    expect(cancelled).toBe(true);
  });

  it('rejects a body that does not parse', async () => {
    fetchSpy.mockResolvedValue(Response.json({ models: 'not-a-list' }));

    await expect(fetchMetadata(source)).rejects.toThrow();
  });

  it('rejects a 404 when the source has no stand-in body', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 404, statusText: 'Not Found' }));

    await expect(fetchMetadata(source)).rejects.toThrow(
      `Fetching ${source.url} failed: 404 Not Found`
    );
  });

  it('returns the stand-in body and its parsed form for a 404', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 404, statusText: 'Not Found' }));

    await expect(fetchMetadata(sourceWithNotFoundMarker)).resolves.toEqual({
      raw: NOT_FOUND_MARKER,
      data: { models: [] },
    });
  });

  it('still rejects other error statuses when the source has a stand-in body', async () => {
    fetchSpy.mockResolvedValue(
      new Response(null, { status: 500, statusText: 'Internal Server Error' })
    );

    await expect(fetchMetadata(sourceWithNotFoundMarker)).rejects.toThrow(
      `Fetching ${source.url} failed: 500 Internal Server Error`
    );
  });

  it('sends nothing when the caller aborts while the headers are pending', async () => {
    const headers = Promise.withResolvers<Record<string, string>>();
    const caller = new AbortController();
    const reason = new Error('run budget spent');

    const pending = fetchMetadata(
      { ...source, headers: () => headers.promise },
      {
        signal: caller.signal,
      }
    );
    caller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    headers.resolve({ authorization: 'Bearer test-key' });
    await new Promise(resolve => setImmediate(resolve));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('spends the source timeout on pending headers and sends nothing after it', async () => {
    const timer = new AbortController();
    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal);
    const headers = Promise.withResolvers<Record<string, string>>();

    const pending = fetchMetadata({ ...source, headers: () => headers.promise });
    const timedOut = new DOMException('timed out', 'TimeoutError');
    timer.abort(timedOut);

    await expect(pending).rejects.toBe(timedOut);
    headers.resolve({ authorization: 'Bearer test-key' });
    await new Promise(resolve => setImmediate(resolve));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns response validators without changing the raw and parsed body', async () => {
    fetchSpy.mockResolvedValue(
      Response.json(
        { models: ['live'] },
        {
          headers: {
            etag: '"v1"',
            'last-modified': 'Wed, 01 Jan 2026 00:00:00 GMT',
          },
        }
      )
    );

    await expect(fetchMetadata(source)).resolves.toEqual({
      raw: { models: ['live'] },
      data: { models: ['live'] },
      validators: { etag: '"v1"', lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' },
    });
  });

  it('sends matching validators and returns notModified for a 304 response', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 304, headers: { etag: '"v1"' } }));

    await expect(
      fetchMetadata(source, {
        validators: { etag: '"v1"', lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' },
      })
    ).resolves.toEqual({
      notModified: true,
      validators: { etag: '"v1"', lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' },
    });

    const init = fetchSpy.mock.calls[0][1];
    expect(new Headers(init?.headers).get('if-none-match')).toBe('"v1"');
    expect(new Headers(init?.headers).get('if-modified-since')).toBe(
      'Wed, 01 Jan 2026 00:00:00 GMT'
    );
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key');
  });

  it('preserves sent validators when a 304 response omits them', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 304 }));
    const options: MetadataFetchOptions = {
      validators: { etag: '"v1"', lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT' },
    };

    const result = await fetchMetadata(source, options);

    if (!('notModified' in result)) throw new Error('expected a notModified result');
    const notModified: true = result.notModified;
    expect(notModified).toBe(true);
    expect(result.validators).toEqual({
      etag: '"v1"',
      lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT',
    });
  });

  it('returns the new validators when a conditional request gets a 200 response', async () => {
    fetchSpy.mockResolvedValue(
      Response.json({ models: ['changed'] }, { headers: { etag: '"v2"' } })
    );

    await expect(fetchMetadata(source, { validators: { etag: '"v1"' } })).resolves.toEqual({
      raw: { models: ['changed'] },
      data: { models: ['changed'] },
      validators: { etag: '"v2"' },
    });
    const init = fetchSpy.mock.calls[0][1];
    expect(new Headers(init?.headers).get('if-none-match')).toBe('"v1"');
  });

  it('still rejects a 304 response when no validators were sent', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 304 }));

    await expect(fetchMetadata(source)).rejects.toThrow('304');
  });

  it('sends nothing when the caller has already aborted', async () => {
    const headers = jest.fn(() => ({ authorization: 'Bearer test-key' }));
    const caller = new AbortController();
    caller.abort(new Error('run budget spent'));

    await expect(fetchMetadata({ ...source, headers }, { signal: caller.signal })).rejects.toThrow(
      'run budget spent'
    );
    expect(headers).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('createCachedMetadataReader', () => {
  it('reuses the value within the TTL and reloads after reset', async () => {
    const reader = createCachedMetadataReader(source, { fromDb: db, ttlMs: 60_000 });

    await expect(reader.get()).resolves.toEqual({ models: ['live'] });
    await storeRow({ models: ['stored'] });
    await expect(reader.get()).resolves.toEqual({ models: ['live'] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    reader.reset();

    await expect(reader.get()).resolves.toEqual({ models: ['stored'] });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reloads once the TTL has passed', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const reader = createCachedMetadataReader(source, { fromDb: db, ttlMs: 60_000 });

    await reader.get();
    now.mockReturnValue(1_000_000 + 60_000);
    await reader.get();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('throws the load error when no load has ever succeeded', async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 500 }));
    const reader = createCachedMetadataReader(source, { fromDb: db, ttlMs: 60_000 });

    await expect(reader.get()).rejects.toThrow(`Fetching ${source.url} failed: 500`);
  });
});
