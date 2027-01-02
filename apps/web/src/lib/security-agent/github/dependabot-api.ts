/**
 * Security Reviews - Dependabot API
 *
 * Fetch and manage Dependabot alerts from GitHub API.
 */

import type { Octokit } from '@octokit/rest';
import pLimit from 'p-limit';
import { isGitHubRateLimitPhrase } from '@kilocode/worker-utils';
import {
  generateGitHubInstallationToken,
  generateGitHubRepositoryInstallationToken,
  type GitHubAppType,
} from '@/lib/integrations/platforms/github/adapter';
import { createGitHubOctokit } from '@/lib/integrations/platforms/github/octokit';
import { assertGitHubInstallationRuntimeAuthorized } from '@/lib/integrations/github/runtime-authorization';
import type {
  DependabotAlertRaw,
  DependabotAlertsAvailability,
  DependabotAlertState,
} from '../core/types';
import type { DismissReason } from '../core/schemas';
import {
  errorExceptInTest,
  sentryLogger,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import { truncateDismissComment } from '@kilocode/app-shared/security-agent';

const log = sentryLogger('security-agent:dependabot-api', 'info');
const warn = sentryLogger('security-agent:dependabot-api', 'warning');

/**
 * Dependabot alert from GitHub API
 * This is the raw response type from the API
 */
type GitHubDependabotAlert = {
  number: number;
  state: string;
  dependency: {
    package: {
      ecosystem: string;
      name: string;
    };
    manifest_path: string;
    scope: string;
  };
  security_advisory: {
    ghsa_id: string;
    cve_id: string | null;
    summary: string;
    description: string;
    severity: string;
    cvss?: {
      score: number;
      vector_string: string;
    };
    cwes?: Array<{
      cwe_id: string;
      name: string;
    }>;
  };
  security_vulnerability: {
    vulnerable_version_range: string;
    first_patched_version?: {
      identifier: string;
    };
  };
  created_at: string;
  updated_at: string;
  fixed_at: string | null;
  dismissed_at: string | null;
  dismissed_by?: {
    login: string;
  } | null;
  dismissed_reason?: string | null;
  dismissed_comment?: string | null;
  auto_dismissed_at?: string | null;
  html_url: string;
  url: string;
};

/**
 * Convert GitHub API response to our internal type
 */
function toInternalAlert(alert: GitHubDependabotAlert): DependabotAlertRaw {
  return {
    number: alert.number,
    state: alert.state as DependabotAlertState,
    dependency: {
      package: {
        ecosystem: alert.dependency.package.ecosystem,
        name: alert.dependency.package.name,
      },
      manifest_path: alert.dependency.manifest_path,
      scope: alert.dependency.scope as 'development' | 'runtime',
    },
    security_advisory: {
      ghsa_id: alert.security_advisory.ghsa_id,
      cve_id: alert.security_advisory.cve_id,
      summary: alert.security_advisory.summary,
      description: alert.security_advisory.description,
      severity: alert.security_advisory
        .severity as DependabotAlertRaw['security_advisory']['severity'],
      cvss: alert.security_advisory.cvss,
      cwes: alert.security_advisory.cwes,
    },
    security_vulnerability: {
      vulnerable_version_range: alert.security_vulnerability.vulnerable_version_range,
      first_patched_version: alert.security_vulnerability.first_patched_version,
    },
    created_at: alert.created_at,
    updated_at: alert.updated_at,
    fixed_at: alert.fixed_at,
    dismissed_at: alert.dismissed_at,
    dismissed_by: alert.dismissed_by,
    dismissed_reason: alert.dismissed_reason,
    dismissed_comment: alert.dismissed_comment,
    auto_dismissed_at: alert.auto_dismissed_at,
    html_url: alert.html_url,
    url: alert.url,
  };
}

export type FetchAlertsResult =
  | { status: 'success'; alerts: DependabotAlertRaw[] }
  | { status: 'repo_not_found' }
  | { status: 'alerts_disabled' }
  | { status: 'access_blocked' }
  | { status: 'auth_invalid' };

type FetchAlertsSkipStatus = Exclude<FetchAlertsResult, { status: 'success' }>['status'];

export type RepositoryDependabotAlertsAvailability = {
  id: number;
  status: DependabotAlertsAvailability;
};

// Permanent repo-level settings — safe to skip without blocking freshness.
const DEPENDABOT_DISABLED_HINTS = [
  'dependabot alerts are disabled',
  'dependabot alerts are not available',
  'archived repositories',
  'archived repository',
] as const;

// The repo exists but our app can't read it — should block freshness
// advancement so the owner doesn't look fully synced.
const ACCESS_BLOCKED_HINTS = ['repository access blocked'] as const;

const DEPENDABOT_AVAILABILITY_CACHE_TTL_MS = 30 * 60_000;
// A non-definitive probe answer can turn definitive once a transient provider condition
// clears, so it is retried far sooner than a definitive answer. It is still cached for
// that short window so one repository-list read cannot repeat the same outbound request
// on the very next read. Permanent access-blocked denials are the exception: they are
// cached as unknown for the normal availability TTL to avoid repeating denied requests.
const DEPENDABOT_AVAILABILITY_UNKNOWN_RETRY_TTL_MS = 2 * 60_000;
const DEPENDABOT_AVAILABILITY_CACHE_MAX_ENTRIES = 10_000;
// Mobile control-plane procedures time out after 10 s. Probing stops starting new
// GitHub requests after this budget so large installations still get a response.
const DEPENDABOT_AVAILABILITY_CHECK_BUDGET_MS = 5_000;
const dependabotAvailabilityCache = new Map<
  string,
  { status: DependabotAlertsAvailability; expiresAtMs: number }
>();
type DependabotAvailabilityProbeResult = {
  status: DependabotAlertsAvailability;
  ttlMs: number;
};
const dependabotAvailabilityInFlight = new Map<
  string,
  Promise<DependabotAvailabilityProbeResult>
>();

const DEPENDABOT_DISMISS_TOKEN_CACHE_TTL_MS = 5 * 60_000;
const DEPENDABOT_DISMISS_TOKEN_CACHE_MAX_ENTRIES = 1_000;
const DEPENDABOT_DISMISS_TOKEN_EXPIRY_SAFETY_BUFFER_MS = 60_000;
const dependabotDismissClientCache = new Map<string, { octokit: Octokit; expiresAtMs: number }>();
type DependabotDismissClientInFlight = {
  promise: Promise<Octokit>;
  state: { invalidated: boolean };
};
const dependabotDismissClientInFlight = new Map<string, DependabotDismissClientInFlight>();

function normalizeErrorMessage(message?: string): string {
  return (message ?? '').toLowerCase();
}

function matchesAnyHint(message: string | undefined, hints: readonly string[]): boolean {
  const normalized = normalizeErrorMessage(message);
  return hints.some(hint => normalized.includes(hint));
}

type DependabotErrorHeaders = Record<string, unknown> | Headers | undefined;

function getErrorResponseHeaders(error: unknown): DependabotErrorHeaders {
  const candidate = error as {
    response?: { headers?: unknown };
    headers?: unknown;
  };
  const headers = candidate?.response?.headers ?? candidate?.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  return headers as DependabotErrorHeaders;
}

function getHeaderValue(headers: DependabotErrorHeaders, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  const value = entry?.[1];
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value) && value.length > 0) return String(value[0]);
  return undefined;
}

