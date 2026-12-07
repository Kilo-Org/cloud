import type { WorkerDb } from '@kilocode/db/client';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';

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
  /** Reads the organization associations of the installation. */
  db: GitHubEgressInstallationDb;
};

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
 * never supplies the organization. Only active associations with a live organization owner count, and an
 * installation shared by several organizations is shared when any of them is enrolled: the same
 * installation makes the same GitHub calls for every owner, so the enrolled owner's IP allow list
 * applies. An unknown, user-owned, inactive or unlisted installation stays direct.
 */
export function createGitHubEgressInstallationResolver(
  options: { now?: () => number; ttlMs?: number; maxEntries?: number } = {}
): {
  forInstallation(params: GitHubEgressInstallationRouteParams): Promise<GitHubEgressRoute>;
  clear(): void;
} {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? GITHUB_EGRESS_INSTALLATION_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? GITHUB_EGRESS_INSTALLATION_CACHE_MAX_ENTRIES;
  // Only a completed lookup is cached. A pending lookup belongs to the request that started it,
  // because an isolate cannot share one request's database I/O with another request.
  const cache = new Map<string, { expiresAt: number; organizationIds: readonly string[] }>();

  async function lookupOrganizationIds(
    db: GitHubEgressInstallationDb,
    installationId: string
  ): Promise<readonly string[]> {
    const cached = cache.get(installationId);
    if (cached !== undefined && cached.expiresAt > now()) return cached.organizationIds;

    const rows = await db
      .select({ organizationId: platform_integrations.owned_by_organization_id })
      .from(platform_integrations)
      .innerJoin(
        organizations,
        eq(organizations.id, platform_integrations.owned_by_organization_id)
      )
      .where(
        and(
          eq(platform_integrations.platform, 'github'),
          eq(platform_integrations.integration_type, 'app'),
          eq(platform_integrations.platform_installation_id, installationId),
          eq(platform_integrations.integration_status, 'active'),
          isNull(organizations.deleted_at),
          isNull(platform_integrations.suspended_at),
          isNull(platform_integrations.auth_invalid_at),
          isNull(platform_integrations.github_disconnected_at)
        )
      );

    const organizationIds = [
      ...new Set(rows.flatMap(row => (row.organizationId === null ? [] : [row.organizationId]))),
    ];
    cache.delete(installationId);
    cache.set(installationId, { expiresAt: now() + ttlMs, organizationIds });
    for (const oldest of cache.keys()) {
      if (cache.size <= maxEntries) break;
      cache.delete(oldest);
    }
    return organizationIds;
  }

  return {
    async forInstallation(params) {
      if (!params.installationId) return 'direct';
      const enrolled = parseGitHubEgressOrganizationIds(params.organizationIds);
      if (enrolled.size === 0) return 'direct';
      const organizationIds = await lookupOrganizationIds(params.db, params.installationId);
      return organizationIds.some(organizationId => enrolled.has(organizationId))
        ? 'shared'
        : 'direct';
    },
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
