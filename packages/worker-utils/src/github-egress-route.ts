import type { WorkerDb } from '@kilocode/db/client';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';

/**
 * Where a GitHub call travels. `direct` is the default; an organization with the
 * `github_egress_enabled` admin setting enabled or a legacy allowlist entry selects the shared
 * Kilo egress.
 */
export type GitHubEgressRoute = 'direct' | 'shared';

/** The database capability the route lookup needs. */
export type GitHubEgressRouteDb = Pick<WorkerDb, 'select'>;

/** A route decision stays in one isolate's cache for at most one minute. */
export const GITHUB_EGRESS_ROUTE_CACHE_TTL_MS = 60_000;
/** Each route cache is bounded; the oldest entry goes first. */
export const GITHUB_EGRESS_ROUTE_CACHE_MAX_ENTRIES = 1_000;

export type GitHubEgressOrganizationRouteParams = {
  /** The Kilo organization the call acts for; a missing id stays direct. */
  organizationId: string | null | undefined;
  /** Legacy comma-separated organization ids honored during the rollout; remove with the env. */
  legacyOrganizationIds?: string | null;
  /** Reads the organization's admin setting. */
  db: GitHubEgressRouteDb;
};

export type GitHubEgressInstallationRouteParams = {
  /** The GitHub App installation id; a missing id stays direct. */
  installationId: string | null | undefined;
  /**
   * Includes an association marked `auth_invalid_at`. Only an already-authorized recovery mint
   * sets this; every other lookup excludes such an association. Defaults to false.
   */
  allowAuthenticationRecovery?: boolean;
  /** Legacy comma-separated organization ids honored during the rollout; remove with the env. */
  legacyOrganizationIds?: string | null;
  /** Reads the organization associations of the installation. */
  db: GitHubEgressRouteDb;
};

/**
 * The route for one installation and, on the shared route, the enabled organization the call
 * acts for. The organization is the value a caller sends to the egress for logging and the
 * per-organization limit; `direct` carries none.
 */
export type GitHubEgressInstallationResolution =
  | { readonly route: 'direct'; readonly organizationId: null }
  | { readonly route: 'shared'; readonly organizationId: string };

export type GitHubEgressRouteResolverOptions = {
  /** Defaults to `Date.now`; tests pass a clock. */
  now?: () => number;
  /** Defaults to `GITHUB_EGRESS_ROUTE_CACHE_TTL_MS`. */
  ttlMs?: number;
  /** Defaults to `GITHUB_EGRESS_ROUTE_CACHE_MAX_ENTRIES`. */
  maxEntries?: number;
};

export type GitHubEgressRouteResolver = {
  forOrganization(params: GitHubEgressOrganizationRouteParams): Promise<GitHubEgressRoute>;
  forInstallation(params: GitHubEgressInstallationRouteParams): Promise<GitHubEgressRoute>;
  forInstallationResolution(
    params: GitHubEgressInstallationRouteParams
  ): Promise<GitHubEgressInstallationResolution>;
  clear(): void;
};

/** Force a fresh primary read; the in-isolate cache bounds staleness instead of Hyperdrive. */
const uncachedRead = { readAt: sql<string>`NOW()` };

/** The admin setting on the organization row, evaluated in PostgreSQL. */
const githubEgressEnabled = sql<boolean>`(${organizations.settings}->>'github_egress_enabled') = 'true'`;

const EMPTY_ORGANIZATION_IDS: ReadonlySet<string> = new Set();

/**
 * Reads the legacy `GITHUB_EGRESS_ORG_IDS` value: exact ids separated by commas, with blank
 * entries dropped. There is no wildcard; unknown values never match an organization.
 */
function parseLegacyOrganizationIds(value: string | null | undefined): ReadonlySet<string> {
  if (value === null || value === undefined) return EMPTY_ORGANIZATION_IDS;
  const organizationIds = value
    .split(',')
    .map(organizationId => organizationId.trim().toLowerCase())
    .filter(Boolean);
  return organizationIds.length === 0 ? EMPTY_ORGANIZATION_IDS : new Set(organizationIds);
}