function hasRateLimitHeaders(headers: DependabotErrorHeaders): boolean {
  const remaining = getHeaderValue(headers, 'x-ratelimit-remaining')?.trim();
  if (remaining) {
    const parsedRemaining = Number(remaining);
    if (Number.isFinite(parsedRemaining) && parsedRemaining <= 0) return true;
  }
  const retryAfter = getHeaderValue(headers, 'retry-after')?.trim();
  return Boolean(retryAfter);
}

function classifyKnownFetchAlertsError(
  httpStatus: number | undefined,
  message: string | undefined
): FetchAlertsSkipStatus | null {
  if (httpStatus === 401) {
    return 'auth_invalid';
  }

  if (httpStatus === 404) {
    return 'repo_not_found';
  }

  // 451 "Unavailable for Legal Reasons" — repo is blocked and won't recover
  // on its own.  Treat the same as access_blocked so freshness doesn't advance
  // while the repo's data is unreadable.
  if (httpStatus === 451) {
    return 'access_blocked';
  }

  if (httpStatus === 403 || httpStatus === 422) {
    if (matchesAnyHint(message, ACCESS_BLOCKED_HINTS)) {
      return 'access_blocked';
    }
    if (matchesAnyHint(message, DEPENDABOT_DISABLED_HINTS)) {
      return 'alerts_disabled';
    }
  }

  return null;
}

