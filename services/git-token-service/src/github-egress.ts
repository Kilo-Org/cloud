import { getWorkerDb } from '@kilocode/db/client';
import {
  createGitHubEgressFetch,
  type GitHubEgressFetch,
  type GitHubEgressTransport,
} from '@kilocode/github-egress-client';
import {
  createWorkerServiceTokens,
  type MintBinding,
  type ServiceTokens,
} from '@kilocode/service-token-client';
import {
  resolveGitHubEgressInstallationRoute,
  resolveGitHubEgressRouteForOrganization,
  type GitHubEgressInstallationDb,
  type GitHubEgressResolution,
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
 * One STS service-token client per binding, shared by every request in the isolate. The client
 * holds the token cache; the per-request route resolver only adds the request's `waitUntil`.
 */
const serviceTokensByBinding = new WeakMap<MintBinding, ServiceTokens>();

/**
 * The bindings the egress client needs. `GITHUB_EGRESS_ORG_IDS` is the enrollment allowlist;
 * `GITHUB_EGRESS_ORIGIN` is the egress HTTPS origin and is required once an organization is
 * enrolled. `STS` mints the service token; `HYPERDRIVE` maps an installation to its organization.
 */
export type GitHubEgressEnv = {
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
   * `null` to keep the direct path. A call for an enrolled installation with no usable origin or
   * STS binding fails closed: it throws instead of sending the request direct.
   *
   * `allowAuthenticationRecovery` is set only by an already-authorized recovery mint, which
   * includes an association marked `auth_invalid_at` in the enrollment lookup.
   */
  forInstallation(
    installationId: string,
    options?: { allowAuthenticationRecovery?: boolean }
  ): Promise<GitHubEgressFetch | null>;
};

export type GitHubEgressRoutesOptions = {
  /** Reads the installation-to-organization mapping; defaults to Hyperdrive. */
  db?: GitHubEgressInstallationDb;
  /** Mints the STS service token; defaults to the `STS` binding. */
  serviceTokens?: ServiceTokens;
  /** The network transport under the client; tests pass a fake. */
  transport?: GitHubEgressTransport;
};

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/** The verified provenance of a capability redeem: its source and, when present, its organization. */
export type GitHubCapabilityEgressProvenance = {
  source: 'user' | 'installation';
  organizationId: string | undefined;
};

/**
 * The egress route a capability redeem carries to its caller. Only an installation-source
 * capability with a verified organization can select the shared egress; a user token stays direct
 * because GitHub App IP inheritance does not cover user-to-server tokens. A capability without an
 * organization never selects the shared route.
 */
export function resolveGitHubCapabilityEgressRoute(
  provenance: GitHubCapabilityEgressProvenance,
  organizationIds: string | null | undefined
): GitHubEgressResolution {
  if (provenance.source !== 'installation' || provenance.organizationId === undefined) {
    return { route: 'direct', organizationId: null };
  }
  return resolveGitHubEgressRouteForOrganization({
    organizationId: provenance.organizationId,
    organizationIds,
  }) === 'shared'
    ? { route: 'shared', organizationId: provenance.organizationId }
    : { route: 'direct', organizationId: null };
}

/**
 * A shared egress acts as the enrolled organization, so it may only carry an installation that the
 * broker proved belongs to that organization. `denied` means the claim-derived shared route had no
 * such proof; the caller must fail instead of sending the request direct.
 */
export type GitHubCapabilityEgressDecision = GitHubEgressResolution | { readonly route: 'denied' };

/** The stable event for a redeem refused without proof that the installation belongs to the org. */
export const GITHUB_EGRESS_INSTALLATION_DENIED_EVENT = 'github_egress_installation_denied';

/**
 * The route one capability redeem may use. The installation owner comes from the broker-verified
 * lookup, never from the request. A personal installation proves no organization ownership, so an
 * enrolled organization whose shared route lacks the proof is denied instead of sent direct.
 */
export function decideGitHubCapabilityEgressRoute(
  provenance: GitHubCapabilityEgressProvenance & {
    /** The organization that owns the authorized installation; null when a user owns it. */
    installationOwnerOrganizationId: string | null;
  },
  organizationIds: string | null | undefined
): GitHubCapabilityEgressDecision {
  const route = resolveGitHubCapabilityEgressRoute(provenance, organizationIds);
  if (route.route === 'direct') return route;
  if (
    provenance.source === 'installation' &&
    provenance.organizationId !== undefined &&
    provenance.installationOwnerOrganizationId === provenance.organizationId
  ) {
    return route;
  }
  return { route: 'denied' };
}

/** Record one refused redeem without the installation, organization, token or request. */
export function logGitHubEgressInstallationDenied(): void {
  console.log(
    JSON.stringify({
      event: GITHUB_EGRESS_INSTALLATION_DENIED_EVENT,
      caller: GITHUB_EGRESS_CALLER,
      code: 'egress_installation_not_owned',
    })
  );
}

/**
 * Builds the egress route resolver for this isolate. The mapping is read through the shared
 * installation resolver, so the enrollment decision and its cache have one owner. With no
 * allowlist every installation stays direct and neither the database nor STS is touched.
 */
export function createGitHubEgressRoutes(
  env: GitHubEgressEnv,
  ctx?: GitHubEgressExecutionContext,
  options: GitHubEgressRoutesOptions = {}
): GitHubEgressRoutes {
  let db = options.db ?? null;

  function database(): GitHubEgressInstallationDb {
    if (db !== null) return db;
    if (!env.HYPERDRIVE) {
      throw new Error('GITHUB_EGRESS_ORG_IDS is set but HYPERDRIVE is not configured');
    }
    db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    return db;
  }

  function tokens(): ServiceTokens {
    if (options.serviceTokens !== undefined) return options.serviceTokens;
    const binding = env.STS;
    if (!binding) throw new Error('The STS service binding is missing');
    const existing = serviceTokensByBinding.get(binding);
    if (existing !== undefined) return existing;
    const created = createWorkerServiceTokens(binding);
    serviceTokensByBinding.set(binding, created);
    return created;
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
      if (isBlank(env.GITHUB_EGRESS_ORG_IDS)) return null;
      let databaseHandle: GitHubEgressInstallationDb;
      try {
        databaseHandle = database();
      } catch (error) {
        logRouteFailure('egress_route_invalid_configuration');
        throw error;
      }
      let resolution;
      try {
        resolution = await resolveGitHubEgressInstallationRoute({
          installationId,
          organizationIds: env.GITHUB_EGRESS_ORG_IDS,
          ...(routeOptions.allowAuthenticationRecovery === true
            ? { allowAuthenticationRecovery: true }
            : {}),
          db: databaseHandle,
        });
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
