import crypto from 'node:crypto';
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  CATALOG_RESPONSE_CACHE_MAX_ENTRIES,
  CATALOG_RESPONSE_CACHE_TTL_MS,
  catalogJsonResponse,
  catalogRevisionKey,
  invalidateCatalogResponseCache,
  privateBaselineCatalogJsonResponse,
} from './catalog-cache-headers';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test/api/v1/models', { method, headers });
}

describe('catalogJsonResponse', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    invalidateCatalogResponseCache();
  });

  test('omits ETag and skips 304 handling for per-caller responses', async () => {
    const response = catalogJsonResponse(
      request({ 'If-None-Match': '*' }),
      { data: [] },
      { cacheScope: 'perCaller' }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('ETag')).toBeNull();
    await expect(response.json()).resolves.toEqual({ data: [] });
  });

  test('hashes shared responses, measures UTF-8 bytes, and drops Content-Type on 304', async () => {
    const body = { text: 'café' };
    const payload = JSON.stringify(body);
    const initial = catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    const etag = initial.headers.get('ETag');

    expect(initial.headers.get('Content-Length')).toBe(String(Buffer.byteLength(payload)));
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const notModified = catalogJsonResponse(request({ 'If-None-Match': etag ?? '' }), body, {
      cacheScope: 'shared',
    });

    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('ETag')).toBe(etag);
    expect(notModified.headers.get('Content-Length')).toBe(String(Buffer.byteLength(payload)));
    expect(notModified.headers.get('Content-Type')).toBeNull();
  });

  test('reuses serialized payload and ETag across shared GET, HEAD, and 304 requests', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const hashSpy = jest.spyOn(crypto, 'createHash');
    const body = { data: [{ id: 'model-1' }] };

    const get = catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    const etag = get.headers.get('ETag') ?? '';
    const head = catalogJsonResponse(request(undefined, 'HEAD'), body, { cacheScope: 'shared' });
    const notModified = catalogJsonResponse(request({ 'If-None-Match': `W/${etag}` }), body, {
      cacheScope: 'shared',
    });

    expect(get.status).toBe(200);
    expect(head.status).toBe(200);
    expect(head.headers.get('ETag')).toBe(etag);
    expect(head.headers.get('Content-Type')).toBe('application/json');
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('ETag')).toBe(etag);
    expect(notModified.headers.get('Content-Type')).toBeNull();
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  test('does not read or write the shared serialized cache for per-caller responses', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const hashSpy = jest.spyOn(crypto, 'createHash');

    const shared = catalogJsonResponse(
      request(),
      { data: ['shared'] },
      { cacheScope: 'shared', revisionKey: 'revision-1' }
    );
    const perCaller = catalogJsonResponse(
      request(),
      { data: ['personal-1'] },
      { cacheScope: 'perCaller', revisionKey: 'revision-1' }
    );
    const perCallerAgain = catalogJsonResponse(
      request(),
      { data: ['personal-2'] },
      { cacheScope: 'perCaller', revisionKey: 'revision-1' }
    );

    expect(shared.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    expect(perCaller.headers.get('ETag')).toBeNull();
    await expect(perCaller.json()).resolves.toEqual({ data: ['personal-1'] });
    await expect(perCallerAgain.json()).resolves.toEqual({ data: ['personal-2'] });
    expect(stringifySpy).toHaveBeenCalledTimes(3);
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  test('namespaces cached revisions by scope, country, and route', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const sharedBody = { data: ['shared'] };
    const usBody = { data: ['us'] };
    const cuBody = { data: ['cu'] };
    const otherRouteBody = { data: ['other'] };

    const shared = catalogJsonResponse(request(), sharedBody, {
      cacheScope: 'shared',
      revisionKey: 'revision-1',
    });
    const us = catalogJsonResponse(request({ 'x-vercel-ip-country': 'us' }), usBody, {
      cacheScope: 'sharedByCountry',
      revisionKey: 'revision-1',
    });
    const cu = catalogJsonResponse(request({ 'x-vercel-ip-country': 'cu' }), cuBody, {
      cacheScope: 'sharedByCountry',
      revisionKey: 'revision-1',
    });
    const otherRoute = catalogJsonResponse(
      new Request('https://example.test/api/v1/other'),
      otherRouteBody,
      { cacheScope: 'shared', revisionKey: 'revision-1' }
    );

    expect(stringifySpy).toHaveBeenCalledTimes(4);
    await expect(shared.json()).resolves.toEqual(sharedBody);
    await expect(us.json()).resolves.toEqual(usBody);
    await expect(cu.json()).resolves.toEqual(cuBody);
    await expect(otherRoute.json()).resolves.toEqual(otherRouteBody);

    catalogJsonResponse(request({ 'x-vercel-ip-country': 'US' }), usBody, {
      cacheScope: 'sharedByCountry',
      revisionKey: 'revision-1',
    });
    catalogJsonResponse(request(), sharedBody, {
      cacheScope: 'shared',
      cacheRoute: 'route-a',
      revisionKey: 'revision-1',
    });
    catalogJsonResponse(request(), sharedBody, {
      cacheScope: 'shared',
      cacheRoute: 'route-b',
      revisionKey: 'revision-1',
    });
    expect(stringifySpy).toHaveBeenCalledTimes(6);
  });

  test('namespaces body-identity entries by scope and country', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const body = { data: ['same'] };

    catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    catalogJsonResponse(request(), body, { cacheScope: 'sharedByCountry' });
    catalogJsonResponse(request({ 'x-vercel-ip-country': 'US' }), body, {
      cacheScope: 'sharedByCountry',
    });

    expect(stringifySpy).toHaveBeenCalledTimes(3);
  });

  test('prunes expired entries during writes so they do not hold protected capacity', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const bodies = Array.from({ length: CATALOG_RESPONSE_CACHE_MAX_ENTRIES }, (_, index) => ({
      index,
    }));
    for (const body of bodies) {
      catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    }
    // Promote entries into the protected segment before the TTL passes.
    for (const body of bodies) {
      catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    }
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES);

    now += CATALOG_RESPONSE_CACHE_TTL_MS;
    const fresh = Array.from({ length: CATALOG_RESPONSE_CACHE_MAX_ENTRIES }, (_, index) => ({
      fresh: index,
    }));
    for (const body of fresh) {
      catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    }
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES * 2);

    for (const body of fresh) {
      catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    }
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES * 2);
  });

  test('serializes fresh payloads for new object references and revision keys', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const hashSpy = jest.spyOn(crypto, 'createHash');

    const first = catalogJsonResponse(request(), { data: [1] }, { cacheScope: 'shared' });
    const second = catalogJsonResponse(request(), { data: [2] }, { cacheScope: 'shared' });
    expect(second.headers.get('ETag')).not.toBe(first.headers.get('ETag'));
    expect(stringifySpy).toHaveBeenCalledTimes(2);

    const stableBodyA = { data: [3] };
    const stableBodyB = { data: [4] };
    const revisionA = catalogJsonResponse(request(), stableBodyA, {
      cacheScope: 'shared',
      revisionKey: 'revision-a',
    });
    const revisionB = catalogJsonResponse(request(), stableBodyB, {
      cacheScope: 'shared',
      revisionKey: 'revision-b',
    });
    const revisionAAgain = catalogJsonResponse(request(), stableBodyA, {
      cacheScope: 'shared',
      revisionKey: 'revision-a',
    });

    expect(revisionA.headers.get('ETag')).toBe(revisionAAgain.headers.get('ETag'));
    expect(revisionB.headers.get('ETag')).not.toBe(revisionA.headers.get('ETag'));
    expect(stringifySpy).toHaveBeenCalledTimes(4);
    expect(hashSpy).toHaveBeenCalledTimes(4);
  });

  test('bypasses the shared cache for non-200 responses', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const body = { error: 'Service Unavailable' };

    catalogJsonResponse(request(), body, { cacheScope: 'shared', status: 503 });
    catalogJsonResponse(request(), body, { cacheScope: 'shared', status: 503 });

    expect(stringifySpy).toHaveBeenCalledTimes(2);
  });

  test('expires cached shared serializations after the TTL', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const body = { data: [1] };

    catalogJsonResponse(request(), body, { cacheScope: 'sharedByCountry' });
    now += CATALOG_RESPONSE_CACHE_TTL_MS - 1;
    catalogJsonResponse(request(), body, { cacheScope: 'sharedByCountry' });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    now += 1;
    catalogJsonResponse(request(), body, { cacheScope: 'sharedByCountry' });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
  });

  test('bounds the cache and protects reused entries from one-shot eviction', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const bodies = Array.from({ length: CATALOG_RESPONSE_CACHE_MAX_ENTRIES }, (_, index) => ({
      index,
    }));

    for (const body of bodies) {
      catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    }
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES);

    // Promote the first entry into the protected segment.
    catalogJsonResponse(request(), bodies[0], { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES);

    // Inserting past the bound evicts the oldest probation entry, not the protected one.
    catalogJsonResponse(request(), { index: -1 }, { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES + 1);

    catalogJsonResponse(request(), bodies[0], { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES + 1);

    catalogJsonResponse(request(), bodies[1], { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(CATALOG_RESPONSE_CACHE_MAX_ENTRIES + 2);
  });

  test('invalidates entries by object, revision key, and full clear', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const body = { data: [1] };

    catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    invalidateCatalogResponseCache(body);
    catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(2);

    invalidateCatalogResponseCache();
    catalogJsonResponse(request(), body, { cacheScope: 'shared' });
    expect(stringifySpy).toHaveBeenCalledTimes(3);

    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey: 'revision-a' });
    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey: 'revision-a' });
    expect(stringifySpy).toHaveBeenCalledTimes(4);

    invalidateCatalogResponseCache('revision-a');
    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey: 'revision-a' });
    expect(stringifySpy).toHaveBeenCalledTimes(5);
  });

  test('invalidates revision-keyed entries by any revision component object', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const snapshot = { data: [1] };
    const body = { data: [2] };
    const revisionKey = catalogRevisionKey('openrouter/models', snapshot);

    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey });
    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    invalidateCatalogResponseCache(snapshot);
    catalogJsonResponse(request(), body, { cacheScope: 'shared', revisionKey });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
  });
});