export function classifyFetchAlertsError(
  httpStatus?: number,
  message?: string
): FetchAlertsSkipStatus | null {
  const known = classifyKnownFetchAlertsError(httpStatus, message);
  if (known !== null) return known;
  if (httpStatus === 403 && !isGitHubRateLimitPhrase(message ?? '')) {
    return 'access_blocked';
  }
  return null;
}

function classifyDependabotError(
  httpStatus: number | undefined,
  message: string | undefined,
  headers: DependabotErrorHeaders
): FetchAlertsSkipStatus | null {
  const known = classifyKnownFetchAlertsError(httpStatus, message);
  if (known !== null) return known;
  if (
    httpStatus === 403 &&
    !isGitHubRateLimitPhrase(message ?? '') &&
    !hasRateLimitHeaders(headers)
  ) {
    return 'access_blocked';
  }
  return null;
}

/**
 * Checks whether GitHub's Dependabot alerts API is available for each repository.
 * A successful request is enough to prove alerts are enabled, even when no alerts exist.
 * Ambiguous permission, authentication, and transient failures remain unknown so the UI
 * never labels a repository as disabled without a definitive GitHub response.
 * Repositories not checked within the probing budget also remain unknown. Probes already
 * in flight still populate the cache, so later calls cover more repositories. A
 * non-definitive outcome is cached briefly and retried after that short TTL, so a
 * transient provider condition does not pin the repository to an unknown answer for the
 * full cache window. Permanent access-blocked denials are the exception: they are cached
 * as unknown for the normal availability TTL because they are stable repository-level
 * settings and should not be re-probed every few minutes. A cached non-definitive outcome
 * is never reported as disabled.
 */
