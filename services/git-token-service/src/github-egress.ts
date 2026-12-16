import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import { getWorkerDb } from '@kilocode/db/client';
import {
  createGitHubEgressFetch,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from '@kilocode/github-egress-client';
import {
  workerServiceTokensFor,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  resolveGitHubEgressInstallationRoute,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'git-token-service';

/** The stable event for a route-resolution failure, before the egress client runs. */
export const GITHUB_EGRESS_ROUTE_FAILED_EVENT = 'github_egress_route_failed';

/** The closed set of route-resolution failure codes. */
export type GitHubEgressRouteFailureCode =
  | 'egress_route_invalid_configuration'
  | 'egress_route_source_unavailable';

/**
 * The bindings the egress client needs. `GITHUB_EGRESS_ORIGIN` is the egress HTTPS origin and is
 * required for an organization with the GitHub egress admin setting enabled. `STS` mints the
 * service token; `HYPERDRIVE` reads the organization setting and installation mapping.
 */
export type GitHubEgressEnv = StsBrokerEnv & {
  GITHUB_EGRESS_ORG_IDS?: string;
  GITHUB_EGRESS_ORIGIN?: string;
  HYPERDRIVE?: { connectionString: string };
  STS?: MintBinding;
};

/** The part of a Worker `ExecutionContext` the token client and the client use. */
export type GitHubEgressExecutionContext = { waitUntil(promise: Promise<unknown>): void };

/** Where an installation's GitHub calls travel, and how to send them there. */
export type GitHubEgressRoutes = {
  /**
   * The `fetch` that sends this installation's GitHub requests through the shared egress, or
   * `null` to keep the direct path. A call for an enabled installation with no usable origin or
   * STS binding fails closed: it throws instead of sending the request direct.
   *
   * `allowAuthenticationRecovery` is set only by an already-authorized recovery mint, which
   * includes an association marked `auth_invalid_at` in the installation lookup.
   */
  forInstallation(
    installationId: string,
    options?: { allowAuthenticationRecovery?: boolean; signal?: AbortSignal }
  ): Promise<GitHubEgressFetch | null>;
};

export type GitHubEgressRoutesOptions = {
  /** Reads the organization setting and installation mapping; defaults to Hyperdrive. */
  db?: GitHubEgressRouteDb;
  /** Mints the STS service token; defaults to the `STS` binding. */
  serviceTokens?: ServiceTokens;
  /** The network transport under the client; tests pass a fake. */
  transport?: GitHubEgressTransport;
};

/** Stop waiting at the caller's deadline. The database applies its own statement timeout. */
async function waitForRoute<T>(lookup: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return lookup;

  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    const route = await Promise.race([lookup, aborted]);
    signal.throwIfAborted();
    return route;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Builds the egress route resolver for this isolate. The organization admin setting is read
 * through the shared installation resolver, so the route decision has one owner. It defaults to
 * direct; the shared resolver caches decisions per isolate for up to 60 seconds.
 */
export function createGitHubEgressRoutes(
  env: GitHubEgressEnv,
  ctx?: GitHubEgressExecutionContext,
  options: GitHubEgressRoutesOptions = {}
): GitHubEgressRoutes {
  let db = options.db ?? null;

  function database(): GitHubEgressRouteDb {
    if (db !== null) return db;
    if (!env.HYPERDRIVE) {
      throw new Error('GitHub egress routing requires HYPERDRIVE');
    }
    db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    return db;
  }

  function tokens(): ServiceTokens {
    if (options.serviceTokens !== undefined) return options.serviceTokens;
    const binding = env.STS;
    if (!binding) throw new Error('The STS service binding is missing');
    return workerServiceTokensFor(binding, { brokerProof: stsBrokerProof(env) });
  }

  function logRouteFailure(code: GitHubEgressRouteFailureCode): void {
    console.log(
      JSON.stringify({
        event: GITHUB_EGRESS_ROUTE_FAILED_EVENT,
        caller: GITHUB_EGRESS_CALLER,
        code,
      })
    );
  }

  return {
    async forInstallation(installationId, routeOptions = {}) {
      routeOptions.signal?.throwIfAborted();
      if (installationId.trim() === '') return null;
      let databaseHandle: GitHubEgressRouteDb;
      try {
        databaseHandle = database();
      } catch (error) {
        logRouteFailure('egress_route_invalid_configuration');
        throw error;
      }
      let resolution;
      try {
        const lookup = resolveGitHubEgressInstallationRoute({
          installationId,
          legacyOrganizationIds: env.GITHUB_EGRESS_ORG_IDS,
          ...(routeOptions.allowAuthenticationRecovery === true
            ? { allowAuthenticationRecovery: true }
            : {}),
          db: databaseHandle,
        });
        resolution = await waitForRoute(lookup, routeOptions.signal);
      } catch (error) {
        logRouteFailure('egress_route_source_unavailable');
        throw error;
      }
      if (resolution.route === 'direct') return null;
      let serviceTokenClient: ServiceTokens;
      try {
        serviceTokenClient = tokens();
      } catch (error) {
        logRouteFailure('egress_route_invalid_configuration');
        throw error;
      }
      return createGitHubEgressFetch({
        egressOrigin: env.GITHUB_EGRESS_ORIGIN ?? '',
        caller: GITHUB_EGRESS_CALLER,
        organizationId: resolution.organizationId,
        serviceTokens: serviceTokenClient,
        log: line => console.log(JSON.stringify(line)),
        ...(ctx === undefined ? {} : { waitUntil: promise => ctx.waitUntil(promise) }),
        ...(options.transport === undefined ? {} : { fetch: options.transport }),
      });
    },
  };
}