async function queryOrganizationRoute(
  params: GitHubEgressOrganizationRouteParams
): Promise<GitHubEgressRoute> {
  if (!params.organizationId) return 'direct';
  const [row] = await params.db
    .select({ enabled: githubEgressEnabled, ...uncachedRead })
    .from(organizations)
    .where(and(eq(organizations.id, params.organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  return row?.enabled === true ? 'shared' : 'direct';
}

async function queryInstallationRoute(
  params: GitHubEgressInstallationRouteParams,
  legacyOrganizationIds: ReadonlySet<string>
): Promise<GitHubEgressInstallationResolution> {
  if (!params.installationId) return { route: 'direct', organizationId: null };
  const rows = await params.db
    .select({
      organizationId: platform_integrations.owned_by_organization_id,
      enabled: githubEgressEnabled,
      ...uncachedRead,
    })
    .from(platform_integrations)
    .innerJoin(organizations, eq(organizations.id, platform_integrations.owned_by_organization_id))
    .where(
      and(
        eq(platform_integrations.platform, 'github'),
        eq(platform_integrations.integration_type, 'app'),
        eq(platform_integrations.platform_installation_id, params.installationId),
        eq(platform_integrations.integration_status, 'active'),
        isNull(organizations.deleted_at),
        isNull(platform_integrations.suspended_at),
        params.allowAuthenticationRecovery === true
          ? undefined
          : isNull(platform_integrations.auth_invalid_at),
        isNull(platform_integrations.github_disconnected_at)
      )
    )
    .orderBy(asc(platform_integrations.owned_by_organization_id));

  const organizationId =
    rows.find(
      row =>
        row.organizationId !== null &&
        (row.enabled === true || legacyOrganizationIds.has(row.organizationId.toLowerCase()))
    )?.organizationId ?? null;
  return organizationId === null
    ? { route: 'direct', organizationId: null }
    : { route: 'shared', organizationId };
}

type CachedRoute<T> = { readonly expiresAt: number; readonly value: T };

function cachedValue<T>(cache: Map<string, CachedRoute<T>>, key: string, now: number): T | null {
  const cached = cache.get(key);
  if (cached === undefined) return null;
  if (cached.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  return cached.value;
}

function cacheValue<T>(
  cache: Map<string, CachedRoute<T>>,
  key: string,
  value: T,
  expiresAt: number,
  maxEntries: number
): void {
  cache.delete(key);
  cache.set(key, { expiresAt, value });
  for (const oldest of cache.keys()) {
    if (cache.size <= maxEntries) break;
    cache.delete(oldest);
  }
}

/** Creates an isolate-local route cache. A successful decision lives for at most `ttlMs`. */
export function createGitHubEgressRouteResolver(
  options: GitHubEgressRouteResolverOptions = {}
): GitHubEgressRouteResolver {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? GITHUB_EGRESS_ROUTE_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? GITHUB_EGRESS_ROUTE_CACHE_MAX_ENTRIES;
  const organizationRoutes = new Map<string, CachedRoute<GitHubEgressRoute>>();
  const installationRoutes = new Map<string, CachedRoute<GitHubEgressInstallationResolution>>();

  async function forOrganization(
    params: GitHubEgressOrganizationRouteParams
  ): Promise<GitHubEgressRoute> {
    if (!params.organizationId) return 'direct';
    const normalizedOrganizationId = params.organizationId.toLowerCase();
    if (parseLegacyOrganizationIds(params.legacyOrganizationIds).has(normalizedOrganizationId)) {
      return 'shared';
    }
    const cached = cachedValue(organizationRoutes, normalizedOrganizationId, now());
    if (cached !== null) return cached;
    const route = await queryOrganizationRoute(params);
    cacheValue(organizationRoutes, normalizedOrganizationId, route, now() + ttlMs, maxEntries);
    return route;
  }

  async function forInstallationResolution(
    params: GitHubEgressInstallationRouteParams
  ): Promise<GitHubEgressInstallationResolution> {
    if (!params.installationId) return { route: 'direct', organizationId: null };
    const legacyOrganizationIds = parseLegacyOrganizationIds(params.legacyOrganizationIds);
    const key = `${params.allowAuthenticationRecovery === true ? 'recovery' : 'active'}:${params.installationId}:${JSON.stringify([...legacyOrganizationIds].sort())}`;
    const cached = cachedValue(installationRoutes, key, now());
    if (cached !== null) return cached;
    const resolution = await queryInstallationRoute(params, legacyOrganizationIds);
    cacheValue(installationRoutes, key, resolution, now() + ttlMs, maxEntries);
    return resolution;
  }

  async function forInstallation(
    params: GitHubEgressInstallationRouteParams
  ): Promise<GitHubEgressRoute> {
    return (await forInstallationResolution(params)).route;
  }

  return {
    forOrganization,
    forInstallation,
    forInstallationResolution,
    clear() {
      organizationRoutes.clear();
      installationRoutes.clear();
    },
  };
}

const sharedResolver = createGitHubEgressRouteResolver();

/** The route for an organization the caller already knows. */
export async function resolveGitHubEgressRouteForOrganization(
  params: GitHubEgressOrganizationRouteParams
): Promise<GitHubEgressRoute> {
  return sharedResolver.forOrganization(params);
}

/**
 * The route for an installation whose organization the caller does not know. The mapping reads
 * the trusted installation-to-organization records in `platform_integrations`; a request value
 * never supplies the organization. Only active associations with a live organization owner and
 * the admin setting enabled, or a legacy allowlist entry, count. An installation shared by
 * several organizations is shared when any owner qualifies and uses the lowest qualifying owner
 * id, so repeated calls select the same organization. An unknown, user-owned, inactive or
 * disabled installation stays direct. An association marked `auth_invalid_at` counts only for an
 * authorized recovery mint, which passes `allowAuthenticationRecovery`.
 */
export async function resolveGitHubEgressInstallationRoute(
  params: GitHubEgressInstallationRouteParams
): Promise<GitHubEgressInstallationResolution> {
  return sharedResolver.forInstallationResolution(params);
}

/** The route for an installation whose organization the caller does not know. */
export async function resolveGitHubEgressRouteForInstallation(
  params: GitHubEgressInstallationRouteParams
): Promise<GitHubEgressRoute> {
  return sharedResolver.forInstallation(params);
}

/** Clears the shared isolate-local route cache in tests. */
export function clearGitHubEgressRouteCacheForTest(): void {
  sharedResolver.clear();
}