export async function checkDependabotAlertsAvailability(
  installationId: string,
  appType: GitHubAppType,
  repositories: ReadonlyArray<{ id: number; fullName: string }>,
  expectedIntegrationId?: string
): Promise<RepositoryDependabotAlertsAvailability[]> {
  if (repositories.length === 0) return [];

  const now = Date.now();
  const cachedResults = new Map<number, DependabotAlertsAvailability>();
  const repositoriesToCheck = repositories.filter(repository => {
    const cacheKey = dependabotAvailabilityCacheKey(installationId, appType, repository.fullName);
    if (!cacheKey) return true;
    const cachedStatus = getCachedDependabotAvailability(cacheKey, now);
    if (cachedStatus === undefined) return true;
    cachedResults.set(repository.id, cachedStatus);
    return false;
  });

  if (repositoriesToCheck.length === 0) {
    return repositories.map(repository => ({
      id: repository.id,
      status: cachedResults.get(repository.id) ?? 'unknown',
    }));
  }

  let token: string;
  try {
    token = (await generateGitHubInstallationToken(installationId, appType, expectedIntegrationId))
      .token;
  } catch {
    warnExceptInTest('Unable to authenticate while checking Dependabot alerts availability');
    return repositories.map(repository => ({
      id: repository.id,
      status: cachedResults.get(repository.id) ?? 'unknown',
    }));
  }

  const octokit = createGitHubOctokit({ auth: token });
  const limit = pLimit(5);
  const checkedResultsById = new Map<number, DependabotAlertsAvailability>();
  const probes = Promise.all(
    repositoriesToCheck.map(repository =>
      limit(async () => {
        let status: DependabotAlertsAvailability;
        try {
          status = await checkRepositoryDependabotAlertsAvailability({
            installationId,
            appType,
            repositoryFullName: repository.fullName,
            octokit,
          });
        } catch {
          status = 'unknown';
        }
        checkedResultsById.set(repository.id, status);
      })
    )
  );
  const budgetExpired = Promise.withResolvers<void>();
  const budgetTimer = setTimeout(budgetExpired.resolve, DEPENDABOT_AVAILABILITY_CHECK_BUDGET_MS);
  await Promise.race([probes, budgetExpired.promise]);
  clearTimeout(budgetTimer);
  limit.clearQueue();

  const results = repositories.map(repository => ({
    id: repository.id,
    status: cachedResults.get(repository.id) ?? checkedResultsById.get(repository.id) ?? 'unknown',
  }));

  const unknownCount = results.filter(result => result.status === 'unknown').length;
  if (unknownCount > 0) {
    warnExceptInTest('Unable to determine Dependabot alerts availability for some repositories', {
      repositoryCount: unknownCount,
    });
  }

  return results;
}

async function checkRepositoryDependabotAlertsAvailability(input: {
  installationId: string;
  appType: GitHubAppType;
  repositoryFullName: string;
  octokit: Octokit;
}): Promise<DependabotAlertsAvailability> {
  const cacheKey = dependabotAvailabilityCacheKey(
    input.installationId,
    input.appType,
    input.repositoryFullName
  );
  if (!cacheKey) return 'unknown';
  const inFlight = dependabotAvailabilityInFlight.get(cacheKey);
  if (inFlight) return (await inFlight).status;

  const promise = fetchRepositoryDependabotAlertsAvailability(
    input.repositoryFullName,
    input.octokit
  );
  dependabotAvailabilityInFlight.set(cacheKey, promise);

  try {
    const result = await promise;
    setCachedDependabotAvailability(cacheKey, result.status, Date.now(), result.ttlMs);
    return result.status;
  } finally {
    dependabotAvailabilityInFlight.delete(cacheKey);
  }
}

async function fetchRepositoryDependabotAlertsAvailability(
  repositoryFullName: string,
  octokit: Octokit
): Promise<DependabotAvailabilityProbeResult> {
  const [owner, repo, ...extraParts] = repositoryFullName.split('/');
  if (!owner || !repo || extraParts.length > 0) {
    return { status: 'unknown', ttlMs: DEPENDABOT_AVAILABILITY_UNKNOWN_RETRY_TTL_MS };
  }

  try {
    await octokit.rest.dependabot.listAlertsForRepo({
      owner,
      repo,
      state: 'open',
      per_page: 1,
    });
    return { status: 'enabled', ttlMs: DEPENDABOT_AVAILABILITY_CACHE_TTL_MS };
  } catch (error) {
    const httpStatus = (error as { status?: number }).status;
    const message = (error as { message?: string }).message;
    const skipStatus = classifyDependabotError(httpStatus, message, getErrorResponseHeaders(error));
    if (skipStatus === 'alerts_disabled') {
      return { status: 'disabled', ttlMs: DEPENDABOT_AVAILABILITY_CACHE_TTL_MS };
    }
    if (skipStatus === 'access_blocked') {
      return { status: 'unknown', ttlMs: DEPENDABOT_AVAILABILITY_CACHE_TTL_MS };
    }
    return { status: 'unknown', ttlMs: DEPENDABOT_AVAILABILITY_UNKNOWN_RETRY_TTL_MS };
  }
}

