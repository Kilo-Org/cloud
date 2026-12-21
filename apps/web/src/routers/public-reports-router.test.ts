import { beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, readDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { isGuardedMcpTarget } from '@kilocode/uts-contracts';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-base-types';
import type { User } from '@kilocode/db/schema';

import { HISTORICAL_PROVIDER_RACE } from '@/app/api/public/leaderboard-provider-race/leaderboard-provider-race-data';
import { isDenylistedPath } from '@/lib/trpc/mcp-catalog-policy';
import { insertLeaderboardUsage, utcDaysAgo } from '@/tests/helpers/leaderboard-usage.helper';
import { publicReportsRouter } from './public-reports-router';
import { rootRouter } from './root-router';
import { createCallerForUser } from './test-utils';

const mockGetUserFromAuth = jest.fn<Promise<unknown>, unknown[]>();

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

const mockRedisStore = new Map<string, string>();
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const client = {
    get: async (key: string) => mockRedisStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockRedisStore.set(key, value);
      return 'OK';
    },
    del: async (key: string) => {
      mockRedisStore.delete(key);
      return 1;
    },
  };
  return { getRedisClient: async () => client };
});

// Without the in-process cache, every call reads the rows the test inserted.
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

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  resolveOpenRouterModelAlias: async (model: string) => model,
}));

const createRootCaller = createCallerFactory(rootRouter);

const PROCEDURE_PATHS = [
  'publicReports.getLeaderboardModelProviderUsage',
  'publicReports.getLeaderboardModelUsage',
  'publicReports.getLeaderboardProviderRace',
  'publicReports.listOssSponsors',
] as const;

let user: User;

beforeEach(async () => {
  mockRedisStore.clear();
  await cleanupDbForTest();
  user = await insertTestUser({
    google_user_email: 'public-reports-router@example.com',
    google_user_name: 'Public Reports Router User',
    is_admin: false,
  });
});

