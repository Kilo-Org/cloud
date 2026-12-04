import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { createSessionCallerForUser as CreateSessionCallerForUser } from '@/routers/test-utils';
import type { findStaleMetadataCacheSources } from '@/lib/providers/metadata-cache/refresh-metadata-cache';

const mockFindStaleMetadataCacheSources = jest.fn<typeof findStaleMetadataCacheSources>();

jest.mock('@/lib/providers/metadata-cache/refresh-metadata-cache', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/providers/metadata-cache/refresh-metadata-cache'
  ),
  findStaleMetadataCacheSources: (...args: Parameters<typeof findStaleMetadataCacheSources>) =>
    mockFindStaleMetadataCacheSources(...args),
}));

// A static import of test-utils would load the router before jest.mock above is registered, so
// the router would keep the real implementation.
let createSessionCallerForUser: typeof CreateSessionCallerForUser;

beforeAll(async () => {
  ({ createSessionCallerForUser } = await import('@/routers/test-utils'));
});

describe('admin.syncProviders.getLastSync metadata cache sources', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const baseTime = Date.now();
  const daysAgo = (days: number) => new Date(baseTime - days * DAY_MS);

  beforeEach(async () => {
    mockFindStaleMetadataCacheSources.mockReset();
    await db.delete(ai_gateway_metadata_cache).where(sql`true`);
  });

  afterEach(async () => {
    await db.delete(ai_gateway_metadata_cache).where(sql`true`);
  });

  async function getLastSync() {
    const admin = await insertTestUser({ is_admin: true });
    const caller = await createSessionCallerForUser(admin.id);
    return caller.admin.syncProviders.getLastSync();
  }

  test('reports no stale sources when every source is fresh', async () => {
    mockFindStaleMetadataCacheSources.mockResolvedValue({
      count: 0,
      oldestUpdatedAt: null,
      sources: [],
    });

    const result = await getLastSync();

    expect(result).toMatchObject({
      metadata_cache_stale_source_count: 0,
      metadata_cache_stale_oldest_updated_at: null,
      metadata_cache_stale_sources: [],
    });
  });

  test('reports stale sources while the newest row is fresh', async () => {
    await db.insert(ai_gateway_metadata_cache).values({
      url: 'https://example.com/fresh-source',
      data: {},
      updated_at: new Date().toISOString(),
    });
    mockFindStaleMetadataCacheSources.mockResolvedValue({
      count: 3,
      oldestUpdatedAt: daysAgo(4),
      sources: [
        { url: 'https://example.com/never-stored', updatedAt: null },
        { url: 'https://example.com/oldest', updatedAt: daysAgo(4) },
        { url: 'https://example.com/newer', updatedAt: daysAgo(2) },
      ],
    });

    const result = await getLastSync();

    expect(result.metadata_cache_newest_updated_stale).toBe(false);
    expect(result.metadata_cache_stale_source_count).toBe(3);
    expect(result.metadata_cache_stale_oldest_updated_at).toBe(daysAgo(4).toISOString());
    expect(result.metadata_cache_stale_sources).toEqual([
      { url: 'https://example.com/never-stored', updated_at: null },
      { url: 'https://example.com/oldest', updated_at: daysAgo(4).toISOString() },
      { url: 'https://example.com/newer', updated_at: daysAgo(2).toISOString() },
    ]);
  });

  test('asks for at most 50 listed sources but reports the full count', async () => {
    mockFindStaleMetadataCacheSources.mockResolvedValue({
      count: 55,
      oldestUpdatedAt: daysAgo(3),
      sources: Array.from({ length: 50 }, (_, index) => ({
        url: `https://example.com/source-${index}`,
        updatedAt: daysAgo(3 - index / 100),
      })),
    });

    const result = await getLastSync();

    expect(mockFindStaleMetadataCacheSources).toHaveBeenCalledWith(expect.any(Date), 50);
    expect(result.metadata_cache_stale_source_count).toBe(55);
    expect(result.metadata_cache_stale_sources).toHaveLength(50);
  });
});