function dependabotAvailabilityCacheKey(
  installationId: string,
  appType: GitHubAppType,
  repositoryFullName: unknown
): string | null {
  if (typeof repositoryFullName !== 'string') return null;
  const normalizedRepositoryFullName = repositoryFullName.trim().toLowerCase();
  if (!normalizedRepositoryFullName) return null;
  return JSON.stringify([
    installationId.trim().toLowerCase(),
    appType,
    normalizedRepositoryFullName,
  ]);
}

function getCachedDependabotAvailability(
  key: string,
  now: number
): DependabotAlertsAvailability | undefined {
  const cached = dependabotAvailabilityCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAtMs <= now) {
    dependabotAvailabilityCache.delete(key);
    return undefined;
  }
  return cached.status;
}

function setCachedDependabotAvailability(
  key: string,
  status: DependabotAlertsAvailability,
  now: number,
  ttlMs: number
): void {
  dependabotAvailabilityCache.delete(key);
  dependabotAvailabilityCache.set(key, {
    status,
    expiresAtMs: now + ttlMs,
  });

  while (dependabotAvailabilityCache.size > DEPENDABOT_AVAILABILITY_CACHE_MAX_ENTRIES) {
    const oldestKey = dependabotAvailabilityCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    dependabotAvailabilityCache.delete(oldestKey);
  }
}

type DependabotDismissClient = { octokit: Octokit; fromCache: boolean };

function dependabotDismissClientCacheKey(installationId: string, repositoryId?: number): string {
  const normalizedInstallationId = installationId.trim().toLowerCase();
  return repositoryId === undefined
    ? `installation:${normalizedInstallationId}`
    : `installation:${normalizedInstallationId}:repository:${repositoryId}`;
}

function dependabotDismissTokenExpiresAtMs(expiresAt: string | null | undefined): number {
  const ttlExpiresAtMs = Date.now() + DEPENDABOT_DISMISS_TOKEN_CACHE_TTL_MS;
  if (!expiresAt) return ttlExpiresAtMs;
  const tokenExpiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(tokenExpiresAtMs)) return ttlExpiresAtMs;
  return Math.min(
    ttlExpiresAtMs,
    tokenExpiresAtMs - DEPENDABOT_DISMISS_TOKEN_EXPIRY_SAFETY_BUFFER_MS
  );
}

function setCachedDependabotDismissClient(
  key: string,
  client: { octokit: Octokit; expiresAtMs: number }
): void {
  dependabotDismissClientCache.delete(key);
  dependabotDismissClientCache.set(key, client);

  while (dependabotDismissClientCache.size > DEPENDABOT_DISMISS_TOKEN_CACHE_MAX_ENTRIES) {
    const oldestKey = dependabotDismissClientCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    dependabotDismissClientCache.delete(oldestKey);
  }
}

async function assertDependabotDismissRuntimeAuthorized(installationId: string): Promise<void> {
  await assertGitHubInstallationRuntimeAuthorized(installationId, 'standard');
}

