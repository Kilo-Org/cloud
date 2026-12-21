import {
  AutoRouterSchema,
  RefreshBenchmarkProfilesRequestSchema,
  resolveBenchmarkIdentity,
  resolveEffectivePolicy,
} from '@kilocode/auto-routing-contracts';
import { zodJsonValidator } from '@kilocode/worker-utils';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';
import { GOVERNED_ROUTE_MANIFEST } from './auth';
import { getBenchmarkConfig } from './config';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import type { HonoEnv } from './hono-env';
import { ProfileRefreshConflictError, refreshCurrentProfiles } from './profile-refresh';
import { computeEngineIdentity } from './run';
import { requestContext } from './secrets';

type RefreshRequest = z.infer<typeof RefreshBenchmarkProfilesRequestSchema>;

/** Shared refresh handler; `forcedMode` pins a route that only performs one transition. */
async function refreshProfiles(
  c: Context<HonoEnv>,
  request: RefreshRequest,
  forcedMode?: 'readmit'
): Promise<Response> {
  const router = AutoRouterSchema.parse(c.req.query('router') ?? request.router);
  const config = await getBenchmarkConfig(c.env.BENCH_DB, router);
  if (!config)
    return c.json({ error: 'Save the benchmark config before refreshing profiles.' }, 400);
  const catalog = await fetchExecutableBenchmarkModelCatalog(
    c.env,
    resolveBenchmarkIdentity(config),
    fetch,
    undefined,
    requestContext(c)
  );
  try {
    // A readmit fallback that lands on this newer Worker must run the
    // failed/unavailable-only transition, never a generic refresh.
    const mode =
      request.failedOnly === true && request.mode === 'refresh' ? 'readmit' : request.mode;
    return c.json(
      await refreshCurrentProfiles(
        c.env.BENCH_DB,
        {
          router,
          engineIdentity: computeEngineIdentity('decider', router),
          repetitions: resolveEffectivePolicy(config).deciderRepetitions,
          entries: request.entries,
          mode: forcedMode ?? mode,
        },
        catalog
      )
    );
  } catch (error) {
    if (error instanceof ProfileRefreshConflictError) {
      return c.json({ error: error.message }, 409);
    }
    throw error;
  }
}

export function registerProfileRefreshRoute(app: Hono<HonoEnv>): void {
  const refresh = GOVERNED_ROUTE_MANIFEST.adminRegistryRefresh;
  app.on(
    refresh.method,
    refresh.path,
    zodJsonValidator(RefreshBenchmarkProfilesRequestSchema, {
      errorMessage: 'Invalid profile refresh request',
    }),
    c => refreshProfiles(c, c.req.valid('json'))
  );
  // A dedicated re-admit route lets a promoted web deploy reach the atomic readmit
  // transition on a Worker that has it, and fall back to `/refresh` on one that does not.
  const readmit = GOVERNED_ROUTE_MANIFEST.adminRegistryReadmit;
  app.on(
    readmit.method,
    readmit.path,
    zodJsonValidator(RefreshBenchmarkProfilesRequestSchema, {
      errorMessage: 'Invalid profile refresh request',
    }),
    c => refreshProfiles(c, c.req.valid('json'), 'readmit')
  );
}
