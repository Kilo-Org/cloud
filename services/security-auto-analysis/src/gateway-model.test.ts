import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  CATALOG_CACHE_MAX_ENTRIES,
  CATALOG_CACHE_TTL_MS,
  CATALOG_FAILURE_CACHE_TTL_MS,
  CATALOG_IN_FLIGHT_MAX_ENTRIES,
  DEFAULT_SECURITY_MODEL,
  createGatewayModel,
  invalidateGatewayCatalogCache,
  resolveGatewayModelSlug,
  resolveGatewayModelWithCatalog,
} from './gateway-model.js';

const connection = {
  backendBaseUrl: 'https://gateway.test',
  authToken: 'test-token',
  headers: {},
};

function stubCatalog(catalog: unknown) {
  const fetchMock = vi.fn(async () => Response.json({ data: catalog }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  invalidateGatewayCatalogCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('gateway model catalog resolution', () => {
  it('uses the configured slug when the live catalog lists it', async () => {
    stubCatalog([{ id: 'vendor/current', opencode: { ai_sdk_provider: 'openai' } }]);

    await expect(resolveGatewayModelSlug('vendor/current', connection)).resolves.toBe(
      'vendor/current'
    );
  });

  it('falls back to the default model and warns when the configured slug is retired', async () => {
    const warn = vi.spyOn(logger, 'warn');
    stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
      { id: 'vendor/current' },
    ]);

    await expect(resolveGatewayModelSlug('opencode-go/retired-model', connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(warn).toHaveBeenCalledWith(
      'Configured model is not in the catalog, using the default model',
      {
        configured_model: 'opencode-go/retired-model',
        fallback_model: DEFAULT_SECURITY_MODEL,
        fallback_listed: true,
      }
    );
  });

  it('builds the fallback model with the default catalog entry provider', async () => {
    stubCatalog([{ id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } }]);

    const model = await createGatewayModel('opencode-go/retired-model', connection);

    expect(model.model).toBe(DEFAULT_SECURITY_MODEL);
    expect(model.api).toBe('messages');
  });

  it('keeps the configured slug when the catalog is unavailable', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 503 }))
    );

    await expect(resolveGatewayModelSlug('vendor/current', connection)).resolves.toBe(
      'vendor/current'
    );
    expect(warn).toHaveBeenCalledWith(
      'Model catalog unavailable, using Chat Completions',
      expect.objectContaining({ model: 'vendor/current', attempts: 2 })
    );
  });

  it('does not fall back from the default model itself', async () => {
    const warn = vi.spyOn(logger, 'warn');
    stubCatalog([]);

    await expect(resolveGatewayModelSlug(DEFAULT_SECURITY_MODEL, connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(warn).toHaveBeenCalledWith('Model is not in the catalog, using Chat Completions', {
      model: DEFAULT_SECURITY_MODEL,
    });
  });

  it('reuses a prefetched catalog without making a second catalog request', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
      { id: 'vendor/current' },
    ]);

    const triageModel = await createGatewayModel('vendor/current', connection);
    const analysisModel = await resolveGatewayModelSlug(
      'opencode-go/retired-model',
      connection,
      triageModel.catalog
    );

    expect(triageModel.model).toBe('vendor/current');
    expect(analysisModel).toBe(DEFAULT_SECURITY_MODEL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('suppresses catalog fetches when the prefetched catalog is explicitly null', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
    ]);

    await expect(resolveGatewayModelSlug('vendor/current', connection, null)).resolves.toBe(
      'vendor/current'
    );
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', connection, null)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });

    const model = await createGatewayModel('vendor/current', connection, null);

    expect(model.model).toBe('vendor/current');
    expect(model.catalog).toBeNull();
    expect(model.api).toBe('chat_completions');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses a null catalog from a failed probe without retrying the catalog request', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const first = await resolveGatewayModelWithCatalog('vendor/current', connection);
    expect(first).toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(
      resolveGatewayModelWithCatalog('opencode-go/retired-model', connection, first.catalog)
    ).resolves.toEqual({ model: 'opencode-go/retired-model', catalog: null });
    const model = await createGatewayModel('vendor/current', connection, first.catalog);

    expect(model.model).toBe('vendor/current');
    expect(model.catalog).toBeNull();
    expect(model.api).toBe('chat_completions');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches the catalog when no prefetched catalog is provided', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
    ]);

    await expect(resolveGatewayModelSlug('opencode-go/retired-model', connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('gateway model catalog cache', () => {
  const payerConnection = {
    ...connection,
    payerUserId: 'user-1',
  };

  it('normalizes the organization id when keying cached catalogs', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      headers: { 'x-kilocode-organizationid': 'ORG-1' },
    });
    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      headers: { 'x-kilocode-organizationid': 'org-1' },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reuses a cached catalog across launches despite rotated auth and trace headers', async () => {
    const fetchMock = stubCatalog([
      { id: 'vendor/current', opencode: { ai_sdk_provider: 'openai' } },
    ]);

    const first = await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      authToken: 'token-1',
      headers: {
        'X-KiloCode-OrganizationId': 'org-1',
        traceparent: 'trace-1',
        tracestate: 'state-1',
        'User-Agent': 'client-1',
        'X-KiloCode-Version': '1.0.0',
      },
    });
    const second = await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      authToken: 'token-2',
      headers: {
        'x-kilocode-organizationid': 'org-1',
        traceparent: 'trace-2',
        tracestate: 'state-2',
        'User-Agent': 'client-2',
        'X-KiloCode-Version': '2.0.0',
      },
    });

    expect(first.model).toBe('vendor/current');
    expect(second.model).toBe('vendor/current');
    expect(second.catalog).toEqual(first.catalog);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isolates cached catalogs by payer, organization, and backend origin', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    const call = (overrides: Partial<typeof payerConnection> = {}) =>
      resolveGatewayModelWithCatalog('vendor/current', {
        ...payerConnection,
        ...overrides,
      });

    await call();
    await call({ payerUserId: 'user-2' });
    await call({ headers: { 'X-KiloCode-OrganizationId': 'org-1' } });
    await call({ headers: { 'x-kilocode-organizationid': 'org-2' } });
    await call({ backendBaseUrl: 'https://other-gateway.test' });
    await call();
    await call({ headers: { 'X-KILOCODE-ORGANIZATIONID': 'org-1' } });

    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('skips caching when payerUserId is missing or empty', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    await resolveGatewayModelWithCatalog('vendor/current', connection);
    await resolveGatewayModelWithCatalog('vendor/current', connection);
    await resolveGatewayModelWithCatalog('vendor/current', { ...connection, payerUserId: '' });
    await resolveGatewayModelWithCatalog('vendor/current', { ...connection, payerUserId: '' });

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('expires cached catalogs after the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    vi.setSystemTime(Date.now() + CATALOG_CACHE_TTL_MS - 1);
    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 1);
    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used catalog at max capacity', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);
    for (let index = 0; index < CATALOG_CACHE_MAX_ENTRIES; index++) {
      await resolveGatewayModelWithCatalog('vendor/current', {
        ...payerConnection,
        payerUserId: `user-${index}`,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES);

    // Refresh user-0 so user-1 becomes the least recently used entry.
    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      payerUserId: 'user-0',
    });
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES);

    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      payerUserId: 'user-overflow',
    });
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES + 1);

    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      payerUserId: 'user-0',
    });
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES + 1);

    await resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      payerUserId: 'user-1',
    });
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES + 2);
  });

  it('purges expired entries before evicting fresh ones', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2027-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);
    const callUser = (payerUserId: string) =>
      resolveGatewayModelWithCatalog('vendor/current', { ...payerConnection, payerUserId });

    await callUser('user-0');
    vi.setSystemTime(start + CATALOG_CACHE_TTL_MS / 2);
    for (let index = 1; index < CATALOG_CACHE_MAX_ENTRIES; index++) {
      await callUser(`user-${index}`);
    }
    // Refresh user-0 near expiry so it sits at the MRU end when it expires.
    vi.setSystemTime(start + CATALOG_CACHE_TTL_MS - 1);
    await callUser('user-0');
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES);

    vi.setSystemTime(start + CATALOG_CACHE_TTL_MS);
    await callUser('user-overflow');
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES + 1);

    await callUser('user-1');
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES + 1);
  });

  it('keeps fresh catalogs when transient failures fill the failure cache', async () => {
    let unavailable = false;
    const fetchMock = vi.fn(async () =>
      unavailable
        ? new Response('unavailable', { status: 503 })
        : Response.json({ data: [{ id: 'vendor/current' }] })
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const callUser = (payerUserId: string) =>
      resolveGatewayModelWithCatalog('vendor/current', { ...payerConnection, payerUserId });

    for (let index = 0; index < CATALOG_CACHE_MAX_ENTRIES; index++) {
      await callUser(`user-${index}`);
    }
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_CACHE_MAX_ENTRIES);

    unavailable = true;
    for (let index = 0; index < CATALOG_CACHE_MAX_ENTRIES + 1; index++) {
      await expect(callUser(`outage-${index}`)).resolves.toEqual({
        model: 'vendor/current',
        catalog: null,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(
      CATALOG_CACHE_MAX_ENTRIES + (CATALOG_CACHE_MAX_ENTRIES + 1) * 2
    );

    unavailable = false;
    await expect(callUser('user-0')).resolves.toMatchObject({
      model: 'vendor/current',
      catalog: [{ id: 'vendor/current' }],
    });
    await expect(callUser('outage-64')).resolves.toEqual({
      model: 'vendor/current',
      catalog: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(
      CATALOG_CACHE_MAX_ENTRIES + (CATALOG_CACHE_MAX_ENTRIES + 1) * 2
    );
  });

  it('clears cached entries on invalidation', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    invalidateGatewayCatalogCache();
    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not cache an in-flight fetch that started before invalidation', async () => {
    let resolveFirst!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementation(async () => Response.json({ data: [{ id: 'vendor/current' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const inFlight = resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    invalidateGatewayCatalogCache();
    resolveFirst(Response.json({ data: [{ id: 'vendor/current' }] }));

    await expect(inFlight).resolves.toMatchObject({ model: 'vendor/current' });
    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches transient failures for the negative TTL and recovers afterwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2027-01-01T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(start + CATALOG_FAILURE_CACHE_TTL_MS - 1);
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockImplementation(async () => Response.json({ data: [{ id: 'vendor/current' }] }));
    vi.setSystemTime(start + CATALOG_FAILURE_CACHE_TTL_MS);
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toMatchObject({ model: 'vendor/current' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent cold catalog fetches for the same cache key', async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    const second = resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    resolveFetch(Response.json({ data: [{ id: 'vendor/current' }] }));
    await expect(Promise.all([first, second])).resolves.toEqual([
      { model: 'vendor/current', catalog: [{ id: 'vendor/current' }] },
      { model: 'vendor/current', catalog: [{ id: 'vendor/current' }] },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not coalesce concurrent fetches for callers without a payer', async () => {
    const resolvers: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>(resolve => {
          resolvers.push(resolve);
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    const first = resolveGatewayModelWithCatalog('vendor/current', connection);
    const second = resolveGatewayModelWithCatalog('vendor/current', connection);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    for (const resolve of resolvers) {
      resolve(Response.json({ data: [{ id: 'vendor/current' }] }));
    }

    await expect(Promise.all([first, second])).resolves.toEqual([
      { model: 'vendor/current', catalog: [{ id: 'vendor/current' }] },
      { model: 'vendor/current', catalog: [{ id: 'vendor/current' }] },
    ]);
  });

  it('does not negatively cache non-429 4xx refusals', async () => {
    const fetchMock = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('negatively caches 429 responses', async () => {
    const fetchMock = vi.fn(async () => new Response('rate limited', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('clears a cached failure on invalidation', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    invalidateGatewayCatalogCache();
    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not cache failures from a fetch that started before invalidation', async () => {
    let resolveFirst!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementation(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const inFlight = resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    invalidateGatewayCatalogCache();
    resolveFirst(new Response('unavailable', { status: 503 }));

    await expect(inFlight).resolves.toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('bounds concurrent in-flight fetches without evicting active entries', async () => {
    const resolvers = new Map<string, (response: Response) => void>();
    let currentToken = '';
    const fetchMock = vi.fn(() => {
      const token = currentToken;
      return new Promise<Response>(resolve => {
        resolvers.set(token, resolve);
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const inFlight: Promise<unknown>[] = [];
    for (let index = 0; index < CATALOG_IN_FLIGHT_MAX_ENTRIES; index++) {
      currentToken = `user-${index}`;
      inFlight.push(
        resolveGatewayModelWithCatalog('vendor/current', {
          ...payerConnection,
          payerUserId: `user-${index}`,
        })
      );
    }
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(CATALOG_IN_FLIGHT_MAX_ENTRIES));

    // At capacity, overflow requests run directly without evicting live coalesced entries.
    currentToken = 'user-overflow';
    inFlight.push(
      resolveGatewayModelWithCatalog('vendor/current', {
        ...payerConnection,
        payerUserId: 'user-overflow',
      })
    );
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledTimes(CATALOG_IN_FLIGHT_MAX_ENTRIES + 1)
    );

    // user-0 is still in the in-flight map, so a repeat call coalesces rather than refetching.
    const repeatUser0 = resolveGatewayModelWithCatalog('vendor/current', {
      ...payerConnection,
      payerUserId: 'user-0',
    });
    expect(fetchMock).toHaveBeenCalledTimes(CATALOG_IN_FLIGHT_MAX_ENTRIES + 1);

    for (const [key, resolve] of resolvers) {
      resolve(Response.json({ data: [{ id: 'vendor/current' }, { id: key }] }));
    }
    await expect(repeatUser0).resolves.toEqual({
      model: 'vendor/current',
      catalog: [{ id: 'vendor/current' }, { id: 'user-0' }],
    });
    await expect(Promise.all(inFlight)).resolves.toHaveLength(CATALOG_IN_FLIGHT_MAX_ENTRIES + 1);
  });

  it('keeps the catalog when an entry has a string id and malformed optional metadata', async () => {
    const fetchMock = stubCatalog([
      { id: 'vendor/current', opencode: 'malformed' },
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 42 } },
    ]);

    const result = await resolveGatewayModelWithCatalog('vendor/current', payerConnection);

    expect(result.model).toBe('vendor/current');
    expect(result.catalog).not.toBeNull();
    expect(result.catalog?.map(entry => entry.id)).toEqual([
      'vendor/current',
      DEFAULT_SECURITY_MODEL,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects the whole catalog when an entry lacks a string id and retries', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        data: [{ id: 'vendor/current' }, { opencode: { ai_sdk_provider: 'openai' } }],
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      'Model catalog unavailable, using Chat Completions',
      expect.objectContaining({ attempts: 2 })
    );
  });

  it('skips cache lookups when a prefetched catalog is explicitly null', async () => {
    const fetchMock = stubCatalog([{ id: 'vendor/current' }]);

    await resolveGatewayModelWithCatalog('vendor/current', payerConnection);
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', payerConnection, null)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
