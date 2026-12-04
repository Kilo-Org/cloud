import {
  BenchmarkRoutingTableResponseSchema,
  ClassifierWinnerResponseSchema,
  CustomRouterBenchmarkContextSchema,
  CustomRouterTableVersionResponseSchema,
  CustomRoutingTableResponseSchema,
  CUSTOM_ROUTER_TABLE_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_TABLE_VERSION_PATH,
  CustomRouterEpochResponseSchema,
  DEFAULT_AUTO_ROUTER,
  customRouterEntryKey,
  type AutoRouter,
  type ClassifierWinner,
  type CustomRouterBenchmarkContext,
  type CustomRouterDefinition,
  type CustomRoutingTable,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
} from '@kilocode/sts-contracts';
import { isDirectByokModelId } from '@kilocode/worker-utils/direct-byok-model';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { internalAuthorization } from './internal-authorization';

/**
 * `BENCHMARK_ROUTING_TABLES_SENDER_AUTH` is the switch of this Worker's routing-table reads over
 * `BENCHMARK_SERVICE` (routing table, classifier winner, custom router table, table version and
 * epoch; the benchmark Worker's `routingTablesRead` routes), and their rollback (decision D59):
 * - absent, empty or `legacy`: `Authorization: Bearer <INTERNAL_API_SECRET>`, exactly as before;
 * - `sts`: only an `auto-routing-benchmark:routing-tables.read` STS service token in
 *   `Authorization: Bearer`, minted over the `STS` binding; the secret is not read, and a missing
 *   token fails the read rather than fall back to it.
 * `BENCHMARK_CLIENT_EVAL_SENDER_AUTH` independently selects the credential for client eval.
 * A production deployment (`STS_ENVIRONMENT=production`) pins `sts` on both edges: the benchmark
 * Worker accepts only those tokens there. The switches govern local development alone, which
 * serves the local STS.
 */
export type BenchmarkEnv = Pick<Env, 'BENCHMARK_SERVICE'> & {
  BENCHMARK_ROUTING_TABLES_SENDER_AUTH?: string;
  BENCHMARK_CLIENT_EVAL_SENDER_AUTH?: string;
  STS_ENVIRONMENT?: string;
  /** `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`. */
  STS?: MintBinding & BundleBinding;
};

function fetchBenchmark(
  env: BenchmarkEnv,
  path: string,
  authorization: string,
  init?: RequestInit
): Promise<Response> {
  return env.BENCHMARK_SERVICE.fetch(`https://auto-routing-benchmark${path}`, {
    ...init,
    headers: {
      authorization,
      ...(init?.headers ?? {}),
    },
  });
}

/** One read of a `routingTablesRead` route, under `BENCHMARK_ROUTING_TABLES_SENDER_AUTH`. */
async function fetchRoutingTables(
  env: BenchmarkEnv,
  path: string,
  init?: RequestInit,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const authorization = await internalAuthorization(
    env,
    env.STS_ENVIRONMENT === 'production' ? 'sts' : env.BENCHMARK_ROUTING_TABLES_SENDER_AUTH,
    STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
    'auto_routing_benchmark_sender_unavailable',
    ctx
  );
  return fetchBenchmark(env, path, authorization, init);
}

async function fetchBenchmarkJson(
  env: BenchmarkEnv,
  path: string,
  init?: RequestInit,
  ctx?: SecretsExecutionContext
): Promise<unknown> {
  const res = await fetchRoutingTables(env, path, init, ctx);
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`benchmark origin ${path} responded ${res.status} ${detail}`);
  }
  return res.json();
}

// The two cached origin reads below are loaded through `ttlCached` (routing-table.ts,
// classifier-config.ts) on the `/decide` path. Their caches hand the loader the invocation's
// `ctx`, so a token renewal or a bundle revalidation runs under its `waitUntil`.
export async function fetchRoutingTableFromOrigin(
  env: BenchmarkEnv,
  router: AutoRouter = DEFAULT_AUTO_ROUTER,
  ctx?: SecretsExecutionContext
): Promise<RoutingTable | null> {
  const path =
    router === DEFAULT_AUTO_ROUTER
      ? '/admin/routing-table'
      : `/admin/routing-table?router=${router}`;
  const body = await fetchBenchmarkJson(env, path, undefined, ctx);
  const parsed = BenchmarkRoutingTableResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `benchmark routing-table response invalid: ${parsed.error.issues[0]?.message ?? 'unknown'}`
    );
  }
  return parsed.data.table;
}