describe('publicReportsRouter', () => {
  test('exposes all four procedures as unguarded MCP queries', () => {
    const procedures = rootRouter._def.procedures as Record<string, { _def?: { type?: string } }>;

    for (const path of PROCEDURE_PATHS) {
      expect(procedures[path]?._def?.type).toBe('query');
      expect(isDenylistedPath(path)).toBe(false);
      expect(isGuardedMcpTarget(path)).toBe(false);
    }
  });

  test('rejects an unauthenticated caller at the real context boundary', async () => {
    mockGetUserFromAuth.mockResolvedValueOnce({});
    const req = new Request('https://example.com/api/trpc/publicReports.getLeaderboardModelUsage', {
      method: 'POST',
    });
    const caller = createRootCaller(() => createTRPCContext({ req }));

    await expect(caller.publicReports.getLeaderboardModelUsage()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  test('serves leaderboard reports to a regular signed-in user', async () => {
    await insertLeaderboardUsage([
      {
        requested_model: 'synthetic/alias-test-model',
        inference_provider: 'particle',
        cost_microdollars: 6_000_000,
        input_tokens: 8_000_000,
        output_tokens: 4_000_000,
        cache_hit_tokens: 2_000_000,
        request_count: 30,
      },
    ]);
    const caller = await createCallerForUser(user.id);

    await expect(caller.publicReports.getLeaderboardModelProviderUsage()).resolves.toEqual([
      expect.objectContaining({
        model: 'alias-test-model',
        provider: 'Particle AI',
        sumTokens: 12_000_000,
      }),
    ]);
    await expect(caller.publicReports.getLeaderboardModelUsage()).resolves.toEqual([
      {
        usageDate: utcDaysAgo(1),
        model: 'alias-test-model',
        mode: 'code',
        tokens: 12_000_000,
      },
    ]);
  });

  test('serves the provider race history when asked for all weeks', async () => {
    const caller = await createCallerForUser(user.id);

    await expect(caller.publicReports.getLeaderboardProviderRace({ weeks: 200 })).resolves.toEqual(
      HISTORICAL_PROVIDER_RACE
    );
  });

  test('defaults the provider race to the latest two weeks so MCP results fit the cap', async () => {
    const caller = await createCallerForUser(user.id);

    const rows = await caller.publicReports.getLeaderboardProviderRace();
    const weeks = [...new Set(rows.map(row => row.weekStart))];

    expect(weeks).toEqual(
      [...new Set(HISTORICAL_PROVIDER_RACE.map(row => row.weekStart))].slice(-2)
    );
    expect(rows.at(-1)?.weekStart).toBe(HISTORICAL_PROVIDER_RACE.at(-1)?.weekStart);
    expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(16 * 1024);
  });

  test('bounds leaderboard row counts with the optional limit input', async () => {
    await insertLeaderboardUsage([
      { requested_model: 'synthetic/leaderboard-a', inference_provider: 'particle' },
      {
        requested_model: 'synthetic/leaderboard-b',
        inference_provider: 'particle',
        input_tokens: 20_000_000,
        output_tokens: 4_000_000,
      },
    ]);
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.publicReports.getLeaderboardModelProviderUsage({ limit: 1 })
    ).resolves.toEqual([
      expect.objectContaining({ model: 'leaderboard-b', sumTokens: 24_000_000 }),
    ]);
    await expect(caller.publicReports.getLeaderboardModelUsage({ limit: 1 })).resolves.toHaveLength(
      1
    );
  });

  test('lists active OSS sponsors without leaking extra organization metadata', async () => {
    await createTestOrganization('repo-a', user.id, 0, {
      oss_sponsorship_tier: 1,
      oss_github_url: 'https://github.com/test-org/repo-a',
      oss_monthly_credit_amount_microdollars: 10_000_000,
    } satisfies OrganizationSettings);
    const caller = await createCallerForUser(user.id);

    const sponsors = await caller.publicReports.listOssSponsors();

    expect(sponsors).toEqual([{ githubUrl: 'https://github.com/test-org/repo-a', tier: 1 }]);
    expect(Object.keys(sponsors[0] ?? {}).sort()).toEqual(['githubUrl', 'tier']);
  });

  test('returns an empty OSS sponsors list when no active sponsors exist', async () => {
    const caller = await createCallerForUser(user.id);

    await expect(caller.publicReports.listOssSponsors()).resolves.toEqual([]);
  });

  test('throws BAD_GATEWAY for leaderboards while the 30-day window has no built days', async () => {
    await insertLeaderboardUsage([{ usage_date: utcDaysAgo(0) }]);
    const caller = await createCallerForUser(user.id);

    await expect(caller.publicReports.getLeaderboardModelUsage()).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
    await expect(caller.publicReports.getLeaderboardModelProviderUsage()).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
  });

  test('throws BAD_GATEWAY when the OSS sponsors database read fails', async () => {
    const caller = await createCallerForUser(user.id);
    const selectSpy = jest.spyOn(readDb, 'select').mockImplementationOnce(() => {
      throw new Error('sponsors database unavailable');
    });
    try {
      await expect(caller.publicReports.listOssSponsors()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
    } finally {
      selectSpy.mockRestore();
    }
  });

  test('throws BAD_GATEWAY when the leaderboard database read fails', async () => {
    const executeSpy = jest
      .spyOn(readDb, 'execute')
      .mockRejectedValueOnce(new Error('leaderboard database unavailable'));
    try {
      const caller = await createCallerForUser(user.id);

      await expect(caller.publicReports.getLeaderboardModelUsage()).rejects.toMatchObject({
        code: 'BAD_GATEWAY',
      });
    } finally {
      executeSpy.mockRestore();
    }
  });

  test('growth guard: publicReports procedures stay out of the catalog denylist', () => {
    expect(Object.keys(publicReportsRouter._def.procedures).sort()).toEqual([
      'getLeaderboardModelProviderUsage',
      'getLeaderboardModelUsage',
      'getLeaderboardProviderRace',
      'listOssSponsors',
    ]);
  });
});
