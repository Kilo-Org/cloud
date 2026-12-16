import 'server-only';
import {
  createGitHubEgressFetch,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from '@kilocode/github-egress-client';
import type { ServiceTokens } from '@kilocode/service-token-client';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';
import { stsIssuerOfDeployment } from '@kilocode/web-shared/lib/sts-deployment';
import {
  resolveGitHubEgressInstallationRoute,
  type GitHubEgressRouteDb,
} from '@kilocode/worker-utils/github-egress-route';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'web';

/** The stable event for a route-resolution failure, before the egress client runs. */
export const GITHUB_EGRESS_ROUTE_FAILED_EVENT = 'github_egress_route_failed';

/** The closed set of route-resolution failure codes. */
export type GitHubEgressRouteFailureCode =
  | 'egress_route_invalid_configuration'
  | 'egress_route_source_unavailable';

/** The deployment values the web egress client reads. */
export type GitHubEgressWebEnv = {
  GITHUB_EGRESS_ORG_IDS?: string;
  GITHUB_EGRESS_ORIGIN?: string;
  STS_URL?: string;
};

/** The Vercel runtime labels that select the STS issuer. */
export type GitHubEgressWebRuntime = {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

export type GitHubEgressWebOptions = {
  /** Defaults to `process.env`; tests pass values. */
  env?: GitHubEgressWebEnv;
  /** Defaults to `process.env`; tests pass values. */
  runtime?: GitHubEgressWebRuntime;
  /** Reads the organization setting and installation mapping; defaults to the web database. */
  db?: GitHubEgressRouteDb;
  /** Mints the STS service token; defaults to the web app's STS client. */
  serviceTokens?: ServiceTokens;
  /** The network transport under the client; tests pass a fake. */
  transport?: GitHubEgressTransport;
};

/** Where a web GitHub call travels, and how to send it there. */
export type GitHubEgressWeb = {
  /**
   * The `fetch` that sends this installation's GitHub requests through the shared egress, or
   * `null` to keep the direct path. A call for an enabled installation with no usable origin or
   * STS issuer fails closed: it throws instead of sending the request direct.
   */
  forInstallation(installationId: string | null | undefined): Promise<GitHubEgressFetch | null>;
  /**
   * The `fetch` that sends the Kilo organization's own GitHub calls through the shared egress, or
   * `null` to keep the direct path while `GITHUB_EGRESS_ORIGIN` is unset. The admin stats
   * installation token always acts for Kilo-Org, so the organization is fixed and no installation
   * mapping is read; a configured origin never falls back to the direct path.
   */
  forKiloOrganization(): Promise<GitHubEgressFetch | null>;
};

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

function logRouteFailure(code: GitHubEgressRouteFailureCode): void {
  console.log(
    JSON.stringify({ event: GITHUB_EGRESS_ROUTE_FAILED_EVENT, caller: GITHUB_EGRESS_CALLER, code })
  );
}

/**
 * Builds the web app's egress route resolver. The organization's GitHub egress admin setting
 * selects the shared route; it is read from the database on a cache miss and defaults to direct.
 * The shared resolver caches route decisions per process for up to 60 seconds. The installation
 * mapping uses the same trusted resolver as the Workers, so the route decision has one owner.
 */
export function createGitHubEgressWeb(options: GitHubEgressWebOptions = {}): GitHubEgressWeb {
  let db = options.db ?? null;
  let serviceTokens = options.serviceTokens ?? null;

  function env(): GitHubEgressWebEnv {
    return options.env ?? (process.env as GitHubEgressWebEnv);
  }

  async function database(): Promise<GitHubEgressRouteDb> {
    if (db !== null) return db;
    // Loaded on first use: a deployment with no GitHub egress call never loads the database
    // client for the egress.
    const { db: webDb } = await import('@kilocode/web-shared/lib/drizzle');
    db = webDb as unknown as GitHubEgressRouteDb;
    return db;
  }

  /**
   * The app's STS token client for the egress scopes. It presents the deployment's Vercel identity
   * only to that deployment's own STS issuer; a missing or foreign issuer fails closed.
   */
  async function tokens(): Promise<ServiceTokens> {
    if (serviceTokens !== null) return serviceTokens;
    const values = env();
    const runtime = options.runtime ?? process.env;
    const issuer = stsIssuerOfDeployment(runtime, values.STS_URL ?? '');
    if (issuer === null) {
      logRouteFailure('egress_route_invalid_configuration');
      throw new Error('GitHub egress requires STS_URL to be the STS issuer of this deployment');
    }
    const { stsServiceTokenFrom } = await import('@kilocode/web-shared/lib/sts-service-tokens');
    serviceTokens = { get: request => stsServiceTokenFrom(issuer, request) };
    return serviceTokens;
  }

  function client(organizationId: string, tokenClient: ServiceTokens): GitHubEgressFetch {
    return createGitHubEgressFetch({
      egressOrigin: env().GITHUB_EGRESS_ORIGIN ?? '',
      caller: GITHUB_EGRESS_CALLER,
      organizationId,
      serviceTokens: tokenClient,
      log: line => console.log(JSON.stringify(line)),
      ...(options.transport === undefined ? {} : { fetch: options.transport }),
    });
  }

  return {
    async forKiloOrganization() {
      // Only an unset origin keeps the direct path. A defined origin, even a blank value, is a
      // configuration error: these calls must fail closed rather than reach GitHub direct.
      const origin = env().GITHUB_EGRESS_ORIGIN;
      if (origin === undefined) return null;
      if (isBlank(origin)) {
        logRouteFailure('egress_route_invalid_configuration');
        throw new Error(
          'GITHUB_EGRESS_ORIGIN is blank; the Kilo organization GitHub calls cannot fall back to direct'
        );
      }
      return client(KILO_ORGANIZATION_ID, await tokens());
    },
    async forInstallation(installationId) {
      if (isBlank(installationId ?? undefined)) return null;
      let databaseHandle: GitHubEgressRouteDb;
      try {
        databaseHandle = await database();
      } catch (error) {
        logRouteFailure('egress_route_invalid_configuration');
        throw error;
      }
      let resolution;
      try {
        resolution = await resolveGitHubEgressInstallationRoute({
          installationId,
          legacyOrganizationIds: env().GITHUB_EGRESS_ORG_IDS,
          db: databaseHandle,
        });
      } catch (error) {
        logRouteFailure('egress_route_source_unavailable');
        throw error;
      }
      if (resolution.route === 'direct') return null;
      return client(resolution.organizationId, await tokens());
    },
  };
}

const shared = createGitHubEgressWeb();

/** The process's egress `fetch` for one installation, or `null` for the direct path. */
export function gitHubEgressFetchForInstallation(
  installationId: string | null | undefined
): Promise<GitHubEgressFetch | null> {
  return shared.forInstallation(installationId);
}

/**
 * The process's egress `fetch` for the Kilo organization's own GitHub calls, or `null` for the
 * direct path while `GITHUB_EGRESS_ORIGIN` is unset. See `forKiloOrganization`.
 */
export function gitHubEgressFetchForKiloOrganization(): Promise<GitHubEgressFetch | null> {
  return shared.forKiloOrganization();
}
