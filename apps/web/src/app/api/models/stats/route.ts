import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { publishEnkryptModelStats } from '@kilocode/web-shared/lib/model-stats/enkrypt-publication';
import {
  getModelStatsSnapshot,
  MODEL_STATS_CACHE_TTL_MS,
  onModelStatsCacheInvalidate,
  type ModelStatsSnapshot,
} from '@kilocode/web-shared/lib/model-stats/model-stats-cache';

export const revalidate = 0;
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store' };
const jsonHeaders = { 'Content-Type': 'application/json', ...headers };
const encoder = new TextEncoder();

const MAX_CACHED_RESPONSES = 4;
type CachedResponse = Readonly<{
  validFrom: number;
  validUntil: number;
  body: Uint8Array<ArrayBuffer>;
}>;

const responseCache = new Map<ModelStatsSnapshot, CachedResponse>();

function parseTimestamp(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

function buildResponse(snapshot: ModelStatsSnapshot, now: number): CachedResponse {
  const activeEntries = snapshot.entries.filter(({ stat }) => stat.isActive === true);
  const published = activeEntries.map(({ stat, verification }) =>
    publishEnkryptModelStats(stat, snapshot, verification)
  );
  const body = encoder.encode(JSON.stringify(published));

  let validUntil = now + MODEL_STATS_CACHE_TTL_MS;
  const expireAt = (time: number) => {
    if (Number.isFinite(time) && time > now && time < validUntil) validUntil = time;
  };

  expireAt(snapshot.observedAt);
  expireAt(snapshot.observedAt + MODEL_STATS_CACHE_TTL_MS);
  for (const { stat, verification } of activeEntries) {
    const benchmark = (stat.benchmarks as { enkrypt?: unknown } | null | undefined)?.enkrypt;
    if (benchmark && typeof benchmark === 'object') {
      expireAt(parseTimestamp((benchmark as { ingestedAt?: unknown }).ingestedAt));
    }
    if (verification && typeof verification === 'object') {
      expireAt(parseTimestamp((verification as { checkedAt?: unknown }).checkedAt));
    }
  }
  for (const model of published) {
    const benchmark = (model.benchmarks as { enkrypt?: unknown } | null | undefined)?.enkrypt;
    if (benchmark && typeof benchmark === 'object') {
      expireAt(parseTimestamp((benchmark as { staleAfter?: unknown }).staleAfter));
    }
  }

  return { validFrom: now, validUntil, body };
}

function responseFor(snapshot: ModelStatsSnapshot): CachedResponse {
  const now = Date.now();
  const cached = responseCache.get(snapshot);
  if (cached && now >= cached.validFrom && now < cached.validUntil) return cached;
  if (cached) responseCache.delete(snapshot);

  const built = buildResponse(snapshot, now);
  responseCache.set(snapshot, built);
  while (responseCache.size > MAX_CACHED_RESPONSES) {
    const oldest = responseCache.keys().next().value;
    if (oldest === undefined) break;
    responseCache.delete(oldest);
  }
  return built;
}

onModelStatsCacheInvalidate(() => responseCache.clear());

/**
 * GET /api/models/stats
 * Returns all active model statistics
 */
export async function GET(_request: NextRequest) {
  try {
    const snapshot = await getModelStatsSnapshot();
    return new NextResponse(responseFor(snapshot).body, { headers: jsonHeaders });
  } catch (error) {
    console.error('Error fetching model stats:', error);
    captureException(error, {
      tags: { endpoint: 'api/models/stats' },
    });

    return NextResponse.json(
      { error: 'Failed to fetch model statistics' },
      { status: 500, headers }
    );
  }
}
