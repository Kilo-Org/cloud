import {
  AutoRouterSchema,
  RefreshBenchmarkProfilesRequestSchema,
  resolveBenchmarkIdentity,
} from '@kilocode/auto-routing-contracts';
import { zodJsonValidator } from '@kilocode/worker-utils';
import type { Context, Hono } from 'hono';
import type { z } from 'zod';
import { GOVERNED_ROUTE_TABLE } from './auth';
import { getBenchmarkConfig } from './config';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import type { HonoEnv } from './hono-env';
import { currentProfileContextFromConfig } from './profiles';
import { ProfileRefreshConflictError, refreshCurrentProfiles } from './profile-refresh';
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
    requestContext(c),
    // Operators retrying refresh/readmit after making a model available must not
    // see a stale catalog within the cache TTL.
    { bypassCache: true }
  );
  try {
    // A readmit fallback that lands on this newer Worker must run the
    // failed/unavailable-only transition, never a generic refresh.
    const mode =
      request.failedOnly === true && request.mode === 'refresh' ? 'readmit' : request.mode;
    const current = currentProfileContextFromConfig(config);
    return c.json(
      await refreshCurrentProfiles(
        c.env.BENCH_DB,
        {
          router: current.router ?? router,
          engineIdentity: current.engineIdentity,
          repetitions: current.repetitions,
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
  app.on(
    GOVERNED_ROUTE_TABLE.profileRefreshPost.method,
    GOVERNED_ROUTE_TABLE.profileRefreshPost.path,
    zodJsonValidator(RefreshBenchmarkProfilesRequestSchema, {
      errorMessage: 'Invalid profile refresh request',
    }),
    c => refreshProfiles(c, c.req.valid('json'))
  );
  // A dedicated re-admit route lets a promoted web deploy reach the atomic readmit
  // transition on a Worker that has it, and fall back to `/refresh` on one that does not.
  app.on(
    GOVERNED_ROUTE_TABLE.profileReadmitPost.method,
    GOVERNED_ROUTE_TABLE.profileReadmitPost.path,
    zodJsonValidator(RefreshBenchmarkProfilesRequestSchema, {
      errorMessage: 'Invalid profile refresh request',
    }),
    c => refreshProfiles(c, c.req.valid('json'), 'readmit')
  );
}