async function getOrMintDependabotDismissClient(
  installationId: string,
  repositoryId?: number
): Promise<DependabotDismissClient> {
  const key = dependabotDismissClientCacheKey(installationId, repositoryId);
  for (;;) {
    const now = Date.now();
    const cached = dependabotDismissClientCache.get(key);
    if (cached) {
      if (cached.expiresAtMs > now) {
        try {
          await assertDependabotDismissRuntimeAuthorized(installationId);
        } catch (error) {
          if (dependabotDismissClientCache.get(key) === cached) {
            dependabotDismissClientCache.delete(key);
          }
          throw error;
        }
        // The cached entry can be revoked while authorization is being checked.
        if (dependabotDismissClientCache.get(key) === cached) {
          dependabotDismissClientCache.delete(key);
          dependabotDismissClientCache.set(key, cached);
          return { octokit: cached.octokit, fromCache: true };
        }
        continue;
      }
      dependabotDismissClientCache.delete(key);
    }

    const inFlight = dependabotDismissClientInFlight.get(key);
    if (inFlight) {
      const octokit = await inFlight.promise;
      try {
        await assertDependabotDismissRuntimeAuthorized(installationId);
      } catch (error) {
        if (dependabotDismissClientCache.get(key)?.octokit === octokit) {
          dependabotDismissClientCache.delete(key);
        }
        throw error;
      }
      return { octokit, fromCache: false };
    }

    const state = { invalidated: false };
    const minted = (async (): Promise<Octokit> => {
      const tokenData =
        repositoryId === undefined
          ? await generateGitHubInstallationToken(installationId)
          : await generateGitHubRepositoryInstallationToken(installationId, repositoryId);
      const octokit = createGitHubOctokit({ auth: tokenData.token });
      const expiresAtMs = dependabotDismissTokenExpiresAtMs(tokenData.expires_at);
      if (!state.invalidated && expiresAtMs > Date.now()) {
        setCachedDependabotDismissClient(key, { octokit, expiresAtMs });
      }
      return octokit;
    })();
    const entry: DependabotDismissClientInFlight = { promise: minted, state };
    dependabotDismissClientInFlight.set(key, entry);
    const clearInFlight = () => {
      if (dependabotDismissClientInFlight.get(key) === entry) {
        dependabotDismissClientInFlight.delete(key);
      }
    };
    minted.then(clearInFlight, clearInFlight);
    return { octokit: await minted, fromCache: false };
  }
}

function invalidateMatchingDependabotDismissClients(matches: (key: string) => boolean): void {
  for (const key of dependabotDismissClientCache.keys()) {
    if (matches(key)) dependabotDismissClientCache.delete(key);
  }
  for (const [key, entry] of dependabotDismissClientInFlight) {
    if (!matches(key)) continue;
    entry.state.invalidated = true;
    dependabotDismissClientInFlight.delete(key);
  }
}

/**
 * Clear cached Dependabot dismissal clients so the next dismissal mints a fresh token.
 * Pass an installation ID to clear that installation (every repository-scoped client
 * when no repository is given), or no ID to clear every installation.
 */
export function invalidateDependabotDismissTokenCache(
  installationId?: string,
  repositoryId?: number
): void {
  if (installationId === undefined) {
    invalidateMatchingDependabotDismissClients(() => true);
    return;
  }
  const installationKey = dependabotDismissClientCacheKey(installationId);
  if (repositoryId !== undefined) {
    const key = dependabotDismissClientCacheKey(installationId, repositoryId);
    invalidateMatchingDependabotDismissClients(candidate => candidate === key);
    return;
  }
  const repositoryPrefix = `${installationKey}:`;
  invalidateMatchingDependabotDismissClients(
    candidate => candidate === installationKey || candidate.startsWith(repositoryPrefix)
  );
}

function invalidateDependabotDismissClientIfCurrent(
  installationId: string,
  repositoryId: number | undefined,
  failedOctokit: Octokit
): void {
  const key = dependabotDismissClientCacheKey(installationId, repositoryId);
  const cached = dependabotDismissClientCache.get(key);
  if (cached?.octokit !== failedOctokit) return;
  dependabotDismissClientCache.delete(key);
  const inFlight = dependabotDismissClientInFlight.get(key);
  if (inFlight) {
    inFlight.state.invalidated = true;
    dependabotDismissClientInFlight.delete(key);
  }
}

async function withDependabotDismissClient(
  installationId: string,
  repositoryId: number | undefined,
  action: (octokit: Octokit) => Promise<unknown>
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = await getOrMintDependabotDismissClient(installationId, repositoryId);
    try {
      await action(client.octokit);
      return;
    } catch (error) {
      const isRetryable =
        attempt === 0 && client.fromCache && (error as { status?: number }).status === 401;
      if (!isRetryable) throw error;
      invalidateDependabotDismissClientIfCurrent(installationId, repositoryId, client.octokit);
    }
  }
}

