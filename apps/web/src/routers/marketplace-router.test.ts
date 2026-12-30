import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
} from '@kilocode/web-shared/lib/trpc/init';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';
import type * as JsYaml from 'js-yaml';

import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import type { invalidateMarketplaceCatalogCache as InvalidateMarketplaceCatalogCache } from './marketplace-router';
import type { marketplaceRouter as MarketplaceRouter } from './marketplace-router';
import type { createCallerForRouter as CreateCallerForRouter } from './router-test-caller';

let invalidateMarketplaceCatalogCache: typeof InvalidateMarketplaceCatalogCache;
let marketplaceRouter: typeof MarketplaceRouter;
let createCallerForRouter: typeof CreateCallerForRouter;
let testRouter: ReturnType<typeof buildTestRouter>;

function buildTestRouter(router: typeof MarketplaceRouter) {
  return createTRPCRouter({ marketplace: router });
}

let mockYamlParseCount = 0;
const mockGetUserFromAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const fetchMock = jest.fn<typeof fetch>();
const originalFetch = global.fetch;

jest.mock('js-yaml', () => {
  const actual = jest.requireActual<typeof JsYaml>('js-yaml');
  return {
    ...actual,
    load: (...args: Parameters<typeof actual.load>) => {
      mockYamlParseCount += 1;
      return actual.load(...args);
    },
  };
});

jest.mock('next/headers', () => ({
  ...jest.requireActual<Record<string, unknown>>('next/headers'),
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const store = new Map<string, string>();
  const client = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    },
    del: async (key: string) => {
      store.delete(key);
      return 1;
    },
  };
  return { getRedisClient: async () => client };
});

jest.mock('@kilocode/web-shared/lib/cached-fetch', () => ({
  createCachedFetch:
    <T>(fetcher: () => Promise<T>, _ttlMs: number, fallback: T) =>
    async () => {
      try {
        return await fetcher();
      } catch {
        return fallback;
      }
    },
}));

const PROCEDURES = [
  ['listAgents', 'agents'],
  ['listMcps', 'mcps'],
  ['listModes', 'modes'],
  ['listPlugins', 'plugins'],
  ['listSkills', 'skills'],
] as const;

const PROCEDURE_PATHS = PROCEDURES.map(([method]) => `marketplace.${method}`);

let user: User;

beforeAll(async () => {
  ({ invalidateMarketplaceCatalogCache, marketplaceRouter } = await import('./marketplace-router'));
  ({ createCallerForRouter } = await import('./router-test-caller'));
  testRouter = buildTestRouter(marketplaceRouter);
});

beforeEach(async () => {
  mockYamlParseCount = 0;
  invalidateMarketplaceCatalogCache();
  mockGetUserFromAuth.mockReset();
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  await cleanupDbForTest();
  user = await insertTestUser({
    google_user_email: 'marketplace-router@example.com',
    google_user_name: 'Marketplace Router User',
    is_admin: false,
  });
});

