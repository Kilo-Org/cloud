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
  type GitHubEgressInstallationDb,
} from '@kilocode/worker-utils/github-egress-route';

/** The caller slug the egress path prefix and the STS scope use. */
export const GITHUB_EGRESS_CALLER = 'git-token-service';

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
   */
  forInstallation(installationId: string): Promise<GitHubEgressFetch | null>;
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
  let serviceTokens = options.serviceTokens ?? null;

  function database(): GitHubEgressInstallationDb {
    if (db !== null) return db;
    if (!env.HYPERDRIVE) {
      throw new Error('GITHUB_EGRESS_ORG_IDS is set but HYPERDRIVE is not configured');
    }
    db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 10_000 });
    return db;
  }

  function tokens(): ServiceTokens {
    if (serviceTokens !== null) return serviceTokens;
    const binding = env.STS;
    if (!binding) throw new Error('The STS service binding is missing');
    serviceTokens = createWorkerServiceTokens(binding);
    return serviceTokens;
  }

  return {
    async forInstallation(installationId) {
      if (isBlank(env.GITHUB_EGRESS_ORG_IDS)) return null;
      const resolution = await resolveGitHubEgressInstallationRoute({
        installationId,
        organizationIds: env.GITHUB_EGRESS_ORG_IDS,
        db: database(),
      });
      if (resolution.route === 'direct') return null;
      return createGitHubEgressFetch({
        egressOrigin: env.GITHUB_EGRESS_ORIGIN ?? '',
        caller: GITHUB_EGRESS_CALLER,
        organizationId: resolution.organizationId,
        serviceTokens: tokens(),
        log: line => console.log(JSON.stringify(line)),
        ...(ctx === undefined ? {} : { waitUntil: promise => ctx.waitUntil(promise) }),
        ...(options.transport === undefined ? {} : { fetch: options.transport }),
      });
    },
  };
}