/**
 * Fetch ALL Dependabot alerts for a repository (including fixed/dismissed)
 * This is used for full sync to capture complete history.
 * Uses Octokit's paginate helper for cursor-based pagination (GitHub Dependabot API
 * does not support page-based pagination).
 */
export async function fetchAllDependabotAlerts(
  installationId: string,
  owner: string,
  repo: string
): Promise<FetchAlertsResult> {
  log(`Fetching alerts for ${owner}/${repo}`, { installationId });

  const apiStartTime = performance.now();
  const tokenData = await generateGitHubInstallationToken(installationId);
  const octokit = createGitHubOctokit({ auth: tokenData.token });

  try {
    // Use Octokit's paginate helper which handles cursor-based pagination automatically
    // The Dependabot API does not support the `page` parameter
    const data = await octokit.paginate(
      octokit.rest.dependabot.listAlertsForRepo,
      {
        owner,
        repo,
        per_page: 100,
        // No state filter - get all alerts including fixed/dismissed
      },
      response => {
        const remaining = response.headers['x-ratelimit-remaining'];
        const limit = response.headers['x-ratelimit-limit'];
        if (remaining !== undefined && Number(remaining) < 100) {
          warn(`GitHub API rate limit low: ${remaining}/${limit} remaining`, {
            repo: `${owner}/${repo}`,
          });
        }
        return response.data;
      }
    );

    const apiDurationMs = Math.round(performance.now() - apiStartTime);
    const alerts = data.map(alert => toInternalAlert(alert as unknown as GitHubDependabotAlert));

    log(`Alerts fetched for ${owner}/${repo}`, {
      alertCount: alerts.length,
      durationMs: apiDurationMs,
    });

    return { status: 'success', alerts };
  } catch (error) {
    const apiDurationMs = Math.round(performance.now() - apiStartTime);
    const httpStatus = (error as { status?: number }).status;
    const message = (error as { message?: string }).message;
    const skipStatus = classifyDependabotError(httpStatus, message, getErrorResponseHeaders(error));

    if (skipStatus === 'auth_invalid') {
      warnExceptInTest(`GitHub App installation auth invalid for ${owner}/${repo}, skipping`, {
        status: httpStatus,
        message,
      });
      return { status: 'auth_invalid' };
    }

    if (skipStatus === 'alerts_disabled') {
      warn(`Dependabot alerts are disabled for ${owner}/${repo}, skipping`, {
        status: httpStatus,
        message,
      });
      return { status: 'alerts_disabled' };
    }

    if (skipStatus === 'access_blocked') {
      warn(`Repository ${owner}/${repo} access blocked, cannot sync`, {
        status: httpStatus,
        message,
      });
      return { status: 'access_blocked' };
    }

    if (skipStatus === 'repo_not_found') {
      warn(
        `Repository ${owner}/${repo} not found (may have been deleted or transferred), skipping`
      );
      return { status: 'repo_not_found' };
    }

    errorExceptInTest(`Error fetching alerts for ${owner}/${repo}`, {
      status: httpStatus,
      message,
      durationMs: apiDurationMs,
    });
    throw error;
  }
}

/**
 * Fetch only open Dependabot alerts for a repository
 * This is used for quick checks of current vulnerabilities.
 * Uses Octokit's paginate helper for cursor-based pagination.
 */
