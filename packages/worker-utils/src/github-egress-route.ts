import type { WorkerDb } from '@kilocode/db/client';
import { platform_integrations } from '@kilocode/db/schema';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';

/**
 * Where a GitHub call travels. `direct` is the default; only an organization enrolled in
 * `GITHUB_EGRESS_ORG_IDS` selects the shared Kilo egress.
 */
export type GitHubEgressRoute = 'direct' | 'shared';

/** The database capability the installation mapping needs. */
export type GitHubEgressInstallationDb = Pick<WorkerDb, 'select'>;

/** A GitHub installation is mapped to its organizations at most once per minute per isolate. */
export const GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS = 60_000;
/** The installation cache is bounded; the oldest entry goes first. */
export const GITHUB_EGRESS_INSTALLATION_CACHE_MAX_ENTRIES = 1_000;

const EMPTY_ORGANIZATION_IDS: ReadonlySet<string> = new Set();

export type GitHubEgressOrganizationRouteParams = {
  /** The Kilo organization the call acts for; a missing id stays direct. */
  organizationId: string | null | undefined;
  /** The raw `GITHUB_EGRESS_ORG_IDS` value. */
  organizationIds: string | null | undefined;
};

export type GitHubEgressInstallationRouteParams = {
  /** The GitHub App installation id; a missing id stays direct. */
  installationId: string | null | undefined;
  /** The raw `GITHUB_EGRESS_ORG_IDS` value. */
  organizationIds: string | null | undefined;
  /**
   * Includes an association marked `auth_invalid_at`. Only an already-authorized recovery mint
   * sets this; every other lookup excludes such an association. Defaults to false.
   */
  allowAuthenticationRecovery?: boolean;
  /** Reads the organization associations of the installation. */
  db: GitHubEgressInstallationDb;
};

/**
 * Where one GitHub call travels and, on the shared route, the enrolled organization the call acts
 * for. The organization is the value a caller sends to the egress for logging and the
 * per-organization limit; `direct` carries none. A capability redeem result carries this shape.
 */
export type GitHubEgressResolution =
  | { readonly route: 'direct'; readonly organizationId: null }
  | { readonly route: 'shared'; readonly organizationId: string };

/** The route for one installation and the enrolled organization the call acts for. */
export type GitHubEgressInstallationResolution = GitHubEgressResolution;

/**
 * Reads `GITHUB_EGRESS_ORG_IDS`: exact Kilo organization ids separated by commas. Whitespace
 * around an entry is ignored, blank entries are dropped, and an unset or blank value enrolls no
 * organization. There is no wildcard: every entry is compared as an exact id, so a value that
 * names no organization never selects the shared route.
 */
export function parseGitHubEgressOrganizationIds(
  value: string | null | undefined
): ReadonlySet<string> {
  if (value === null || value === undefined) return EMPTY_ORGANIZATION_IDS;
  const organizationIds = value
    .split(',')
    .map(organizationId => organizationId.trim())
    .filter(Boolean);
  if (organizationIds.length === 0) return EMPTY_ORGANIZATION_IDS;
  return new Set(organizationIds);
}

/** The route for an organization the caller already knows. */
export function resolveGitHubEgressRouteForOrganization(
  params: GitHubEgressOrganizationRouteParams
): GitHubEgressRoute {
  if (!params.organizationId) return 'direct';
  return parseGitHubEgressOrganizationIds(params.organizationIds).has(params.organizationId)
    ? 'shared'
    : 'direct';
}

/**
 * The route for an installation whose organization the caller does not know. The mapping reads
 * the trusted installation-to-organization records in `platform_integrations`; a request value
 * never supplies the organization. Only active organization-owned associations count, and an
 * installation shared by several organizations is shared when any of them is enrolled: the same
 * installation makes the same GitHub calls for every owner, so the enrolled owner's IP allow list
 * applies. An unknown, user-owned, inactive or unlisted installation stays direct. An association
 * marked `auth_invalid_at` counts only for an authorized recovery mint, which passes
 * `allowAuthenticationRecovery`.
 */