export async function fetchClassifierWinnerFromOrigin(
  env: BenchmarkEnv,
  ctx?: SecretsExecutionContext
): Promise<ClassifierWinner | null> {
  const body = await fetchBenchmarkJson(env, '/admin/classifier-winner', undefined, ctx);
  const parsed = ClassifierWinnerResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `benchmark classifier-winner response invalid: ${parsed.error.issues[0]?.message ?? 'unknown'}`
    );
  }
  return parsed.data.winner;
}

// The platform key serves gateway models except Kilo-stored direct-BYOK IDs; the owner's CLI
// measures those and every client entry (ADR 0005).
export function customRouterBenchmarkContext(
  router: CustomRouterDefinition
): CustomRouterBenchmarkContext {
  return CustomRouterBenchmarkContextSchema.parse({
    ownerType: router.ownerType,
    ownerId: router.ownerId,
    baseRouter: router.baseRouter,
    entries: router.entries,
    clientEvalEntryKeys: router.entries
      .filter(entry => entry.kind === 'client' || isDirectByokModelId(entry.model))
      .map(customRouterEntryKey),
  });
}

/**
 * The router's readiness epoch through the existing benchmark service binding. `null` means "this
 * deployment cannot prove the epoch" (an older benchmark Worker answering 404, a 5xx, or an
 * unreadable body), which the caller must treat as unproven rather than as an unchanged value.
 */
export async function fetchCustomRouterEpoch(
  env: BenchmarkEnv,
  router: AutoRouter,
  ctx?: SecretsExecutionContext
): Promise<number | null> {
  try {
    const body = await fetchBenchmarkJson(
      env,
      CUSTOM_ROUTER_EPOCH_PATH,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ router }),
      },
      ctx
    );
    const parsed = CustomRouterEpochResponseSchema.safeParse(body);
    return parsed.success ? parsed.data.epoch : null;
  } catch {
    return null;
  }
}

export async function fetchCustomRouterTableVersion(
  env: BenchmarkEnv,
  context: CustomRouterBenchmarkContext,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  try {
    const body = await fetchBenchmarkJson(
      env,
      CUSTOM_ROUTER_TABLE_VERSION_PATH,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(context),
      },
      ctx
    );
    const parsed = CustomRouterTableVersionResponseSchema.safeParse(body);
    return parsed.success ? parsed.data.readinessVersion : null;
  } catch {
    // A version probe failure is not a routing failure: the caller keeps its current table.
    return null;
  }
}

export type CustomRouterTableLoad = {
  table: CustomRoutingTable | null;
  servingPins: ReadonlyMap<string, string>;
  /** Entry keys whose saved pin target left the catalog; the live alias serves instead. */
  servingFallback: ReadonlySet<string>;
};

export async function fetchCustomRouterTable(
  env: BenchmarkEnv,
  context: CustomRouterBenchmarkContext,
  ctx?: SecretsExecutionContext
): Promise<CustomRouterTableLoad> {
  const res = await fetchRoutingTables(
    env,
    CUSTOM_ROUTER_TABLE_PATH,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(context),
    },
    ctx
  );
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(
      `benchmark origin ${CUSTOM_ROUTER_TABLE_PATH} responded ${res.status} ${detail}`
    );
  }
  const parsed = CustomRoutingTableResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(
      `benchmark custom router table response invalid: ${parsed.error.issues[0]?.message ?? 'unknown'}`
    );
  }
  return {
    table: parsed.data.table,
    servingPins: new Map(Object.entries(parsed.data.servingPins ?? {})),
    servingFallback: new Set(parsed.data.servingFallback ?? []),
  };
}

// The benchmark worker owns eval validation and error codes; its status and body pass through.
export async function forwardClientEval(
  env: BenchmarkEnv,
  path: string,
  body: unknown,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const authorization = await internalAuthorization(
    env,
    env.STS_ENVIRONMENT === 'production' ? 'sts' : env.BENCHMARK_CLIENT_EVAL_SENDER_AUTH,
    STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
    'auto_routing_benchmark_sender_unavailable',
    ctx
  );
  const res = await fetchBenchmark(env, path, authorization, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
  });
}