afterAll(() => {
  global.fetch = originalFetch;
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitForFetchCount(count: number) {
  for (let attempt = 0; attempt < 10 && fetchMock.mock.calls.length < count; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(fetchMock).toHaveBeenCalledTimes(count);
}

describe('marketplaceRouter', () => {
  test('exposes five live, unguarded, non-denylisted catalog queries', () => {
    const procedures = testRouter._def.procedures as Record<string, { _def?: { type?: string } }>;

    expect(Object.keys(marketplaceRouter._def.procedures).sort()).toEqual([
      'listAgents',
      'listMcps',
      'listModes',
      'listPlugins',
      'listSkills',
    ]);
    for (const path of PROCEDURE_PATHS) {
      expect(procedures[path]?._def?.type).toBe('query');
      expect(isDenylistedPath(path)).toBe(false);
      expect(isGuardedMcpTarget(path)).toBe(false);
    }
  });

  test('rejects an unauthenticated caller at the real context boundary', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({});
    const req = new Request('https://example.com/api/trpc/marketplace.listAgents', {
      method: 'POST',
    });
    const caller = createCallerFactory(testRouter)(() => createTRPCContext({ req }));

    await expect(caller.marketplace.listAgents()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('reuses one parsed and validated catalog across repeated requests', async () => {
    fetchMock.mockResolvedValue(
      new Response('items:\n  - id: cached\n    nested:\n      values: [1, 2]\n', {
        status: 200,
      })
    );
    const caller = await createCallerForRouter(testRouter, user.id);

    const expected = {
      items: [{ id: 'cached', nested: { values: [1, 2] } }],
      total: 1,
      offset: 0,
    };
    await expect(caller.marketplace.listAgents()).resolves.toEqual(expected);
    await expect(caller.marketplace.listAgents()).resolves.toEqual(expected);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockYamlParseCount).toBe(1);
  });

  test('deduplicates concurrent loads per catalog while loading different catalogs independently', async () => {
    const agentsResponse = deferredResponse();
    const mcpsResponse = deferredResponse();
    fetchMock.mockImplementation((url: Parameters<typeof fetch>[0]) => {
      return String(url) === MARKETPLACE_CATALOG_URLS.agents
        ? agentsResponse.promise
        : mcpsResponse.promise;
    });
    const caller = await createCallerForRouter(testRouter, user.id);

    const firstAgents = caller.marketplace.listAgents();
    const secondAgents = caller.marketplace.listAgents();
    const mcps = caller.marketplace.listMcps();
    await waitForFetchCount(2);

    agentsResponse.resolve(new Response('items:\n  - id: shared-agent\n', { status: 200 }));
    const [firstResult, secondResult] = await Promise.all([firstAgents, secondAgents]);
    expect(firstResult).toEqual({
      items: [{ id: 'shared-agent' }],
      total: 1,
      offset: 0,
    });
    expect(secondResult).toEqual(firstResult);

    mcpsResponse.resolve(new Response('items:\n  - id: separate-mcp\n', { status: 200 }));
    await expect(mcps).resolves.toEqual({
      items: [{ id: 'separate-mcp' }],
      total: 1,
      offset: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockYamlParseCount).toBe(2);
  });

  test('reloads after the one-hour TTL expires and never falls back to expired data', async () => {
    let version = 0;
    fetchMock.mockImplementation(async () => {
      version += 1;
      return new Response(`items:\n  - id: v${version}\n`, { status: 200 });
    });
    const caller = await createCallerForRouter(testRouter, user.id);
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockImplementation(() => now);

    try {
      await expect(caller.marketplace.listAgents()).resolves.toEqual({
        items: [{ id: 'v1' }],
        total: 1,
        offset: 0,
      });
      now += 3_600_000 - 1;
      await expect(caller.marketplace.listAgents()).resolves.toEqual({
        items: [{ id: 'v1' }],
        total: 1,
        offset: 0,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      now += 1;
      fetchMock.mockRejectedValueOnce(new Error('upstream unavailable'));
      await expect(caller.marketplace.listAgents()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(caller.marketplace.listAgents()).resolves.toEqual({
        items: [{ id: 'v2' }],
        total: 1,
        offset: 0,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(mockYamlParseCount).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('invalidates completed entries', async () => {
    let version = 0;
    fetchMock.mockImplementation(async () => {
      version += 1;
      return new Response(`items:\n  - id: v${version}\n`, { status: 200 });
    });
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.marketplace.listAgents()).resolves.toEqual({
      items: [{ id: 'v1' }],
      total: 1,
      offset: 0,
    });
    invalidateMarketplaceCatalogCache();
    await expect(caller.marketplace.listAgents()).resolves.toEqual({
      items: [{ id: 'v2' }],
      total: 1,
      offset: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockYamlParseCount).toBe(2);
  });

  test('invalidating an in-flight load prevents it from repopulating the cache or removing a newer load', async () => {
    const oldResponse = deferredResponse();
    const newResponse = deferredResponse();
    const responses = [oldResponse, newResponse];
    let callIndex = 0;
    fetchMock.mockImplementation(() => responses[callIndex++].promise);
    const caller = await createCallerForRouter(testRouter, user.id);

    const oldLoad = caller.marketplace.listAgents();
    await waitForFetchCount(1);
    invalidateMarketplaceCatalogCache();
    const newLoad = caller.marketplace.listAgents();
    await waitForFetchCount(2);

    oldResponse.resolve(new Response('items:\n  - id: old\n', { status: 200 }));
    await expect(oldLoad).resolves.toEqual({
      items: [{ id: 'old' }],
      total: 1,
      offset: 0,
    });

    newResponse.resolve(new Response('items:\n  - id: new\n', { status: 200 }));
    await expect(newLoad).resolves.toEqual({
      items: [{ id: 'new' }],
      total: 1,
      offset: 0,
    });

    await expect(caller.marketplace.listAgents()).resolves.toEqual({
      items: [{ id: 'new' }],
      total: 1,
      offset: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockYamlParseCount).toBe(2);
  });

  test('retries after fetch or validation failure instead of caching the failure', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(new Response('foo: bar\n', { status: 200 }))
      .mockResolvedValueOnce(new Response('items:\n  - id: recovered\n', { status: 200 }));
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.marketplace.listMcps()).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    await expect(caller.marketplace.listMcps()).rejects.toMatchObject({ code: 'BAD_GATEWAY' });
    await expect(caller.marketplace.listMcps()).resolves.toEqual({
      items: [{ id: 'recovered' }],
      total: 1,
      offset: 0,
    });
    await expect(caller.marketplace.listMcps()).resolves.toEqual({
      items: [{ id: 'recovered' }],
      total: 1,
      offset: 0,
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mockYamlParseCount).toBe(2);
  });

  test('copies only the selected page so nested mutations do not alter later pages', async () => {
    const items = Array.from({ length: 6 }, (_, index) => ({
      id: `item-${index}`,
      nested: { tags: [`tag-${index}`] },
    }));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ items }), { status: 200 }));
    const caller = await createCallerForRouter(testRouter, user.id);

    const first = await caller.marketplace.listAgents({ limit: 2, offset: 0 });
    expect(first).toEqual({ items: items.slice(0, 2), total: 6, offset: 0 });

    const firstItem = first.items[0] as unknown as { nested: { tags: string[] } };
    firstItem.nested.tags.push('mutated');
    expect(firstItem.nested.tags).toEqual(['tag-0', 'mutated']);

    await expect(caller.marketplace.listAgents({ limit: 2, offset: 0 })).resolves.toEqual({
      items: items.slice(0, 2),
      total: 6,
      offset: 0,
    });
    await expect(caller.marketplace.listAgents({ limit: 2, offset: 4 })).resolves.toEqual({
      items: items.slice(4, 6),
      total: 6,
      offset: 4,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockYamlParseCount).toBe(1);
  });

  test.each(PROCEDURES)(
    '%s fetches its own catalog URL and parses items',
    async (method, catalog) => {
      fetchMock.mockResolvedValueOnce(
        new Response(`items:\n  - id: sample-${catalog}\n    enabled: true\n`, { status: 200 })
      );
      const caller = await createCallerForRouter(testRouter, user.id);
      const procedure = caller.marketplace[method] as () => Promise<unknown>;

      const result = await procedure();

      expect(fetchMock).toHaveBeenCalledWith(
        MARKETPLACE_CATALOG_URLS[catalog],
        expect.objectContaining({
          next: { revalidate: 3600 },
          signal: expect.any(AbortSignal),
        })
      );
      expect(result).toEqual({
        items: [{ id: `sample-${catalog}`, enabled: true }],
        total: 1,
        offset: 0,
      });
    }
  );

  test('defaults to 20 items and slices by limit and offset while reporting total', async () => {
    const items = Array.from({ length: 25 }, (_, index) => ({ id: `item-${index}` }));
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ items }), { status: 200 })
    );
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.marketplace.listAgents()).resolves.toEqual({
      items: items.slice(0, 20),
      total: 25,
      offset: 0,
    });
    await expect(caller.marketplace.listAgents({ limit: 5, offset: 22 })).resolves.toEqual({
      items: items.slice(22, 27),
      total: 25,
      offset: 22,
    });
  });

  test('returns an empty page when offset is past the end', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [{ id: 'one' }, { id: 'two' }] }), { status: 200 })
    );
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.marketplace.listSkills({ offset: 10 })).resolves.toEqual({
      items: [],
      total: 2,
      offset: 10,
    });
  });

  test.each([
    { limit: 101, offset: 0 },
    { limit: 1, offset: -1 },
  ])('rejects invalid page input %j with BAD_REQUEST', async input => {
    const caller = await createCallerForRouter(testRouter, user.id);

    await expect(caller.marketplace.listAgents(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const failureScenarios: [string, () => Promise<Response>][] = [
    ['non-OK response', () => Promise.resolve(new Response('upstream details', { status: 502 }))],
    ['rejected fetch', () => Promise.reject(new Error('network unavailable'))],
    [
      'invalid YAML',
      () => Promise.resolve(new Response('items:\n  - [unterminated', { status: 200 })),
    ],
    ['missing items', () => Promise.resolve(new Response('foo: bar\n', { status: 200 }))],
  ];

  test.each(failureScenarios)(
    'throws BAD_GATEWAY for %s without leaking the upstream body',
    async (_label, fetch) => {
      fetchMock.mockImplementation(fetch);
      const caller = await createCallerForRouter(testRouter, user.id);

      const error = await caller.marketplace.listMcps().catch((caught: unknown) => caught);

      expect(error).toMatchObject({ code: 'BAD_GATEWAY' });
      expect(String(error)).not.toContain('upstream details');
      expect(JSON.stringify(error)).not.toContain('upstream details');
    }
  );
});
