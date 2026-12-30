import { afterAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
} from '@kilocode/web-shared/lib/trpc/init';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';

import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog-urls';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import { marketplaceRouter } from './marketplace-router';
import { createCallerForRouter } from './router-test-caller';

const mockGetUserFromAuth = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const fetchMock = jest.fn<typeof fetch>();
const originalFetch = global.fetch;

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

const testRouter = createTRPCRouter({ marketplace: marketplaceRouter });
const createRootCaller = createCallerFactory(testRouter);

const PROCEDURES = [
  ['listAgents', 'agents'],
  ['listMcps', 'mcps'],
  ['listModes', 'modes'],
  ['listPlugins', 'plugins'],
  ['listSkills', 'skills'],
] as const;

const PROCEDURE_PATHS = PROCEDURES.map(([method]) => `marketplace.${method}`);

let user: User;

beforeEach(async () => {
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
    const caller = createRootCaller(() => createTRPCContext({ req }));

    await expect(caller.marketplace.listAgents()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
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