export async function fetchOpenDependabotAlerts(
  installationId: string,
  owner: string,
  repo: string
): Promise<FetchAlertsResult> {
  const tokenData = await generateGitHubInstallationToken(installationId);
  const octokit = createGitHubOctokit({ auth: tokenData.token });

  try {
    const data = await octokit.paginate(octokit.rest.dependabot.listAlertsForRepo, {
      owner,
      repo,
      state: 'open',
      per_page: 100,
    });

    return {
      status: 'success',
      alerts: data.map(alert => toInternalAlert(alert as unknown as GitHubDependabotAlert)),
    };
  } catch (error) {
    const httpStatus = (error as { status?: number }).status;
    const message = (error as { message?: string }).message;
    const skipStatus = classifyDependabotError(httpStatus, message, getErrorResponseHeaders(error));

    if (skipStatus === 'auth_invalid') {
      warnExceptInTest(`GitHub App installation auth invalid for ${owner}/${repo}, skipping`, {
        status: httpStatus,
        message,
      });
      return { status: 'auth_invalid' };
    }

    if (skipStatus) {
      return { status: skipStatus };
    }

    throw error;
  }
}

/**
 * Fetch a single Dependabot alert by number
 */
export async function fetchDependabotAlert(
  installationId: string,
  owner: string,
  repo: string,
  alertNumber: number
): Promise<DependabotAlertRaw | null> {
  const tokenData = await generateGitHubInstallationToken(installationId);
  const octokit = createGitHubOctokit({ auth: tokenData.token });

  try {
    const { data } = await octokit.rest.dependabot.getAlert({
      owner,
      repo,
      alert_number: alertNumber,
    });

    return toInternalAlert(data as unknown as GitHubDependabotAlert);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 401) {
      warnExceptInTest(`GitHub App installation auth invalid for ${owner}/${repo}, skipping`, {
        status,
      });
      return null;
    }

    if (status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Dismiss a Dependabot alert
 * Uses octokit.rest.dependabot.updateAlert() with state: 'dismissed'
 */
export async function dismissDependabotAlert(
  installationId: string,
  owner: string,
  repo: string,
  alertNumber: number,
  dismissedReason: DismissReason,
  dismissedComment?: string
): Promise<void> {
  const truncatedComment =
    dismissedComment === undefined ? undefined : truncateDismissComment(dismissedComment);

  await withDependabotDismissClient(installationId, undefined, octokit =>
    octokit.rest.dependabot.updateAlert({
      owner,
      repo,
      alert_number: alertNumber,
      state: 'dismissed',
      dismissed_reason: dismissedReason,
      dismissed_comment: truncatedComment,
    })
  );
}

/**
 * Dismiss a Dependabot alert of a repository identified by its immutable GitHub ID, with a
 * token restricted to that repository, so a reused or stale name never selects another one.
 */
export async function dismissDependabotAlertByRepositoryId(
  installationId: string,
  repositoryId: number,
  alertNumber: number,
  dismissedReason: DismissReason,
  dismissedComment?: string
): Promise<void> {
  const truncatedComment =
    dismissedComment === undefined ? undefined : truncateDismissComment(dismissedComment);

  await withDependabotDismissClient(installationId, repositoryId, octokit =>
    octokit.request('PATCH /repositories/{repository_id}/dependabot/alerts/{alert_number}', {
      repository_id: repositoryId,
      alert_number: alertNumber,
      state: 'dismissed',
      dismissed_reason: dismissedReason,
      dismissed_comment: truncatedComment,
    })
  );
}

/**
 * Check if Dependabot is enabled for a repository
 * Returns true if we can successfully fetch alerts (even if empty)
 */
export async function isDependabotEnabled(
  installationId: string,
  owner: string,
  repo: string
): Promise<boolean> {
  const tokenData = await generateGitHubInstallationToken(installationId);
  const octokit = createGitHubOctokit({ auth: tokenData.token });

  try {
    await octokit.rest.dependabot.listAlertsForRepo({
      owner,
      repo,
      per_page: 1,
    });
    return true;
  } catch (error) {
    // 401 means the GitHub App installation needs reauthorization.
    // 403 or 404 typically means Dependabot is not enabled or no access.
    const status = (error as { status?: number }).status;
    if (status === 401) {
      warnExceptInTest(`GitHub App installation auth invalid for ${owner}/${repo}, skipping`, {
        status,
      });
      return false;
    }
    if (status === 403 || status === 404) {
      return false;
    }
    throw error;
  }
}
