import { formatError, ttlCached } from '@kilocode/worker-utils';
import {
  DEFAULT_AUTO_ROUTER,
  routingTableKvKey,
  ConsumerRoutingTableSchema,
  type RoutingTable,
  type AutoRouter,
} from '@kilocode/auto-routing-contracts';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { kvReadThrough } from './kv-read-through';
import { fetchRoutingTableOriginRead, type BenchmarkEnv } from './benchmark-origin';

const ROUTING_TABLE_CACHE_TTL_MS = 60_000;

type RoutingTableEnv = Pick<Env, 'AUTO_ROUTING_CONFIG'> & BenchmarkEnv;

/** The cache loader's input: the env and the invocation that triggered the load. */
type RoutingTableLoad = { env: RoutingTableEnv; ctx?: SecretsExecutionContext };

type CachedRoutingTable = {
  /** Consumer projection used in memory (unknown taxonomy entries removed). */
  table: RoutingTable;
  /** Origin table verbatim, including entries this build does not recognize. */
  rawTable: RoutingTable;
};

function createRoutingTableCache(router: AutoRouter) {
  return ttlCached(ROUTING_TABLE_CACHE_TTL_MS, async ({ env, ctx }: RoutingTableLoad) => {
    const table = await kvReadThrough<CachedRoutingTable>({
      kv: env.AUTO_ROUTING_CONFIG,
      key: routingTableKvKey(router),
      ttlSeconds: 3600,
      fetchOrigin: async () => {
        const origin = await fetchRoutingTableOriginRead(env, router, ctx);
        return origin ? { table: origin.table, rawTable: origin.rawTable } : null;
      },
      waitUntil: ctx ? promise => ctx.waitUntil(promise) : undefined,
      // The KV key is shared across a rolling deploy. Write the origin table
      // verbatim so this build's consumer projection cannot strip routes or
      // complexity labels a newer build recognizes.
      serialize: value => JSON.stringify(value.rawTable),
      parse: raw => {
        try {
          const rawTable = JSON.parse(raw) as unknown;
          const parsed = ConsumerRoutingTableSchema.safeParse(rawTable);
          if (!parsed.success) {
            console.warn(
              JSON.stringify({
                event: 'auto_routing_table_invalid',
                issues: parsed.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.code}`),
              })
            );
            return null;
          }
          return { table: parsed.data, rawTable: rawTable as RoutingTable };
        } catch (error) {
          console.warn(
            JSON.stringify({ event: 'auto_routing_table_invalid', ...formatError(error) })
          );
          return null;
        }
      },
    });
    return table?.value.table ?? null;
  });
}

const routingTableCaches = {
  efficient: createRoutingTableCache('efficient'),
  frontier: createRoutingTableCache('frontier'),
};

export function clearRoutingTableCache(): void {
  for (const cache of Object.values(routingTableCaches)) cache.clear();
}

/**
 * `ctx` is the invocation reading the table: an origin load it triggers runs its token renewal
 * under the invocation's `waitUntil`.
 */
export function getRoutingTable(
  env: RoutingTableEnv,
  router: AutoRouter = DEFAULT_AUTO_ROUTER,
  ctx?: SecretsExecutionContext
): Promise<RoutingTable | null> {
  const cache = routingTableCaches[router];
  return cache.get({ env, ctx }).catch((error: unknown) => {
    console.warn(
      JSON.stringify({ event: 'auto_routing_table_read_failed', ...formatError(error) })
    );
    return null;
  });
}
