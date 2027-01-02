import { type StsBrokerEnv } from './secrets';
import {
  BENCHMARK_CLASSIFIER_WINNER_PATH,
  BENCHMARK_ROUTING_TABLE_PATH,
  BenchmarkRoutingTableResponseSchema,
  ClassifierWinnerResponseSchema,
  CustomRouterTableVersionResponseSchema,
  CustomRoutingTableResponseSchema,
  CUSTOM_ROUTER_TABLE_PATH,
  CUSTOM_ROUTER_EPOCH_PATH,
  CUSTOM_ROUTER_TABLE_VERSION_PATH,
  CustomRouterEpochResponseSchema,
  DEFAULT_AUTO_ROUTER,
  type AutoRouter,
  type ClassifierWinner,
  type CustomRouterBenchmarkContext,
  type CustomRoutingTable,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  STS_AUTO_ROUTING_BENCHMARK_CLIENT_EVAL,
  STS_AUTO_ROUTING_BENCHMARK_ROUTING_TABLES_READ,
} from '@kilocode/sts-contracts';
import { internalAuthorization } from './internal-authorization';
import { currentTraceContext, withTraceHeaders } from './trace';

/**
 * This Worker's benchmark-origin reads over `BENCHMARK_SERVICE` (routing table, classifier
 * winner, custom router table, table version and epoch; the benchmark Worker's
 * `routingTablesRead` routes) and its client-eval forwards. The benchmark Worker admits only STS
 * service tokens on those routes in every environment, so each edge sends its scoped token over
 * the `STS` binding; no shared-secret arm exists.
 */
export type BenchmarkEnv = Pick<Env, 'BENCHMARK_SERVICE'> &
  StsBrokerEnv & {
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
    headers: withTraceHeaders(
      {
        authorization,
        ...(init?.headers ?? {}),
      },
      currentTraceContext()
    ),
    redirect: 'manual',
  });
}

/** One read of a `routingTablesRead` route, always under the routing-tables STS token. */
async function fetchRoutingTables(
  env: BenchmarkEnv,
  path: string,
  init?: RequestInit,
  ctx?: SecretsExecutionContext
): Promise<Response> {
  const authorization = await internalAuthorization(
    env,
    'sts',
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

export type RoutingTableOriginRead = {
  /** Consumer-validated projection for this build (unknown taxonomy entries removed). */
  table: RoutingTable;
  /**
   * The origin table exactly as served, including routes and complexity labels
   * this build does not recognize. Shared caches must persist this representation.
   */
  rawTable: RoutingTable;
};

// The two cached origin reads below are loaded through `ttlCached` (routing-table.ts,
// classifier-config.ts) on the `/decide` path. Their caches hand the loader the invocation's
// `ctx`, so a token renewal or a bundle revalidation runs under its `waitUntil`.
export async function fetchRoutingTableOriginRead(
  env: BenchmarkEnv,
  router: AutoRouter = DEFAULT_AUTO_ROUTER,
  ctx?: SecretsExecutionContext
): Promise<RoutingTableOriginRead | null> {
  const path =
    router === DEFAULT_AUTO_ROUTER
      ? BENCHMARK_ROUTING_TABLE_PATH
      : `${BENCHMARK_ROUTING_TABLE_PATH}?router=${router}`;
  const body = await fetchBenchmarkJson(env, path, undefined, ctx);
  const parsed = BenchmarkRoutingTableResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `benchmark routing-table response invalid: ${parsed.error.issues[0]?.message ?? 'unknown'}`
    );
  }
  if (parsed.data.table === null) return null;
  return {
    table: parsed.data.table,
    rawTable: (body as { table: RoutingTable }).table,
  };
}

export async function fetchRoutingTableFromOrigin(
  env: BenchmarkEnv,
  router: AutoRouter = DEFAULT_AUTO_ROUTER,
  ctx?: SecretsExecutionContext
): Promise<RoutingTable | null> {
  const read = await fetchRoutingTableOriginRead(env, router, ctx);
  return read?.table ?? null;
}

export async function fetchClassifierWinnerFromOrigin(
  env: BenchmarkEnv,
  ctx?: SecretsExecutionContext
): Promise<ClassifierWinner | null> {
  const body = await fetchBenchmarkJson(env, BENCHMARK_CLASSIFIER_WINNER_PATH, undefined, ctx);
  const parsed = ClassifierWinnerResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error(
      `benchmark classifier-winner response invalid: ${parsed.error.issues[0]?.message ?? 'unknown'}`
    );
  }
  return parsed.data.winner;
}

type CustomRouterProbe = 'epoch' | 'table_version';
type CustomRouterProbeFailureReason =
  | 'http_status'
  | 'request_failed'
  | 'invalid_json'
  | 'invalid_schema';

function warnCustomRouterProbeFailed(
  probe: CustomRouterProbe,
  reason: CustomRouterProbeFailureReason,
  status?: number
): void {
  console.warn(
    JSON.stringify({
      event: 'auto_routing_custom_router_probe_failed',
      probe,
      reason,
      ...(status === undefined ? {} : { status }),
    })
  );
}

async function fetchCustomRouterProbe(
  env: BenchmarkEnv,
  probe: CustomRouterProbe,
  path: string,
  payload: unknown,
  ctx?: SecretsExecutionContext
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  let res: Response;
  try {
    res = await fetchRoutingTables(
      env,
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      ctx
    );
  } catch {
    warnCustomRouterProbeFailed(probe, 'request_failed');
    return { ok: false };
  }
  // An older deployment does not expose the probe route yet; absence is expected.
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    warnCustomRouterProbeFailed(probe, 'http_status', res.status);
    return { ok: false };
  }
  try {
    return { ok: true, body: await res.json() };
  } catch {
    warnCustomRouterProbeFailed(probe, 'invalid_json');
    return { ok: false };
  }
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
  const probe = await fetchCustomRouterProbe(
    env,
    'epoch',
    CUSTOM_ROUTER_EPOCH_PATH,
    { router },
    ctx
  );
  if (!probe.ok) return null;
  const parsed = CustomRouterEpochResponseSchema.safeParse(probe.body);
  if (!parsed.success) {
    warnCustomRouterProbeFailed('epoch', 'invalid_schema');
    return null;
  }
  return parsed.data.epoch;
}

export async function fetchCustomRouterTableVersion(
  env: BenchmarkEnv,
  context: CustomRouterBenchmarkContext,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  const probe = await fetchCustomRouterProbe(
    env,
    'table_version',
    CUSTOM_ROUTER_TABLE_VERSION_PATH,
    context,
    ctx
  );
  if (!probe.ok) return null;
  const parsed = CustomRouterTableVersionResponseSchema.safeParse(probe.body);
  if (!parsed.success) {
    // A version probe failure is not a routing failure: the caller keeps its current table.
    warnCustomRouterProbeFailed('table_version', 'invalid_schema');
    return null;
  }
  return parsed.data.readinessVersion;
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
    'sts',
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