describe('privateBaselineCatalogJsonResponse', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    invalidateCatalogResponseCache();
  });

  test('caches only the serialized payload and length, without an ETag or shared headers', async () => {
    const expectedLength = String(
      Buffer.byteLength(JSON.stringify({ data: [{ id: 'personal-base' }] }))
    );
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const hashSpy = jest.spyOn(crypto, 'createHash');
    const buildBody = jest.fn(() => ({ data: [{ id: 'personal-base' }] }));

    const first = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-revision',
      buildBody,
    });
    const length = first.headers.get('Content-Length');

    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-store');
    expect(first.headers.get('Vary')).toBeNull();
    expect(first.headers.get('ETag')).toBeNull();
    expect(length).toBe(expectedLength);
    await expect(first.json()).resolves.toEqual({ data: [{ id: 'personal-base' }] });
    expect(buildBody).toHaveBeenCalledTimes(1);

    const second = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-revision',
      buildBody,
    });
    expect(second.status).toBe(200);
    expect(second.headers.get('Cache-Control')).toBe('private, no-store');
    expect(second.headers.get('Vary')).toBeNull();
    expect(second.headers.get('ETag')).toBeNull();
    expect(second.headers.get('Content-Length')).toBe(length);
    await expect(second.json()).resolves.toEqual({ data: [{ id: 'personal-base' }] });
    expect(buildBody).toHaveBeenCalledTimes(1);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    expect(hashSpy).not.toHaveBeenCalled();

    const conditional = privateBaselineCatalogJsonResponse(request({ 'If-None-Match': '*' }), {
      revisionKey: 'private-revision',
      buildBody,
    });
    expect(conditional.status).toBe(200);
    expect(conditional.headers.get('ETag')).toBeNull();
    await expect(conditional.json()).resolves.toEqual({ data: [{ id: 'personal-base' }] });
    expect(buildBody).toHaveBeenCalledTimes(1);
  });

  test('returns HEAD headers and Content-Length with an empty body', async () => {
    const buildBody = jest.fn(() => ({ data: ['head'] }));
    const get = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-head',
      buildBody,
    });
    const head = privateBaselineCatalogJsonResponse(request(undefined, 'HEAD'), {
      revisionKey: 'private-head',
      buildBody,
    });

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Content-Type')).toBe('application/json');
    expect(head.headers.get('Cache-Control')).toBe('private, no-store');
    expect(head.headers.get('Vary')).toBeNull();
    expect(head.headers.get('ETag')).toBeNull();
    expect(buildBody).toHaveBeenCalledTimes(1);
  });

  test('isolates private entries from shared entries and namespaces them by country and revision', async () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    const shared = catalogJsonResponse(
      request(),
      { data: ['shared'] },
      {
        cacheScope: 'shared',
        revisionKey: 'same-revision',
      }
    );
    const privateUs = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'same-revision',
      buildBody: () => ({ data: ['private-us'] }),
    });
    const privateUsAgain = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'same-revision',
      buildBody: () => ({ data: ['private-us-other'] }),
    });
    const privateCu = privateBaselineCatalogJsonResponse(request({ 'x-vercel-ip-country': 'cu' }), {
      revisionKey: 'same-revision',
      buildBody: () => ({ data: ['private-cu'] }),
    });
    const privateCuUpper = privateBaselineCatalogJsonResponse(
      request({ 'x-vercel-ip-country': 'CU' }),
      { revisionKey: 'same-revision', buildBody: () => ({ data: ['private-cu-other'] }) }
    );
    const privateOtherRevision = privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'other-revision',
      buildBody: () => ({ data: ['private-other'] }),
    });

    expect(shared.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    expect(privateUs.headers.get('ETag')).toBeNull();
    expect(stringifySpy).toHaveBeenCalledTimes(4);
    await expect(shared.json()).resolves.toEqual({ data: ['shared'] });
    await expect(privateUs.json()).resolves.toEqual({ data: ['private-us'] });
    await expect(privateUsAgain.json()).resolves.toEqual({ data: ['private-us'] });
    await expect(privateCu.json()).resolves.toEqual({ data: ['private-cu'] });
    await expect(privateCuUpper.json()).resolves.toEqual({ data: ['private-cu'] });
    await expect(privateOtherRevision.json()).resolves.toEqual({ data: ['private-other'] });

    const sharedAgain = catalogJsonResponse(
      request(),
      { data: ['shared-other'] },
      {
        cacheScope: 'shared',
        revisionKey: 'same-revision',
      }
    );
    await expect(sharedAgain.json()).resolves.toEqual({ data: ['shared'] });
    expect(stringifySpy).toHaveBeenCalledTimes(4);
  });

  test('invalidates private entries by revision key', () => {
    const stringifySpy = jest.spyOn(JSON, 'stringify');
    privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-revision',
      buildBody: () => ({ data: ['first'] }),
    });
    privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-revision',
      buildBody: () => ({ data: ['second'] }),
    });
    expect(stringifySpy).toHaveBeenCalledTimes(1);

    invalidateCatalogResponseCache('private-revision');
    privateBaselineCatalogJsonResponse(request(), {
      revisionKey: 'private-revision',
      buildBody: () => ({ data: ['third'] }),
    });
    expect(stringifySpy).toHaveBeenCalledTimes(2);
  });
});