export function createGitHubEgressInstallationResolver(
  options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}
): {
  forInstallation(params: GitHubEgressInstallationRouteParams): Promise<GitHubEgressRoute>;
  forInstallationResolution(
    params: GitHubEgressInstallationRouteParams
  ): Promise<GitHubEgressInstallationResolution>;
  clear(): void;
} {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? GITHUB_EGRESS_INSTALLATION_CACHE_MAX_ENTRIES;
  // Only a completed lookup is cached. A pending lookup belongs to the request that started it,
  // because an isolate cannot share one request's database I/O with another request. The default
  // and recovery lookups cache under different keys: one excludes auth-invalid associations and
  // the other includes them, so they can differ for the same installation.
  const cache = new Map<string, { expiresAt: number; organizationIds: readonly string[] }>();

  async function lookupOrganizationIds(
    db: GitHubEgressInstallationDb,
    installationId: string,
    allowAuthenticationRecovery: boolean
  ): Promise<readonly string[]> {
    const cacheKey = `${installationId}:${allowAuthenticationRecovery ? 'recovery' : 'active'}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now()) return cached.organizationIds;

    const rows = await db
      .select({ organizationId: platform_integrations.owned_by_organization_id })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, 'github'),
          eq(platform_integrations.integration_type, 'app'),
          eq(platform_integrations.platform_installation_id, installationId),
          eq(platform_integrations.integration_status, 'active'),
          isNotNull(platform_integrations.owned_by_organization_id),
          isNull(platform_integrations.suspended_at),
          allowAuthenticationRecovery ? undefined : isNull(platform_integrations.auth_invalid_at),
          isNull(platform_integrations.github_disconnected_at)
        )
      );

    const organizationIds = [
      ...new Set(rows.flatMap(row => (row.organizationId === null ? [] : [row.organizationId]))),
    ];
    cache.delete(cacheKey);
    cache.set(cacheKey, { expiresAt: now() + ttlMs, organizationIds });
    for (const oldest of cache.keys()) {
      if (cache.size <= maxEntries) break;
      cache.delete(oldest);
    }
    return organizationIds;
  }

  async function resolveInstallation(
    params: GitHubEgressInstallationRouteParams
  ): Promise<GitHubEgressInstallationResolution> {
    if (!params.installationId) return { route: 'direct', organizationId: null };
    const enrolled = parseGitHubEgressOrganizationIds(params.organizationIds);
    if (enrolled.size === 0) return { route: 'direct', organizationId: null };
    const organizationIds = await lookupOrganizationIds(
      params.db,
      params.installationId,
      params.allowAuthenticationRecovery === true
    );
    const organizationId = organizationIds.find(id => enrolled.has(id));
    return organizationId === undefined
      ? { route: 'direct', organizationId: null }
      : { route: 'shared', organizationId };
  }

  return {
    async forInstallation(params) {
      return (await resolveInstallation(params)).route;
    },
    forInstallationResolution: resolveInstallation,
    clear() {
      cache.clear();
    },
  };
}

const sharedInstallationResolver = createGitHubEgressInstallationResolver();

/** The shared installation resolver: one isolate-local cache for every caller. */
export function resolveGitHubEgressRouteForInstallation(
  params: GitHubEgressInstallationRouteParams
): Promise<GitHubEgressRoute> {
  return sharedInstallationResolver.forInstallation(params);
}

/**
 * The shared installation resolution: direct, or shared with the enrolled organization the call
 * acts for. Use it when the caller must name the organization, such as in the egress's
 * `X-Kilo-Org` header.
 */
export function resolveGitHubEgressInstallationRoute(
  params: GitHubEgressInstallationRouteParams
): Promise<GitHubEgressInstallationResolution> {
  return sharedInstallationResolver.forInstallationResolution(params);
}
