import type { AutoRouter, RoutingTable } from '@kilocode/auto-routing-contracts';
import { formatError } from '@kilocode/worker-utils';
import { getLatestRoutingTableForResponse, getLatestRoutingTablePublication } from './db';

type RoutingTableResponseEnv = Pick<Env, 'AUTO_ROUTING_CONFIG' | 'BENCH_DB'>;

/** KV key for the serialized GET /admin/routing-table body of one router. */
export function routingTableResponseKvKey(router: AutoRouter): string {
  return `benchmark_routing_table_response_v1:${router}`;
}

/** KV key naming the publication a cached body must match before it is served. */
export function routingTableVersionKvKey(router: AutoRouter): string {
  return `benchmark_routing_table_version_v1:${router}`;
}

type LatestRoutingTable = { table: RoutingTable; publishedAt: string } | null;
type LatestPublication = { version: string; publishedAt: string } | null;

function publicationOf(latest: LatestRoutingTable): LatestPublication {
  return latest ? { version: latest.table.version, publishedAt: latest.publishedAt } : null;
}

/** A re-save of an unchanged version still moves `publishedAt`, which the body carries. */
function publicationToken(latest: LatestPublication): string | null {
  return latest ? `${latest.version} ${latest.publishedAt}` : null;
}

/**
 * KV's minimum edge cache time (30 s since January 2026). It bounds how long a location
 * keeps reading the previous pointer after a write elsewhere.
 */
const VERSION_POINTER_CACHE_TTL_SECONDS = 30;
/**
 * The cached body expires on its own (KV's `expirationTtl` minimum is 60 s), so a body
 * left unservable by a failed pointer write and a failed recovery delete still goes away.
 */
const RESPONSE_BODY_TTL_SECONDS = 600;
const POINTER_SYNC_ATTEMPTS = 5;

/**
 * Write the pointer for `latest`, then re-read D1 and rewrite it until both agree. Every
 * writer re-reads after its own write, so whichever write lands last is checked against
 * D1 after it, and an older pointer written by a racing reader or publish is replaced.
 * When `latest` is absent, clearing the pointer already settles the cache: an empty
 * pointer only causes a miss, so it is removed without another D1 read.
 * Returns the token the pointer was confirmed at.
 */
async function confirmPointer(
  env: RoutingTableResponseEnv,
  router: AutoRouter,
  latest: LatestPublication
): Promise<string | null> {
  const key = routingTableVersionKvKey(router);
  let token = publicationToken(latest);
  if (token === null) {
    await env.AUTO_ROUTING_CONFIG.delete(key);
    return null;
  }
  for (let attempt = 0; attempt < POINTER_SYNC_ATTEMPTS; attempt++) {
    if (token === null) await env.AUTO_ROUTING_CONFIG.delete(key);
    else await env.AUTO_ROUTING_CONFIG.put(key, token);
    const current = publicationToken(await getLatestRoutingTablePublication(env.BENCH_DB, router));
    if (current === token) return token;
    token = current;
  }
  await env.AUTO_ROUTING_CONFIG.delete(key);
  throw new Error('routing table version pointer did not settle');
}

/**
 * Point readers at the latest publication in D1; every publish calls it after its D1
 * write. A failure is logged rather than thrown, so the publish still flushes the
 * gateway key. The cached body is then deleted, because the pointer may still name it;
 * the next read finds no body, reads D1 and repairs the pointer.
 *
 * `latest` skips the initial D1 read and must only be a publication this caller just
 * wrote: a publication read earlier can be stale, and the hint is written to KV before
 * the confirmation re-read can correct it.
 */
export async function syncRoutingTableVersionPointer(
  env: RoutingTableResponseEnv,
  router: AutoRouter,
  latest?: LatestRoutingTable
): Promise<void> {
  try {
    const publication =
      latest === undefined
        ? await getLatestRoutingTablePublication(env.BENCH_DB, router)
        : publicationOf(latest);
    await confirmPointer(env, router, publication);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'routing_table_version_pointer_failed',
        router,
        ...formatError(error),
      })
    );
    await env.AUTO_ROUTING_CONFIG.delete(routingTableResponseKvKey(router)).catch(
      (deleteError: unknown) => {
        console.warn(
          JSON.stringify({
            event: 'routing_table_response_cache_delete_failed',
            router,
            ...formatError(deleteError),
          })
        );
      }
    );
  }
}

type CacheRead =
  | { available: true; pointer: string | null; body: string | null; token: string | null }
  | { available: false };

async function readCache(env: RoutingTableResponseEnv, router: AutoRouter): Promise<CacheRead> {
  try {
    const [pointer, cached] = await Promise.all([
      env.AUTO_ROUTING_CONFIG.get(routingTableVersionKvKey(router), {
        cacheTtl: VERSION_POINTER_CACHE_TTL_SECONDS,
      }),
      env.AUTO_ROUTING_CONFIG.getWithMetadata<{ token: string }>(routingTableResponseKvKey(router)),
    ]);
    return {
      available: true,
      pointer,
      body: cached.value,
      token: cached.metadata?.token ?? null,
    };
  } catch (error) {
    console.warn(
      JSON.stringify({ event: 'routing_table_response_cache_read_failed', ...formatError(error) })
    );
    return { available: false };
  }
}

/**
 * The serialized `{ table, publishedAt }` body for one router. A cached body is served
 * only when it belongs to the publication the pointer names. A body read from D1 is
 * cached only once the pointer is confirmed at that publication: a reader that finds the
 * pointer missing or different from D1 repairs it with the same write-then-re-read rule
 * as a publish. A read that raced a publish can therefore store an older body, but never
 * make it servable.
 *
 * The body carries the full D1 representation, never this build's consumer-stripped
 * projection: workers on both sides of a rolling deploy share the cache under the same
 * publication token, and each reader applies its own taxonomy tolerance when parsing.
 */
export async function loadRoutingTableResponse(
  env: RoutingTableResponseEnv,
  router: AutoRouter
): Promise<string> {
  const cache = await readCache(env, router);
  if (
    cache.available &&
    cache.pointer !== null &&
    cache.body !== null &&
    cache.token === cache.pointer
  ) {
    return cache.body;
  }

  const latest = await getLatestRoutingTableForResponse(env.BENCH_DB, router);
  const body = JSON.stringify({
    table: latest?.table ?? null,
    publishedAt: latest?.publishedAt ?? null,
  });
  if (!cache.available) return body;
  const publication = publicationOf(latest);
  const token = publicationToken(publication);
  try {
    const confirmed =
      token === cache.pointer ? token : await confirmPointer(env, router, publication);
    if (token !== null && confirmed === token) {
      await env.AUTO_ROUTING_CONFIG.put(routingTableResponseKvKey(router), body, {
        expirationTtl: RESPONSE_BODY_TTL_SECONDS,
        metadata: { token },
      });
    }
  } catch (error) {
    console.warn(
      JSON.stringify({ event: 'routing_table_response_cache_write_failed', ...formatError(error) })
    );
  }
  return body;
}
