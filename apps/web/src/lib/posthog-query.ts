import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { posthogQueryRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { POSTHOG_API_BASE, POSTHOG_PROJECT_ID } from '@/lib/web-config.server';
import type * as z from 'zod';

/**
 * NOTE: This is a copy from the landing page project.
 * This should either move to a shared library OR remove the PostHog dependency from the landing page in the long term
 */

export type PostHogQueryResponse =
  | {
      status: 'ok';
      body: { results?: unknown[][] };
    }
  | { status: 'error'; statusCode: number; error: { error: string } };

function isPostHogQueryBody(body: unknown): body is { results?: unknown[][] } {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    (!('results' in body) || (Array.isArray(body.results) && body.results.every(Array.isArray)))
  );
}

/**
 * Execute a HogQL query against PostHog's query API
 *
 * @param name - A descriptive name for the query (for logging/debugging)
 * @param query - The HogQL query string to execute
 * @returns Query response with results or error
 */
export async function posthogQuery(name: string, query: string): Promise<PostHogQueryResponse> {
  const apiKey = await readServerSecret('POSTHOG_QUERY_API_KEY');
  if (!apiKey) {
    throw new Error('No PostHog Query API Key');
  }

  const response = await fetch(`${POSTHOG_API_BASE}/api/projects/${POSTHOG_PROJECT_ID}/query/`, {
    method: 'POST',
    headers: {
      Authorization: providerApiKeyHeaderValue(apiKey, 'bearer'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: {
        kind: 'HogQLQuery',
        query,
      },
      name,
    }),
    cache: 'no-store',
  }).catch(() => {
    throw new Error('PostHog query request failed');
  });

  if (!response.ok) {
    return {
      status: 'error',
      statusCode: response.status,
      error: { error: 'PostHog query rejected' },
    };
  }

  const body: unknown = await response.json().catch(() => null);
  if (!isPostHogQueryBody(body)) throw new Error('PostHog query returned invalid payload');
  return { status: 'ok', body };
}

const CACHE_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const MEMORY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export function cachedPosthogQuery<Output>(schema: z.ZodType<Output[]>) {
  const parse = (name: string, raw: unknown): Output[] => {
    const result = schema.safeParse(raw);
    if (!result.success) {
      throw new Error(`${name} parse failed`);
    }
    return result.data;
  };

  const memoryCache = new Map<string, { value: Output[]; at: number }>();

  return async (name: string, query: string): Promise<Output[]> => {
    const memoryCached = memoryCache.get(name);
    if (memoryCached && Date.now() - memoryCached.at < MEMORY_CACHE_TTL_MS) {
      return memoryCached.value;
    }

    const key = posthogQueryRedisKey(name);

    const redis = await getRedisClient();
    const cached = await redis.get<string>(key);
    if (cached !== null) {
      let raw: unknown;
      try {
        raw = JSON.parse(cached);
      } catch {
        throw new Error(`${name} parse failed`);
      }
      const data = parse(name, raw);
      memoryCache.set(name, { value: data, at: Date.now() });
      return data;
    }

    const startTime = performance.now();
    const response = await posthogQuery(name, query);
    if (response.status !== 'ok') {
      throw new Error(`${name} query failed: HTTP ${response.statusCode}`);
    }
    const data = parse(name, response.body.results);
    console.debug(
      `[cachedPosthogQuery] ${name} returned ${data.length} rows in ${performance.now() - startTime}ms`
    );

    await redis.set(key, JSON.stringify(response.body.results), { ex: CACHE_TTL_SECONDS });
    memoryCache.set(name, { value: data, at: Date.now() });

    return data;
  };
}
