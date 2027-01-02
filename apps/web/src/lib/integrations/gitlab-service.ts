import 'server-only';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { retryStaleCredentialSeal, StaleCredentialSealError } from '@/lib/gcp/kms-envelope';
import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  agent_configs,
  platform_access_token_credentials,
  platform_integrations,
  platform_oauth_credentials,
} from '@kilocode/db/schema';
import { fenceInstallationWorkGrants } from '@kilocode/db/unattended-work-grants';
import { eq, and, isNull, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  buildGitLabBotTokenGroupPlanMessage,
  buildGitLabBotTokenMaintainerRoleMessage,
} from '@kilocode/app-shared/code-review';
import {
  GITLAB_PROJECT_NOT_IN_CACHE_MESSAGE,
  matchCachedGitLabProject,
} from '@/lib/integrations/platforms/gitlab/project-scope';
import {
  requireNumericPlatformRepositories,
  shouldSyncProviderRepositories,
  type Owner,
  type PlatformRepository,
} from '@/lib/integrations/core/types';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import { updateRepositoriesForIntegration } from '@/lib/integrations/db/platform-integrations';
import { ownerCondition } from '@/lib/integrations/db/predicates';
import {
  lockAgentConfigForOwner,
  resetCodeReviewConfigForOwner,
  gitLabReviewProjectSelected,
  type AgentConfigOwner,
} from '@/lib/agent-config/db/agent-configs';
import { configAllowsGitLabProject } from '@/lib/code-reviews/core/repository-selection';
import {
  enrollGitLabForgeGrant,
  gitLabForgeBearer,
  retireGitLabForgeGrantMetadata,
  type GitLabForgeGrantBearer,
  type GitLabForgeGrantCreate,
  type GitLabForgeGrantEnrollment,
  type GitLabForgeGrantEnrollmentOptions,
  type SkippedGitLabRepository,
} from '@/lib/integrations/platforms/gitlab/forge-grant';
import { hasForgeGrantMetadataKey } from '@/lib/integrations/platforms/git-forge-grants';
import {
  parseGitLabWebhookMetadata,
  type ConfiguredWebhook,
} from '@/lib/integrations/platforms/gitlab/webhook-sync';
import {
  fetchGitLabProjects,
  fetchGitLabBranches,
  createProjectAccessToken,
  getProjectAccessToken,
  revokeProjectAccessToken,
  rotateProjectAccessToken,
  calculateProjectAccessTokenExpiry,
  isProjectAccessTokenExpiringSoon,
  fetchGitLabProjectAccessLevel,
  GITLAB_ACCESS_LEVELS,
  validateProjectAccessToken,
  validatePersonalAccessToken,
  type GitLabProjectAccessToken,
  type GitLabProjectAccessTokenValidation,
  type GitLabPATValidationResult,
  GitLabAuthenticationError,
  GitLabProjectAccessTokenPermissionError,
  GitLabProjectAccessTokenRequestError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { DEFAULT_GITLAB_INSTANCE_URL } from '@kilocode/worker-utils/gitlab-url';
import {
  GitLabInstanceUrlError,
  normalizeGitLabInstanceUrl,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  GITLAB_RECONNECT_REQUIRED_MESSAGE,
  GitLabCredentialResolutionError,
} from '@/lib/integrations/platforms/gitlab/credential-errors';
import {
  mutateGitLabMetadata,
  mutateGitLabMetadataInTransaction,
  readGitLabMetadataInTransaction,
} from '@/lib/integrations/platforms/gitlab/metadata-mutation';
import {
  encryptGitLabPersonalAccessToken,
  encryptGitLabProjectAccessToken,
} from '@/lib/integrations/platforms/gitlab/credential-encryption';
import {
  ProjectCredentialReplacedError,
  deleteStoredProjectCredential,
  readGitLabAccountId,
  retireStoredProjectCredential,
  type StoredProjectCredential,
} from '@/lib/integrations/platforms/gitlab/project-credential-lifecycle';
import {
  GITLAB_PROJECT_TOKENS_LIST_UNREADABLE_MESSAGE,
  classifyCredentialResolutionFailure,
  describeInstanceChangeBlockers,
  describeProjectTokenReplacementBlocker,
  describeSettlementFailure,
  dropUnrevokableProjectTokenEntries,
  getStoredProjectCredential,
  gitlabProjectTokensUnsettledMessage,
  hasStoredProjectTokenHandle,
  isUnrevokableProjectTokenEntry,
  listProjectIdsWithStoredTokens,
  loadStoredProjectTokenSnapshot,
  PROJECT_TOKEN_SETTLEMENT_BUDGET_MS,
  type StoredProjectTokenSnapshot,
  readStoredInstanceUrl,
  removeStoredProjectAccessToken,
  requireGitLabProjectId,
  retainUnrevokedProjectTokenId,
  retireProjectCredentialsForReplacedAccount,
  settleUnrevokedProjectTokenHandlesForInstance,
  storedInstanceUrlChanges,
  type ProjectTokenBlocker,
  type StoredProjectTokenRemoval,
} from '@/lib/integrations/platforms/gitlab/project-token-handles';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  GitLabAuthTypeSchema,
  GitLabPersonalAccessTokenMetadataSchema,
  GitLabProjectAccessTokenMetadataSchema,
  readGitLabForgeGrantBinding,
  type GitLabAuthType,
} from '@kilocode/worker-utils/gitlab-credential';
import {
  fetchGitLabCredential,
  type GitLabCredentialActor,
  type GitLabCredentialBrokerResult,
} from '@/lib/integrations/platforms/gitlab/credential-broker-client';

/**
 * GitLab Integration Service
 *
 * Provides business logic for GitLab OAuth integrations.
 * Handles token refresh, repository listing, and integration management.
 */

/**
 * Normalizes a GitLab instance URL for comparison.
 * Strips trailing slashes, lowercases, and treats undefined/empty as gitlab.com.
 */
export function normalizeInstanceUrl(url?: string): string {
  return normalizeGitLabInstanceUrl(url || DEFAULT_GITLAB_INSTANCE_URL);
}

/**
 * Whether a project token's expiry date (inclusive) has been reached. A token that expires today is
 * treated as expired; one that expires tomorrow is not.
 */
export function isProjectAccessTokenExpired(expiresAt: string): boolean {
  return expiresAt <= new Date().toISOString().slice(0, 10);
}

function readOptionalMetadataString(
  metadata: Readonly<Record<string, unknown>>,
  key: string
): string | undefined {
  const value = metadata[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`GitLab metadata ${key} must be a string`);
  return value;
}

function requireMetadataRecord(metadata: unknown): Readonly<Record<string, unknown>> {
  if (metadata === null) return {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid GitLab integration metadata' });
  }
  return { ...metadata };
}

function countMetadataObjectEntries(value: unknown): number {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).length
    : 0;
}

function getGitLabIntegrationOwner(integration: PlatformIntegration): Owner {
  if (integration.owned_by_user_id && !integration.owned_by_organization_id) {
    return { type: 'user', id: integration.owned_by_user_id };
  }
  if (integration.owned_by_organization_id && !integration.owned_by_user_id) {
    return { type: 'org', id: integration.owned_by_organization_id };
  }
  throw new Error('GitLab integration must have exactly one owner');
}

/**
 * Get GitLab integration for an owner
 */
export async function getGitLabIntegration(owner: Owner): Promise<PlatformIntegration | null> {
  const ownershipCondition = ownerCondition(owner);

  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(and(ownershipCondition, eq(platform_integrations.platform, PLATFORM.GITLAB)))
    .limit(1);

  return integration || null;
}

/**
 * Maximum number of cached repositories returned in an installation status
 * preview. The full list is served by the repository listing endpoint.
 */
export const GITLAB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT = 10;

async function requireOwnedGitLabIntegration(
  owner: Owner,
  options: { integrationId?: string; activeOnly?: boolean } = {}
): Promise<PlatformIntegration> {
  const conditions = [ownerCondition(owner), eq(platform_integrations.platform, PLATFORM.GITLAB)];
  if (options.integrationId !== undefined) {
    conditions.push(eq(platform_integrations.id, options.integrationId));
  }
  if (options.activeOnly) {
    conditions.push(eq(platform_integrations.integration_status, INTEGRATION_STATUS.ACTIVE));
  }

  const [integration] = await db
    .select()
    .from(platform_integrations)
    .where(and(...conditions))
    .limit(1);

  if (!integration) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'GitLab integration not found',
    });
  }

  return integration;
}

export function normalizeGitLabAuthType(authType: unknown): GitLabAuthType {
  const parsed = GitLabAuthTypeSchema.safeParse(authType);
  return parsed.success ? parsed.data : 'oauth';
}

export type GitLabInstallationStatus = {
  id: string;
  accountId: string | null;
  accountLogin: string | null;
  instanceUrl: string;
  integrationStatus: string | null;
  suspendedAt: string | null;
  authInvalidAt: string | null;
  githubDisconnectedAt: string | null;
  repositories: PlatformRepository<number | string>[] | null;
  repositoryCount: number | null;
  repositoriesSyncedAt: string | null;
  installedAt: string;
  tokenExpiresAt: string | null;
  authType: GitLabAuthType;
};

/**
 * Reads the narrow installation status projection for an owner. The full
 * repositories snapshot and metadata secrets are never selected unless a
 * bounded preview is requested.
 */
export async function getGitLabInstallationStatus(
  owner: Owner,
  options: { includeRepositoriesPreview: boolean }
): Promise<GitLabInstallationStatus | null> {
  const ownershipCondition = ownerCondition(owner);
  const includeRepositoriesPreview = options.includeRepositoriesPreview;

  type RepositoryRow = PlatformRepository<number | string>[] | null;

  const repositoryCount = includeRepositoriesPreview
    ? sql<
        number | null
      >`case when jsonb_typeof(${platform_integrations.repositories}) = 'array' then jsonb_array_length(${platform_integrations.repositories}) else null end`
    : sql<number | null>`null`;

  const repositoriesPreview = includeRepositoriesPreview
    ? sql<RepositoryRow>`case when jsonb_typeof(${platform_integrations.repositories}) = 'array' then coalesce((select jsonb_agg(element order by ordinality) from (select element, ordinality from jsonb_array_elements(${platform_integrations.repositories}) with ordinality as preview(element, ordinality) limit ${GITLAB_INSTALLATION_REPOSITORY_PREVIEW_LIMIT}) as bounded_preview), '[]'::jsonb) else null end`
    : sql<RepositoryRow>`null`;

  const [row] = await db
    .select({
      id: platform_integrations.id,
      accountId: platform_integrations.platform_account_id,
      accountLogin: platform_integrations.platform_account_login,
      instanceUrl: sql<string | null>`${platform_integrations.metadata}->>'gitlab_instance_url'`,
      tokenExpiresAt: sql<string | null>`${platform_integrations.metadata}->>'token_expires_at'`,
      authType: platform_integrations.integration_type,
      integrationStatus: platform_integrations.integration_status,
      suspendedAt: platform_integrations.suspended_at,
      authInvalidAt: platform_integrations.auth_invalid_at,
      githubDisconnectedAt: platform_integrations.github_disconnected_at,
      repositories: repositoriesPreview,
      repositoryCount,
      repositoriesSyncedAt: platform_integrations.repositories_synced_at,
      installedAt: platform_integrations.installed_at,
    })
    .from(platform_integrations)
    .where(and(ownershipCondition, eq(platform_integrations.platform, PLATFORM.GITLAB)))
    .limit(1);

  if (!row) return null;

  const instanceUrl = parseGitLabWebhookMetadata({
    gitlab_instance_url: row.instanceUrl,
  }).instanceUrl;

  return {
    id: row.id,
    accountId: row.accountId,
    accountLogin: row.accountLogin,
    instanceUrl,
    integrationStatus: row.integrationStatus,
    suspendedAt: row.suspendedAt,
    authInvalidAt: row.authInvalidAt,
    githubDisconnectedAt: row.githubDisconnectedAt,
    repositories: includeRepositoriesPreview ? row.repositories : null,
    repositoryCount: includeRepositoriesPreview ? (row.repositoryCount ?? null) : null,
    repositoriesSyncedAt: row.repositoriesSyncedAt,
    installedAt: row.installedAt,
    tokenExpiresAt: row.tokenExpiresAt ?? null,
    authType: normalizeGitLabAuthType(row.authType),
  };
}

/**
 * Deadline for the status read's broker round trip. Shorter than the broker
 * client's own 30s request timeout: status renders spinners in the mobile
 * connect gate, so a hung token service must fail open quickly.
 */
const GITLAB_CREDENTIAL_STATUS_TIMEOUT_MS = 3_000;

export const GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES = 512;
export const GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS = 15_000;

type GitLabCredentialStatusCacheKey = {
  integrationId: string;
  userId: string;
  organizationId: string;
};

type GitLabCredentialStatusCacheEntry = {
  integrationId: string;
  connected: boolean;
  expiresAt: number;
};

const gitlabCredentialStatusCache = new Map<string, GitLabCredentialStatusCacheEntry>();
let gitlabCredentialStatusCacheEpoch = 0;

function credentialStatusCacheKey(key: GitLabCredentialStatusCacheKey): string {
  return [key.integrationId, key.userId, key.organizationId].join('\u0000');
}

function readGitLabCredentialStatusCache(
  key: GitLabCredentialStatusCacheKey,
  now: number = Date.now()
): boolean | undefined {
  const cacheKey = credentialStatusCacheKey(key);
  const entry = gitlabCredentialStatusCache.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    gitlabCredentialStatusCache.delete(cacheKey);
    return undefined;
  }
  gitlabCredentialStatusCache.delete(cacheKey);
  gitlabCredentialStatusCache.set(cacheKey, entry);
  return entry.connected;
}

function writeGitLabCredentialStatusCache(
  key: GitLabCredentialStatusCacheKey,
  connected: boolean,
  epoch: number,
  now: number = Date.now()
): void {
  if (epoch !== gitlabCredentialStatusCacheEpoch) return;
  const cacheKey = credentialStatusCacheKey(key);
  gitlabCredentialStatusCache.delete(cacheKey);
  gitlabCredentialStatusCache.set(cacheKey, {
    integrationId: key.integrationId,
    connected,
    expiresAt: now + GITLAB_CREDENTIAL_STATUS_CACHE_TTL_MS,
  });
  while (gitlabCredentialStatusCache.size > GITLAB_CREDENTIAL_STATUS_CACHE_MAX_ENTRIES) {
    const oldest = gitlabCredentialStatusCache.keys().next().value;
    if (oldest === undefined) break;
    gitlabCredentialStatusCache.delete(oldest);
  }
}

export function invalidateGitLabCredentialStatusCache(integrationId: string): void {
  gitlabCredentialStatusCacheEpoch += 1;
  for (const [cacheKey, entry] of gitlabCredentialStatusCache) {
    if (entry.integrationId !== integrationId) continue;
    gitlabCredentialStatusCache.delete(cacheKey);
  }
}

/** Test hook: clears every cached status outcome. */
export function clearGitLabCredentialStatusCache(): void {
  gitlabCredentialStatusCacheEpoch += 1;
  gitlabCredentialStatusCache.clear();
}

export const GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES = 512;
export const GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS = 5 * 60_000;

export type GitLabProjectTokenValidationCacheKey = {
  integrationId: string;
  projectId: string;
  credentialId: string;
  credentialVersion: number;
  instanceUrl: string;
};

type GitLabProjectTokenValidationCacheEntry = {
  integrationId: string;
  projectId: string;
  expiresAt: number;
};

const gitlabProjectTokenValidationCache = new Map<string, GitLabProjectTokenValidationCacheEntry>();

function projectTokenValidationCacheKey(key: GitLabProjectTokenValidationCacheKey): string {
  return [
    key.integrationId,
    key.projectId,
    key.credentialId,
    String(key.credentialVersion),
    key.instanceUrl,
  ].join('\u0000');
}

export function readGitLabProjectTokenValidationCache(
  key: GitLabProjectTokenValidationCacheKey,
  now: number = Date.now()
): boolean {
  const cacheKey = projectTokenValidationCacheKey(key);
  const entry = gitlabProjectTokenValidationCache.get(cacheKey);
  if (!entry) return false;
  if (entry.expiresAt <= now) {
    gitlabProjectTokenValidationCache.delete(cacheKey);
    return false;
  }
  gitlabProjectTokenValidationCache.delete(cacheKey);
  gitlabProjectTokenValidationCache.set(cacheKey, entry);
  return true;
}

export function writeGitLabProjectTokenValidationCache(
  key: GitLabProjectTokenValidationCacheKey,
  now: number = Date.now()
): void {
  const cacheKey = projectTokenValidationCacheKey(key);
  gitlabProjectTokenValidationCache.delete(cacheKey);
  gitlabProjectTokenValidationCache.set(cacheKey, {
    integrationId: key.integrationId,
    projectId: key.projectId,
    expiresAt: now + GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_TTL_MS,
  });
  while (
    gitlabProjectTokenValidationCache.size > GITLAB_PROJECT_TOKEN_VALIDATION_CACHE_MAX_ENTRIES
  ) {
    const oldest = gitlabProjectTokenValidationCache.keys().next().value;
    if (oldest === undefined) break;
    gitlabProjectTokenValidationCache.delete(oldest);
  }
}

export function invalidateGitLabProjectTokenValidationCache(
  integrationId: string,
  projectId?: string
): void {
  for (const [cacheKey, entry] of gitlabProjectTokenValidationCache) {
    if (entry.integrationId !== integrationId) continue;
    if (projectId !== undefined && entry.projectId !== projectId) continue;
    gitlabProjectTokenValidationCache.delete(cacheKey);
  }
}

/** Test hook: clears every cached validation outcome. */
export function clearGitLabProjectTokenValidationCache(): void {
  gitlabProjectTokenValidationCache.clear();
}

/**
 * Whether the integration's stored credential is currently usable. Asks the
 * private-key holding token service to resolve it — the same resolution every
 * review read performs — so a row that is active but whose credential the
 * broker refuses answers `connected: false` instead of faking health.
 *
 * Only a definitive broker refusal disconnects. `temporarily_unavailable`
 * (and any transport error, already mapped inside the broker client) fails
 * open, so a token-service blip never renders a working connection as
 * broken.
 *
 * Status is a hot read (the mobile connect gate spins on it), so the broker
 * request races a short per-call deadline instead of the broker client's 30s
 * request timeout: a hung token service answers `connected: true` after the
 * deadline rather than stalling the settings surface. The race loser is only
 * a discarded response — the broker client's own AbortController still cleans
 * up.
 */
export async function isGitLabCredentialConnected(
  integration: Pick<PlatformIntegration, 'id'>,
  actor: GitLabCredentialActor
): Promise<boolean> {
  const cacheKey: GitLabCredentialStatusCacheKey = {
    integrationId: integration.id,
    userId: actor.userId,
    organizationId: actor.organizationId ?? '',
  };
  const cached = readGitLabCredentialStatusCache(cacheKey);
  if (cached !== undefined) return cached;
  const cacheEpoch = gitlabCredentialStatusCacheEpoch;
  const controller = new AbortController();
  const { promise: deadline, resolve: hitDeadline } =
    Promise.withResolvers<GitLabCredentialBrokerResult>();
  const timer = setTimeout(() => {
    controller.abort();
    hitDeadline({ status: 'temporarily_unavailable' });
  }, GITLAB_CREDENTIAL_STATUS_TIMEOUT_MS);
  timer.unref?.();
  try {
    const result = await Promise.race([
      fetchGitLabCredential(
        actor,
        {
          credential: 'integration',
          integrationId: integration.id,
        },
        'runtime',
        controller.signal
      ),
      deadline,
    ]);
    if (result.status === 'available') {
      writeGitLabCredentialStatusCache(cacheKey, true, cacheEpoch);
      return true;
    }
    if (result.status === 'reconnect_required' || result.status === 'not_connected') {
      writeGitLabCredentialStatusCache(cacheKey, false, cacheEpoch);
      return false;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a GitLab credential through the private-key holding token service.
 */
function requireAvailableGitLabCredential(
  result: GitLabCredentialBrokerResult,
  expectedInstanceUrl: string
): string {
  if (result.status === 'available') {
    if (result.instanceUrl !== expectedInstanceUrl) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'GitLab integration changed while resolving credentials',
      });
    }
    return result.token;
  }

  switch (result.status) {
    case 'invalid_request':
      throw new GitLabCredentialResolutionError('invalid_request', {
        code: 'BAD_REQUEST',
        message: 'Invalid GitLab credential request',
      });
    case 'not_connected':
      throw new GitLabCredentialResolutionError('not_connected', {
        code: 'NOT_FOUND',
        message: 'GitLab integration not found',
      });
    case 'reconnect_required':
      throw new GitLabCredentialResolutionError('reconnect_required', {
        code: 'UNAUTHORIZED',
        message: GITLAB_RECONNECT_REQUIRED_MESSAGE,
      });
    case 'temporarily_unavailable':
      throw new GitLabCredentialResolutionError('temporarily_unavailable', {
        code: 'SERVICE_UNAVAILABLE',
        message: 'GitLab credentials are temporarily unavailable',
      });
  }
}

export async function getValidGitLabToken(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  actor: GitLabCredentialActor,
  signal?: AbortSignal
): Promise<string> {
  // A run whose budget already ended starts no broker round trip.
  signal?.throwIfAborted();
  const metadata = requireMetadataRecord(integration.metadata);
  const expectedInstanceUrl = normalizeInstanceUrl(
    readOptionalMetadataString(metadata, 'gitlab_instance_url')
  );
  const selector = { credential: 'integration', integrationId: integration.id } as const;
  // A call without a deadline keeps the exact argument list the existing callers and tests see.
  const result =
    signal === undefined
      ? await fetchGitLabCredential(actor, selector)
      : await fetchGitLabCredential(actor, selector, 'runtime', signal);
  if (signal !== undefined) signal.throwIfAborted();
  return requireAvailableGitLabCredential(result, expectedInstanceUrl);
}

export async function getValidGitLabProjectAccessToken(
  integration: PlatformIntegration,
  projectId: string | number,
  actor: GitLabCredentialActor
): Promise<string> {
  return (await readGitLabProjectAccessToken(integration, projectId, actor, false)).token;
}

type ReleasedProjectCredential = {
  token: string;
  credentialId?: string;
  credentialVersion?: number;
};

async function readGitLabProjectAccessToken(
  integration: PlatformIntegration,
  projectId: string | number,
  actor: GitLabCredentialActor,
  enrollment: boolean,
  signal?: AbortSignal,
  resolvedBearer?: GitLabForgeGrantBearer
): Promise<ReleasedProjectCredential> {
  const metadata = requireMetadataRecord(integration.metadata);
  const expectedInstanceUrl = normalizeInstanceUrl(
    readOptionalMetadataString(metadata, 'gitlab_instance_url')
  );
  const selector = {
    credential: 'project-exact',
    integrationId: integration.id,
    projectId: requireGitLabProjectId(projectId),
  } as const;
  // A call without a deadline keeps the exact argument list the existing callers and tests see.
  const result = enrollment
    ? signal === undefined
      ? await fetchGitLabCredential(actor, selector, 'enrollment')
      : await fetchGitLabCredential(actor, selector, 'enrollment', signal)
    : resolvedBearer !== undefined
      ? await fetchGitLabCredential(actor, selector, 'runtime', signal, resolvedBearer)
      : signal === undefined
        ? await fetchGitLabCredential(actor, selector)
        : await fetchGitLabCredential(actor, selector, 'runtime', signal);
  const token = requireAvailableGitLabCredential(result, expectedInstanceUrl);
  return {
    token,
    ...(result.status === 'available' && result.credentialId !== undefined
      ? { credentialId: result.credentialId, credentialVersion: result.credentialVersion }
      : {}),
  };
}

/**
 * List repositories accessible by a GitLab integration
 * Returns the cached snapshot by default, including an empty one that has
 * already synced; reads the provider when the row has no snapshot yet or when
 * forceRefresh is true
 */
export async function listGitLabRepositories(
  owner: Owner,
  integrationId: string,
  actor: GitLabCredentialActor,
  forceRefresh: boolean = false
) {
  const integration = await requireOwnedGitLabIntegration(owner, { integrationId });

  const cachedRepositories = requireNumericPlatformRepositories(integration.repositories);
  // Answer from the cached snapshot unless the caller forces a sync or the
  // integration has never synced: a synced empty snapshot is the
  // connected-empty state, not a reason to re-query GitLab on every read.
  if (
    shouldSyncProviderRepositories({
      forceRefresh,
      cachedRepositories,
      repositoriesSyncedAt: integration.repositories_synced_at,
    })
  ) {
    const accessToken = await getValidGitLabToken(integration, actor);
    const metadata = requireMetadataRecord(integration.metadata);
    const instanceUrl = normalizeInstanceUrl(
      readOptionalMetadataString(metadata, 'gitlab_instance_url')
    );

    const repos = await fetchGitLabProjects(accessToken, instanceUrl);
    await updateRepositoriesForIntegration(integrationId, repos);

    return {
      repositories: repos,
      syncedAt: new Date().toISOString(),
    };
  }

  return {
    repositories: cachedRepositories ?? [],
    syncedAt: integration.repositories_synced_at,
  };
}

/**
 * List branches for a GitLab project
 * Always fetches fresh from GitLab (no caching)
 */
export async function listGitLabBranches(
  owner: Owner,
  integrationId: string,
  actor: GitLabCredentialActor,
  projectPath: string // must be a cached full path, e.g. "group/project"
) {
  const integration = await requireOwnedGitLabIntegration(owner, { integrationId });

  // The connection's cached repository set is the project authorization
  // scope: a caller-supplied path must be one of its full paths, compared
  // case-insensitively end-to-end (the same rule authorizeProject enforces
  // for the review layer). The refusal comes before any token is minted, and
  // the fetch uses the cache's canonical full path in stored casing.
  const match = matchCachedGitLabProject(integration, projectPath);
  if (!match) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: GITLAB_PROJECT_NOT_IN_CACHE_MESSAGE,
    });
  }

  const accessToken = await getValidGitLabToken(integration, actor);
  const metadata = requireMetadataRecord(integration.metadata);
  const instanceUrl = normalizeInstanceUrl(
    readOptionalMetadataString(metadata, 'gitlab_instance_url')
  );

  const branches = await fetchGitLabBranches(accessToken, match.full_name, instanceUrl);

  return {
    branches: branches.map(b => ({
      name: b.name,
      isDefault: b.default,
    })),
  };
}

/**
 * The actor a credential lookup uses for an owner's integration. An
 * organization integration resolves only for a member of that organization,
 * so the acting user must travel with the owner.
 */
export function gitLabCredentialActor(owner: Owner, actingUserId: string): GitLabCredentialActor {
  return {
    userId: actingUserId,
    ...(owner.type === 'org' ? { organizationId: owner.id } : {}),
  };
}

/**
 * Attempts the settlement makes to revoke a project token the provider did not
 * settle. Every attempt needs the credential the caller holds, which the
 * suspension drops, so the attempts share one request.
 */
const PROJECT_TOKEN_SETTLEMENT_ATTEMPTS = 2;

/** Pause between settlement attempts, so a transient provider error can clear. */
const PROJECT_TOKEN_SETTLEMENT_RETRY_DELAY_MS = 250;

/** Maximum project revocations in flight at once during one settlement attempt. */
const PROJECT_TOKEN_SETTLEMENT_CONCURRENCY = 5;

/**
 * Wall-clock budget for settling one integration's project tokens inside one
 * request. A settlement that reaches it stops attempting further projects and
 * skips its second attempt: the handles it did not reach stay stored, and a
 * reconnect of the same account settles them.
 */
function waitForSettlementRetry(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, PROJECT_TOKEN_SETTLEMENT_RETRY_DELAY_MS);
  return promise;
}

/** Connected credential a settlement revokes with, or why it is missing. */
type SettlementCredential =
  | { userToken: string }
  | { missing: 'no_credential' | 'credential_unresolved' };

/**
 * Resolves the connected credential a settlement revokes with. A definitely
 * absent credential needs no repeat; an unreachable broker does, so a transient
 * failure is attempted again within the settlement attempt bound.
 */
async function resolveSettlementCredential(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  actor: GitLabCredentialActor
): Promise<SettlementCredential> {
  let missing: 'no_credential' | 'credential_unresolved' = 'credential_unresolved';
  for (let attempt = 1; attempt <= PROJECT_TOKEN_SETTLEMENT_ATTEMPTS; attempt++) {
    try {
      return { userToken: await getValidGitLabToken(integration, actor) };
    } catch (error) {
      missing = classifyCredentialResolutionFailure(error);
      logExceptInTest('[resolveSettlementCredential] Stored credential unavailable', {
        integrationId: integration.id,
        reason: missing,
        error,
      });
      if (missing === 'no_credential') return { missing };
    }
    if (attempt < PROJECT_TOKEN_SETTLEMENT_ATTEMPTS) await waitForSettlementRetry();
  }
  return { missing };
}

/**
 * Settles the credential a failed rotation tried to replace. An outcome a
 * repeat can change is attempted again, within the same bound the settlement
 * uses, so a transient provider answer does not refuse a replacement the
 * caller can still make.
 */
async function settleReplacedProjectCredential(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  projectId: string,
  options: {
    userToken: string;
    expectedCredential: StoredProjectCredential;
    signal?: AbortSignal;
  }
): Promise<StoredProjectTokenRemoval> {
  let removal = await removeStoredProjectAccessToken(integration, projectId, {
    userToken: options.userToken,
    expectedCredential: options.expectedCredential,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
  for (let attempt = 1; attempt < PROJECT_TOKEN_SETTLEMENT_ATTEMPTS; attempt++) {
    if (removal.outcome !== 'retained' || !removal.retryable) return removal;
    // A settlement the run's deadline ended must not keep a provider request open.
    options.signal?.throwIfAborted();
    logExceptInTest('[settleReplacedProjectCredential] Retrying an unconfirmed revocation', {
      projectId,
    });
    await waitForSettlementRetry();
    removal = await removeStoredProjectAccessToken(integration, projectId, {
      userToken: options.userToken,
      expectedCredential: options.expectedCredential,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
  }
  return removal;
}

type ProjectTokenSettlement = {
  /** Tokens the provider confirmed revoked, whose stored handles are gone. */
  revoked: number;
  /**
   * Entries dropped because they named no revocable token id, and entries
   * whose handles another attempt settled first, which needed no revocation.
   */
  scrubbed: number;
  /** Stored handles that remain, including the ones not attempted. */
  retained: number;
  /** Handles that were listed but never attempted, for lack of credential or budget. */
  unattempted: number;
  /** Every stored handle that remains, with the reason it was kept. */
  blocking: ProjectTokenBlocker[];
};

/**
 * Settles every project access token the integration stores, with a credential
 * the caller already holds.
 *
 * Every stored id of a project is revoked before either handle for that project
 * is dropped, so a project is retained whole or settled whole. A metadata entry
 * that names no revocable token id is dropped instead, because it is the last
 * stored copy of a secret that no revocation handle can reach. Only an answer a
 * repeat can change is attempted again: no answer, a rate limit, or a server
 * error. A permission or authentication refusal keeps its handle and is not
 * repeated.
 *
 * The work is bounded twice: by the attempt count, and by `options.signal`,
 * which defaults to a wall-clock budget. When the signal aborts, the remaining
 * projects are left as they are, so the request answers instead of being cut
 * off with live handles unattempted.
 *
 * Returns null when the stored project list cannot be read, which a caller
 * reports separately from a token the provider refused. A credential the
 * caller could not resolve keeps the retry answer when its failure can clear.
 */
export async function settleStoredProjectTokens(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  userToken: string | undefined,
  options: {
    signal?: AbortSignal;
    missingCredentialReason?: 'no_credential' | 'credential_unresolved';
  } = {}
): Promise<ProjectTokenSettlement | null> {
  invalidateGitLabProjectTokenValidationCache(integration.id);

  if (userToken === undefined) {
    // The cleanup that needs no provider call runs before the credential check,
    // so one request settles those entries too.
    let snapshot: StoredProjectTokenSnapshot;
    try {
      snapshot = await loadStoredProjectTokenSnapshot(integration);
    } catch (error) {
      logExceptInTest('[settleStoredProjectTokens] Project token list unavailable', {
        integrationId: integration.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    const noCredentialOutstanding = new Set(snapshot.projectIds);
    const noCredentialReasons = new Map<string, ProjectTokenBlocker['reason']>();
    const storedCredentials = new Map<string, StoredProjectCredential>();
    const unrevokableCandidates: string[] = [];
    let noCredentialScrubbed = 0;
    for (const projectId of snapshot.projectIds) {
      const loaded = snapshot.credentials.get(projectId);
      if (loaded?.status === 'unreadable') {
        // A row that cannot be read fails the same way on every repeat, so it
        // names the repair; other projects are still inspected and cleaned.
        noCredentialReasons.set(projectId, 'stored_credential_unreadable');
        logExceptInTest('[settleStoredProjectTokens] Stored project credential unreadable', {
          integrationId: integration.id,
          projectId,
          error: loaded.error instanceof Error ? loaded.error.message : String(loaded.error),
        });
        continue;
      }
      const storedCredential = loaded?.status === 'found' ? loaded.credential : null;
      if (storedCredential !== null) storedCredentials.set(projectId, storedCredential);
      if (!hasStoredProjectTokenHandle(integration, projectId, storedCredential)) {
        noCredentialOutstanding.delete(projectId);
        noCredentialScrubbed += 1;
        invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
        continue;
      }
      if (isUnrevokableProjectTokenEntry(integration, projectId, storedCredential)) {
        unrevokableCandidates.push(projectId);
      }
    }
    if (unrevokableCandidates.length > 0) {
      try {
        await dropUnrevokableProjectTokenEntries({
          integration,
          projectIds: unrevokableCandidates,
          storedCredentials,
        });
        for (const projectId of unrevokableCandidates) {
          noCredentialOutstanding.delete(projectId);
          noCredentialScrubbed += 1;
          invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
        }
      } catch (error) {
        // A cleanup that did not complete leaves the handles in place, so the
        // projects stay outstanding and a repeat can settle them.
        for (const projectId of unrevokableCandidates) {
          noCredentialReasons.set(projectId, 'not_attempted');
        }
        logExceptInTest('[settleStoredProjectTokens] Credential-free cleanup did not complete', {
          integrationId: integration.id,
          projectIds: unrevokableCandidates,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // No credential was resolved, so none of these could be attempted.
    const missingCredentialReason = options.missingCredentialReason ?? 'no_credential';
    return {
      revoked: 0,
      scrubbed: noCredentialScrubbed,
      retained: noCredentialOutstanding.size,
      unattempted: noCredentialOutstanding.size,
      blocking: [...noCredentialOutstanding].map(projectId => ({
        projectId,
        reason: noCredentialReasons.get(projectId) ?? missingCredentialReason,
      })),
    };
  }

  let snapshot: StoredProjectTokenSnapshot;
  try {
    snapshot = await loadStoredProjectTokenSnapshot(integration);
  } catch (error) {
    logExceptInTest('[settleStoredProjectTokens] Project token list unavailable', {
      integrationId: integration.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  const signal = options.signal ?? AbortSignal.timeout(PROJECT_TOKEN_SETTLEMENT_BUDGET_MS);
  const outstandingProjectIds = new Set(snapshot.projectIds);
  const attemptedProjectIds = new Set<string>();
  const retryProjectIds = new Set<string>();
  const retainedReasons = new Map<string, ProjectTokenBlocker['reason']>();
  let revoked = 0;
  let scrubbed = 0;
  for (let attempt = 0; attempt < PROJECT_TOKEN_SETTLEMENT_ATTEMPTS; attempt++) {
    if (attempt > 0 && retryProjectIds.size === 0) break;
    let attemptSnapshot: StoredProjectTokenSnapshot | null = snapshot;
    if (attempt > 0) {
      if (signal.aborted) break;
      await waitForSettlementRetry();
      if (signal.aborted) break;
      // Reload the credential state so rows deleted or replaced by a
      // concurrent request between attempts are observed.
      try {
        attemptSnapshot = await loadStoredProjectTokenSnapshot(integration);
      } catch (error) {
        attemptSnapshot = null;
        logExceptInTest('[settleStoredProjectTokens] Project credential refresh unavailable', {
          integrationId: integration.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const attemptProjectIds = attempt === 0 ? [...outstandingProjectIds] : [...retryProjectIds];
    retryProjectIds.clear();
    let nextIndex = 0;
    const settleProject = async (projectId: string): Promise<void> => {
      if (signal.aborted) return;
      attemptedProjectIds.add(projectId);
      let storedCredential: StoredProjectCredential | null;
      if (attemptSnapshot !== null) {
        const loaded = attemptSnapshot.credentials.get(projectId);
        if (loaded?.status === 'unreadable') {
          retainedReasons.set(projectId, 'stored_credential_unreadable');
          invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
          logExceptInTest('[settleStoredProjectTokens] Stored project credential unreadable', {
            integrationId: integration.id,
            projectId,
            error: loaded.error instanceof Error ? loaded.error.message : String(loaded.error),
          });
          return;
        }
        storedCredential = loaded?.status === 'found' ? loaded.credential : null;
      } else {
        try {
          storedCredential = await getStoredProjectCredential(integration.id, projectId);
        } catch (error) {
          const failure = describeSettlementFailure(error);
          retainedReasons.set(projectId, failure.reason);
          if (failure.retryable) retryProjectIds.add(projectId);
          invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
          logExceptInTest('[settleStoredProjectTokens] Stored project credential unavailable', {
            integrationId: integration.id,
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
      }
      const outcome = await removeStoredProjectAccessToken(integration, projectId, {
        userToken,
        signal,
        storedCredential,
      }).catch(error => {
        logExceptInTest('[settleStoredProjectTokens] Project token settlement failed', {
          integrationId: integration.id,
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          outcome: 'retained' as const,
          ...describeSettlementFailure(error),
        };
      });
      if (outcome.outcome === 'removed') {
        outstandingProjectIds.delete(projectId);
        revoked += 1;
        invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
      } else if (outcome.outcome === 'scrubbed') {
        outstandingProjectIds.delete(projectId);
        scrubbed += 1;
        invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
      } else if (outcome.outcome === 'absent') {
        // Another attempt settled this project's handles first, so nothing is
        // left to revoke and nothing is retained.
        outstandingProjectIds.delete(projectId);
        scrubbed += 1;
        invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
      } else if (outcome.outcome === 'retained') {
        // A retained row can still keep the same credential id and version
        // after its token was revoked on GitLab (for example, a later handle
        // in the same project failed), so cached validation must not outlive
        // the attempt either.
        invalidateGitLabProjectTokenValidationCache(integration.id, projectId);
        retainedReasons.set(projectId, outcome.reason);
        if (outcome.retryable) retryProjectIds.add(projectId);
      }
    };
    const workerCount = Math.min(PROJECT_TOKEN_SETTLEMENT_CONCURRENCY, attemptProjectIds.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!signal.aborted) {
          const projectId = attemptProjectIds[nextIndex];
          nextIndex += 1;
          if (projectId === undefined) return;
          await settleProject(projectId);
        }
      })
    );
  }

  const unattempted = [...outstandingProjectIds].filter(
    projectId => !attemptedProjectIds.has(projectId)
  ).length;
  return {
    revoked,
    scrubbed,
    retained: outstandingProjectIds.size,
    unattempted,
    blocking: [...outstandingProjectIds].map(projectId => ({
      projectId,
      reason: retainedReasons.get(projectId) ?? ('not_attempted' as const),
    })),
  };
}

/**
 * Requires every project token handle stored for the integration's current
 * instance to be settled before the stored instance URL is replaced. The
 * settlement revokes each handle against the instance it was minted on; a
 * handle the provider retains — or a stored project list that cannot be read —
 * refuses the change, so the handles are never dropped alone.
 *
 * The refusal names the blocking project ids and the kind of failure, because
 * the remedy differs: an unusable stored instance address, a refused
 * credential, an unresolvable credential, and an unconfirmed revocation each
 * call for a different next step. A credential that cannot be reached is
 * reported as retryable.
 */
export async function ensureStoredProjectTokensSettledBeforeInstanceChange(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  actor: GitLabCredentialActor
): Promise<void> {
  // A row whose instance value cannot be used yields no resolvable credential,
  // so the answer is definite and names that address as the cause.
  const storedInstance = readStoredInstanceUrl(integration.metadata);
  const credential: SettlementCredential = storedInstance.ok
    ? await resolveSettlementCredential(integration, actor)
    : { missing: 'no_credential' };
  const settlement = await settleStoredProjectTokens(
    integration,
    'userToken' in credential ? credential.userToken : undefined,
    'missing' in credential ? { missingCredentialReason: credential.missing } : {}
  );
  if (settlement === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: GITLAB_PROJECT_TOKENS_LIST_UNREADABLE_MESSAGE,
    });
  }
  const blocking = storedInstance.ok
    ? settlement.blocking
    : settlement.blocking.map(blocker =>
        blocker.reason === 'no_credential'
          ? { projectId: blocker.projectId, reason: 'stored_instance_unusable' as const }
          : blocker
      );
  const message = describeInstanceChangeBlockers(blocking);
  if (message !== null) {
    logExceptInTest(
      '[ensureStoredProjectTokensSettledBeforeInstanceChange] Instance change refused',
      { integrationId: integration.id, blocking }
    );
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
  }
}

/**
 * Disconnect GitLab integration for an owner
 *
 * Instead of deleting the integration record, we mark it as disconnected and
 * settle the provider-side credentials it delegated:
 *
 * 1. resolve the connected credential once, while the integration still counts
 *    as connected — the token service refuses a suspended integration, so this
 *    is the last moment the credential that can revoke project tokens is
 *    reachable;
 * 2. mark the integration suspended and drop the connection's own encrypted
 *    credentials, which stops every caller and the token service from resolving
 *    anything against this integration;
 * 3. revoke each per-project access token at GitLab through the same removal
 *    contract the review lifecycle uses: a metadata entry and an encrypted row
 *    are deleted only after GitLab settles the revocation, and any other
 *    outcome keeps both.
 *
 * The settlement runs inside this request, over a bounded number of attempts
 * and a wall-clock budget, because step 2 drops the credential that can revoke
 * a token: a suspended integration resolves nothing, so a repeated disconnect
 * answers as not found. Reaching the budget stops the settlement and keeps the
 * handles it did not reach; each such handle keeps neither reading nor revoking
 * anything through this integration. Both stay revocable: a reconnect of the
 * same account, through a personal access token or OAuth, settles them with the
 * credential it presents, so a disconnect that could not finish converges
 * without a new bot token being minted on top of it.
 *
 * A metadata entry that names no revocable token id is dropped, because it is
 * the last stored copy of a secret that no revocation handle can reach.
 *
 * The webhook_secret and configured_webhooks stay, so a reconnect keeps the
 * existing webhook configuration.
 *
 * `actingUserId` is the user who requested the disconnect. It names the actor
 * for the credential lookup, which for an organization integration must be a
 * member of that organization.
 */
export async function disconnectGitLabIntegration(owner: Owner, actingUserId: string) {
  const integration = await requireOwnedGitLabIntegration(owner, { activeOnly: true });

  const actor = gitLabCredentialActor(owner, actingUserId);
  invalidateGitLabProjectTokenValidationCache(integration.id);
  invalidateGitLabCredentialStatusCache(integration.id);
  // The token service refuses a suspended integration, so the credential that
  // can revoke project tokens must be resolved before the suspension. It is
  // resolved even when no project token is visible yet: a review that is
  // already running can store one before the suspension commits.
  const credential = await resolveSettlementCredential(integration, actor);

  const updatedMetadata = await db.transaction(async tx => {
    const nextMetadata = await mutateGitLabMetadataInTransaction(tx, integration.id, current => {
      const retirement = retireGitLabForgeGrantMetadata(current);
      return {
        ...(retirement.set ? { set: retirement.set } : {}),
        delete: [
          'access_token',
          'refresh_token',
          'token_expires_at',
          'client_id',
          'client_secret',
          'auth_type',
          ...retirement.delete,
        ],
      };
    });
    await tx
      .update(platform_integrations)
      .set({
        integration_status: INTEGRATION_STATUS.SUSPENDED,
        updated_at: new Date().toISOString(),
      })
      .where(eq(platform_integrations.id, integration.id));
    await fenceInstallationWorkGrants(tx, [integration.id]);
    await tx
      .delete(platform_oauth_credentials)
      .where(eq(platform_oauth_credentials.platform_integration_id, integration.id));
    await tx
      .delete(platform_access_token_credentials)
      .where(
        and(
          eq(platform_access_token_credentials.platform_integration_id, integration.id),
          isNull(platform_access_token_credentials.provider_resource_id)
        )
      );
    return nextMetadata;
  });

  // Settle after the suspension: nothing can mint a project token while the
  // integration is suspended, so the list read here also covers a token stored
  // between the first credential lookup and the suspension. The integration is
  // suspended already, so an unreadable project list cannot fail the disconnect;
  // the kept handles stay unusable through it.
  const settlement = await settleStoredProjectTokens(
    integration,
    'userToken' in credential ? credential.userToken : undefined,
    'missing' in credential ? { missingCredentialReason: credential.missing } : {}
  );

  logExceptInTest(
    '[disconnectGitLabIntegration] Integration suspended (preserved webhook config)',
    {
      integrationId: integration.id,
      preservedWebhookSecret: !!updatedMetadata.webhook_secret,
      preservedWebhooks: countMetadataObjectEntries(updatedMetadata.configured_webhooks),
      revokedProjectTokens: settlement?.revoked ?? 0,
      scrubbedProjectTokens: settlement?.scrubbed ?? 0,
      retainedProjectTokens: settlement?.retained ?? 0,
      unsettledProjectTokens: settlement?.unattempted ?? 0,
      projectTokenListUnavailable: settlement === null,
    }
  );

  return { success: true };
}

/**
 * Regenerate webhook secret for a GitLab integration
 * This is useful when the user has lost the webhook secret and needs to reconfigure
 * their GitLab webhook settings.
 *
 * The new secret is merged into the stored metadata under the integration
 * lifecycle lock, so a concurrent connect or disconnect keeps its own fields.
 */
export async function regenerateWebhookSecret(owner: Owner): Promise<{ webhookSecret: string }> {
  const integration = await requireOwnedGitLabIntegration(owner, { activeOnly: true });

  const newWebhookSecret = randomBytes(32).toString('hex');

  await mutateGitLabMetadata(integration.id, { set: { webhook_secret: newWebhookSecret } });

  return { webhookSecret: newWebhookSecret };
}

// ============================================================================
// Project Access Token (PrAT) Management
// ============================================================================

/** Legacy plaintext project credential retained only until backfill and scrub. */
export type StoredProjectAccessToken = {
  /** GitLab token ID (for rotation/revocation) */
  token_id: number;
  /** The token value retained only during the migration window. */
  token: string;
  /** Expiration date in YYYY-MM-DD format */
  expires_at: string;
  /** When the token was created */
  created_at: string;
  /** Token name for identification */
  name: string;
};

/**
 * GitLab integration metadata type with PrAT support
 */
export type GitLabIntegrationMetadata = {
  access_token?: string;
  refresh_token?: string;
  token_expires_at?: string;
  gitlab_instance_url?: string;
  client_id?: string;
  client_secret?: string;
  webhook_secret?: string;
  /** Configured webhooks per project */
  configured_webhooks?: Record<string, ConfiguredWebhook>;
  /** Project Access Tokens per project (keyed by project ID) */
  project_tokens?: Record<string, StoredProjectAccessToken>;
};

/**
 * Default name for Kilo Code Review Bot tokens
 */
const KILO_BOT_TOKEN_NAME = 'Kilo Code Review Bot';
const GITLAB_READ_RETRY_DELAYS_MS = [150, 300] as const;
const GITLAB_ACCESS_LEVEL_RETRY_DELAY_MS = 200;

function waitForGitLabRetry(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const onAbort = () => {
    clearTimeout(timer);
    resolve(false);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort);
    resolve(true);
  }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
  return promise;
}

async function resolveGitLabForgeBearerWithRetry(
  actor: GitLabCredentialActor,
  integrationId: string,
  projectId: string,
  signal?: AbortSignal
): Promise<GitLabForgeGrantBearer> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const bearer = await gitLabForgeBearer(actor, integrationId, projectId);
    signal?.throwIfAborted();
    if (bearer.kind !== 'unavailable' || attempt >= GITLAB_READ_RETRY_DELAYS_MS.length) {
      return bearer;
    }
    const waited = await waitForGitLabRetry(GITLAB_READ_RETRY_DELAYS_MS[attempt], signal);
    if (!waited) {
      signal?.throwIfAborted();
      return bearer;
    }
  }
}

async function fetchGitLabProjectAccessLevelWithRetry(
  accessToken: string,
  projectPath: string,
  instanceUrl: string,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    return await fetchGitLabProjectAccessLevel(accessToken, projectPath, instanceUrl, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const isTransientServerError =
      error instanceof GitLabProjectAccessTokenRequestError &&
      error.statusCode >= 500 &&
      error.statusCode <= 599;
    if (!isTransientServerError) throw error;
    logExceptInTest('[fetchGitLabProjectAccessLevelWithRetry] Retrying transient 5xx failure', {
      projectPath,
      status: error.statusCode,
    });
    const waited = await waitForGitLabRetry(GITLAB_ACCESS_LEVEL_RETRY_DELAY_MS, signal);
    if (!waited) {
      signal?.throwIfAborted();
      throw error;
    }
    return fetchGitLabProjectAccessLevel(accessToken, projectPath, instanceUrl, signal);
  }
}

async function validateStoredProjectAccessToken(
  token: string,
  instanceUrl: string,
  signal?: AbortSignal
): Promise<GitLabProjectAccessTokenValidation> {
  const first = await validateProjectAccessToken(token, instanceUrl, signal);
  // A probe the run's deadline ended is not a provider verdict: never retry or classify it.
  signal?.throwIfAborted();
  if (first.status !== 'unverified') {
    return first;
  }

  // A rejected instance URL is a stored configuration problem: repeating the
  // probe cannot change the answer.
  if (first.reason === 'instance-url') {
    return first;
  }

  logExceptInTest('[validateStoredProjectAccessToken] Retrying unconfirmed token probe', {
    reason: first.reason,
    status: first.httpStatus,
  });
  const retried = await validateProjectAccessToken(token, instanceUrl, signal);
  signal?.throwIfAborted();
  return retried;
}

/**
 * Checks a stored project token against GitLab through the connection credential before a
 * re-enrollment reuses the bound entry. A missing or inactive token is replaced; an unconfirmed
 * probe keeps the stored credential so a transient provider or broker outage does not block a save.
 */
async function storedProjectTokenRemainsActive(
  integration: Pick<PlatformIntegration, 'id' | 'metadata'>,
  projectIdStr: string,
  storedCredential: StoredProjectCredential,
  instanceUrl: string,
  actor: GitLabCredentialActor,
  signal?: AbortSignal
): Promise<boolean> {
  let userToken: string;
  try {
    userToken = await getValidGitLabToken(integration, actor, signal);
  } catch (error) {
    signal?.throwIfAborted();
    logExceptInTest('[storedProjectTokenRemainsActive] Probe credential unavailable', {
      integrationId: integration.id,
      projectId: projectIdStr,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
  try {
    const token = await getProjectAccessToken(
      userToken,
      projectIdStr,
      storedCredential.tokenId,
      instanceUrl,
      signal
    );
    if (token !== null) {
      return token.active !== false && token.revoked !== true;
    }
    // GitLab also answers 404 when the connection credential cannot see the project or lacks
    // the role to read its tokens, so a missing token response is only a verdict when the
    // connection credential can manage the project.
    const accessLevel = await fetchGitLabProjectAccessLevelWithRetry(
      userToken,
      projectIdStr,
      instanceUrl,
      signal
    );
    signal?.throwIfAborted();
    if (accessLevel === null || accessLevel < GITLAB_ACCESS_LEVELS.MAINTAINER) {
      logExceptInTest('[storedProjectTokenRemainsActive] Project access unconfirmed', {
        integrationId: integration.id,
        projectId: projectIdStr,
        tokenId: storedCredential.tokenId,
        accessLevel,
      });
      return true;
    }
    return false;
  } catch (error) {
    signal?.throwIfAborted();
    logExceptInTest('[storedProjectTokenRemainsActive] Probe failed', {
      integrationId: integration.id,
      projectId: projectIdStr,
      tokenId: storedCredential.tokenId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

/**
 * Gets or creates a Project Access Token for a GitLab project
 *
 * This function:
 * 1. Checks if an encrypted PrAT credential already exists for the project
 * 2. If exists and not expiring soon, returns it
 * 3. If exists but expiring soon, rotates it
 * 4. If doesn't exist, creates a new one
 *
 * Validation is best effort for transient provider failures; explicit denials
 * require replacement. Invalid instance configuration is reported to the caller.
 *
 * @param integration - The GitLab integration record
 * @param projectId - GitLab project ID
 * @returns The Project Access Token to use for API calls
 */
/**
 * Returns the project's bot credential, provisioning or rotating it with the integration's own
 * credential when the project has none. A caller that holds a live `git-forge` grant should read
 * through `getValidGitLabProjectAccessToken` instead: that path never mints.
 */
export async function getOrCreateProjectAccessToken(
  integration: PlatformIntegration,
  projectId: string | number,
  actor: GitLabCredentialActor,
  assertLeaseOwned?: () => void,
  signal?: AbortSignal
): Promise<string> {
  const credential = await provisionGitLabProjectAccessToken(
    integration,
    projectId,
    actor,
    false,
    assertLeaseOwned,
    signal
  );
  if (!('token' in credential)) {
    throw new Error('Runtime GitLab project provisioning did not resolve a token');
  }
  return credential.token;
}

export async function enrollSelectedGitLabProjects(
  owner: AgentConfigOwner,
  userId: string,
  onCommitInTx?: (
    tx: DrizzleTransaction,
    skippedProjects: readonly SkippedGitLabRepository[]
  ) => Promise<boolean>,
  expectedConfig?: { id: string; configRevision: number; updatedAt: string },
  createGrant?: GitLabForgeGrantCreate,
  options?: GitLabForgeGrantEnrollmentOptions
): Promise<GitLabForgeGrantEnrollment> {
  const outcome = await enrollGitLabForgeGrant(
    owner,
    userId,
    (integration, projectId, actor, signal) =>
      provisionGitLabProjectAccessToken(integration, projectId, actor, true, undefined, signal),
    onCommitInTx,
    expectedConfig,
    createGrant,
    options
  );
  if (options?.throwOnEnrollmentFailure !== false) {
    if (outcome === 'denied') {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Sign in again before enabling GitLab reviews.',
      });
    }
    if (outcome === 'unavailable') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'GitLab project authorization is temporarily unavailable.',
      });
    }
    if (outcome === 'connection_changed') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'GitLab authorization changed. Reload the integration and try again.',
      });
    }
  }
  return outcome;
}

/**
 * Best-effort `git-forge` enrolment for a live connection whose readable binding is missing: a
 * same-account reconnect leaves the binding as a null tombstone, and a connection that predates
 * the cutover never carried one. Either way the caller's live browser session is the consent, so
 * the reconnect or save that called this can never fail on enrolment: a connection with no
 * enabled config or project selection, or a request without a UTS browser session, stays as it
 * was, and the next save with a browser session tries again.
 */
export async function repairGitLabForgeGrantEnrollment(
  owner: AgentConfigOwner,
  userId: string
): Promise<void> {
  try {
    const integration = await getGitLabIntegration(owner);
    if (!integration || readGitLabForgeGrantBinding(integration.metadata) !== null) return;
    // The interactive repair is the one path allowed to replace a `null` tombstone, and it must
    // still refuse when the connection's primary credential moved while it read.
    const primary = await gitlabPrimaryCredential(integration.id, integration.integration_type);
    if (primary === null) return;
    await enrollSelectedGitLabProjects(owner, userId, undefined, undefined, undefined, {
      expectedConnection: {
        integrationId: integration.id,
        credentialTable: primary.credentialTable,
        credentialId: primary.credentialId,
        credentialVersion: primary.credentialVersion,
        allowTombstone: true,
      },
    });
  } catch (error) {
    logExceptInTest('[gitlab] Forge grant enrolment skipped', {
      owner: owner.type,
      reason:
        error instanceof TRPCError ? error.code : error instanceof Error ? error.name : 'unknown',
    });
  }
}

/**
 * The exact active primary credential of a GitLab connection: the OAuth row for an OAuth
 * connection, otherwise the integration-level personal access token row.
 */
async function gitlabPrimaryCredential(
  integrationId: string,
  integrationType: string | null
): Promise<{
  credentialTable: 'pat' | 'oauth';
  credentialId: string;
  credentialVersion: number;
} | null> {
  if (integrationType !== 'pat') {
    const [oauth] = await db
      .select({
        id: platform_oauth_credentials.id,
        version: platform_oauth_credentials.credential_version,
      })
      .from(platform_oauth_credentials)
      .where(
        and(
          eq(platform_oauth_credentials.platform_integration_id, integrationId),
          isNull(platform_oauth_credentials.revoked_at)
        )
      )
      .limit(1);
    if (oauth) {
      return {
        credentialTable: 'oauth',
        credentialId: oauth.id,
        credentialVersion: oauth.version,
      };
    }
  }
  const [pat] = await db
    .select({
      id: platform_access_token_credentials.id,
      version: platform_access_token_credentials.credential_version,
    })
    .from(platform_access_token_credentials)
    .where(
      and(
        eq(platform_access_token_credentials.platform_integration_id, integrationId),
        isNull(platform_access_token_credentials.provider_resource_id),
        eq(platform_access_token_credentials.provider_credential_type, 'personal_access_token')
      )
    )
    .limit(1);
  return pat
    ? { credentialTable: 'pat', credentialId: pat.id, credentialVersion: pat.version }
    : null;
}

async function provisionGitLabProjectAccessToken(
  integration: PlatformIntegration,
  projectId: string | number,
  actor: GitLabCredentialActor,
  enrollment: boolean,
  assertLeaseOwned?: () => void,
  signal?: AbortSignal
): Promise<
  | { token: string; credentialId: string; credentialVersion: number }
  | { tokenDigest: string; credentialId: string; credentialVersion: number }
> {
  const metadata = requireMetadataRecord(integration.metadata);
  const instanceUrl = normalizeInstanceUrl(
    readOptionalMetadataString(metadata, 'gitlab_instance_url')
  );
  const projectIdStr = requireGitLabProjectId(projectId);

  // Credential metadata is authoritative; the plaintext project map is migration-only.
  let storedCredential = await getStoredProjectCredential(integration.id, projectIdStr);
  // The create branch below must only store over the credential state observed here. An
  // unusable or retained row stays in place until the create overwrites that exact version;
  // every path that deletes the row first narrows this to 'absent'. A concurrent recovery or
  // enrolment that stores first therefore fails the locked write instead of being overwritten.
  let createPrecondition: { credentialId: string; credentialVersion: number } | 'absent' =
    storedCredential
      ? {
          credentialId: storedCredential.credentialId,
          credentialVersion: storedCredential.credentialVersion,
        }
      : 'absent';
  const integratingAccountId = readGitLabAccountId(integration);

  if (integratingAccountId === null) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: GITLAB_RECONNECT_REQUIRED_MESSAGE,
    });
  }

  // A runtime call answers only for a project the caller's live `git-forge` grant authorizes. The
  // grant check is separate from the credential release below, so a stored credential that is
  // missing or broken can still recover while the grant is live, and a healthy read never resolves
  // the project credential twice.
  let unenrolledFence: GitLabUnenrolledProvisioningFence | undefined;
  let resolvedBearer: GitLabForgeGrantBearer | undefined;
  if (!enrollment) {
    const bearer = await resolveGitLabForgeBearerWithRetry(
      actor,
      integration.id,
      projectIdStr,
      signal
    );
    if (bearer.kind === 'refused') {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: GITLAB_RECONNECT_REQUIRED_MESSAGE });
    }
    if (bearer.kind === 'unavailable') {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'GitLab project authorization is temporarily unavailable.',
      });
    }
    resolvedBearer = bearer;
    if (bearer.kind === 'unenrolled') unenrolledFence = { actor, projectId: projectIdStr };
  }

  if (storedCredential?.unusable) {
    logExceptInTest('[getOrCreateProjectAccessToken] Stored token is not usable', {
      projectId,
      tokenId: storedCredential.tokenId,
    });
    storedCredential = null;
  } else if (storedCredential && storedCredential.authorizedAccountId !== integratingAccountId) {
    signal?.throwIfAborted();
    const userToken = await getValidGitLabToken(integration, actor, signal);
    invalidateGitLabProjectTokenValidationCache(integration.id, projectIdStr);
    const retirement = await retireStoredProjectCredential({
      integrationId: integration.id,
      projectId: projectIdStr,
      credential: storedCredential,
      userToken,
      instanceUrl,
    });
    if (retirement === 'retired') createPrecondition = 'absent';
    storedCredential = null;
  }

  if (storedCredential) {
    // Check if token is expiring soon (within 7 days)
    const isExpiringSoon = isProjectAccessTokenExpiringSoon(storedCredential.expiresAt, 7);
    const isExpired = isProjectAccessTokenExpired(storedCredential.expiresAt);
    const hasForgeGrantKey = hasForgeGrantMetadataKey(
      integration.metadata,
      GITLAB_FORGE_GRANT_METADATA_KEY
    );

    if (enrollment && hasForgeGrantKey && !isExpiringSoon) {
      // A grant-bearing integration never sends its enrollment read through the canonical
      // non-UTS project-exact route. An unchanged live binding is reused only after confirming
      // the stored token is active; every other state rotates or replaces it with the
      // connection credential below.
      const binding = readGitLabForgeGrantBinding(integration.metadata);
      const bound = binding?.projects[projectIdStr];
      if (
        binding !== null &&
        bound !== undefined &&
        binding.organization_id === (actor.organizationId ?? null) &&
        binding.provider_account_id === integratingAccountId &&
        bound.credential_id === storedCredential.credentialId &&
        bound.credential_version === storedCredential.credentialVersion &&
        (await storedProjectTokenRemainsActive(
          integration,
          projectIdStr,
          storedCredential,
          instanceUrl,
          actor,
          signal
        ))
      ) {
        return {
          tokenDigest: bound.token_digest,
          credentialId: storedCredential.credentialId,
          credentialVersion: storedCredential.credentialVersion,
        };
      }
    }
    const enrollmentMayReadProjectBroker = !enrollment || !hasForgeGrantKey;

    if (
      (!isExpiringSoon && enrollmentMayReadProjectBroker) ||
      (unenrolledFence !== undefined && !isExpired)
    ) {
      // The unenrolled fallback never performs destructive provider rotation: a still-valid
      // expiring token is read through the fenced broker, and an expired or revoked one falls
      // through to the non-destructive removal plus the fenced create below.
      // Validate the token is still valid on GitLab (might have been manually revoked)
      const released = await readGitLabProjectAccessToken(
        integration,
        projectIdStr,
        actor,
        enrollment,
        signal,
        resolvedBearer
      );
      const projectToken = released.token;
      signal?.throwIfAborted();
      const validationCacheKey: GitLabProjectTokenValidationCacheKey = {
        integrationId: integration.id,
        projectId: projectIdStr,
        credentialId: released.credentialId ?? storedCredential.credentialId,
        credentialVersion: released.credentialVersion ?? storedCredential.credentialVersion,
        instanceUrl,
      };
      let validation: GitLabProjectAccessTokenValidation;
      if (!enrollment && readGitLabProjectTokenValidationCache(validationCacheKey)) {
        validation = { status: 'valid' };
      } else {
        validation = await validateStoredProjectAccessToken(projectToken, instanceUrl, signal);
        signal?.throwIfAborted();
        if (!enrollment && validation.status === 'valid') {
          writeGitLabProjectTokenValidationCache(validationCacheKey);
        }
      }

      if (validation.status === 'unverified') {
        logExceptInTest('[getOrCreateProjectAccessToken] Token health is unconfirmed', {
          projectId,
          tokenId: storedCredential.tokenId,
          reason: validation.reason,
          status: validation.httpStatus,
        });
        if (validation.reason === 'instance-url') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'GitLab instance URL is invalid.',
          });
        }
      }

      if (validation.status !== 'invalid') {
        logExceptInTest('[getOrCreateProjectAccessToken] Using existing token', {
          projectId,
          tokenId: storedCredential.tokenId,
          expiresAt: storedCredential.expiresAt,
        });
        // The identity must come from the same broker response that released the token. Enrolment
        // refuses rather than mixing a partial response with the local snapshot.
        if (released.credentialId === undefined || released.credentialVersion === undefined) {
          if (enrollment) {
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'GitLab credential identity is unavailable',
            });
          }
          return {
            token: projectToken,
            credentialId: storedCredential.credentialId,
            credentialVersion: storedCredential.credentialVersion,
          };
        }
        return {
          token: projectToken,
          credentialId: released.credentialId,
          credentialVersion: released.credentialVersion,
        };
      }

      // Token is denied or revoked, remove from storage and create a new one
      logExceptInTest(
        '[getOrCreateProjectAccessToken] Stored token is unusable, creating new one',
        {
          projectId,
          tokenId: storedCredential.tokenId,
          reason: validation.reason,
          status: validation.httpStatus,
        }
      );

      // Remove the invalid token from storage and skip to creating a new one
      assertLeaseOwned?.();
      invalidateGitLabProjectTokenValidationCache(integration.id, projectIdStr);
      await deleteStoredProjectCredential({
        integrationId: integration.id,
        projectId: projectIdStr,
        credential: storedCredential,
      });
      createPrecondition = 'absent';
      // Don't try to rotate - fall through to create new token below
    } else if (unenrolledFence !== undefined) {
      // The stored token is already expired. The fallback must never release it, not even when a
      // probe is inconclusive, and must never rotate it destructively. Settle it through the
      // replacement path so a distinct legacy project token is revoked too, then create a fenced
      // replacement below.
      logExceptInTest('[getOrCreateProjectAccessToken] Expired fallback token replaced', {
        projectId,
        tokenId: storedCredential.tokenId,
        expiresAt: storedCredential.expiresAt,
      });
      assertLeaseOwned?.();
      signal?.throwIfAborted();
      const userToken = await getValidGitLabToken(integration, actor, signal);
      const removal = await settleReplacedProjectCredential(integration, projectIdStr, {
        userToken,
        expectedCredential: storedCredential,
        signal,
      });
      signal?.throwIfAborted();
      if (removal.outcome === 'retained') {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: describeProjectTokenReplacementBlocker(removal.reason),
        });
      }
      createPrecondition = 'absent';
      storedCredential = null;
    } else {
      // Token is expiring soon, try to rotate it
      logExceptInTest('[getOrCreateProjectAccessToken] Token expiring soon, rotating', {
        projectId,
        tokenId: storedCredential.tokenId,
        expiresAt: storedCredential.expiresAt,
      });

      let replacedTokenUnsettled: StoredProjectCredential | null = null;
      let rotatedToken: GitLabProjectAccessToken | null = null;
      assertLeaseOwned?.();
      signal?.throwIfAborted();
      const userToken = await getValidGitLabToken(integration, actor, signal);
      try {
        const newExpiresAt = calculateProjectAccessTokenExpiry(365);

        assertLeaseOwned?.();
        rotatedToken = await rotateProjectAccessToken(
          userToken,
          projectId,
          storedCredential.tokenId,
          newExpiresAt,
          instanceUrl,
          signal
        );

        // Token value is only returned on rotation
        if (!rotatedToken.token) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'GitLab did not return token value after rotation',
          });
        }
      } catch (error) {
        // Losing the recovery claim is terminal: it must never be mistaken for a provider failure
        // that falls back to creating and settling a replacement token.
        if (error instanceof Error && error.name === 'GitLabRecoveryBusyError') throw error;
        // The run's deadline is not a provider refusal: start no replacement or settlement.
        if (signal?.aborted) throw error;
        if (error instanceof GitLabAuthenticationError) {
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message:
              'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
            cause: error,
          });
        }
        if (error instanceof GitLabProjectAccessTokenPermissionError) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: `Cannot rotate bot token for project ${projectId}. You need Maintainer role or higher.`,
            cause: error,
          });
        }
        logExceptInTest('[getOrCreateProjectAccessToken] Rotation failed, creating new token', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        replacedTokenUnsettled = storedCredential;
      }

      if (rotatedToken?.token) {
        // Keep persistence outside the provider fallback so a version conflict fails closed.
        let rotatedVersion: { credentialId: string; credentialVersion: number };
        try {
          assertLeaseOwned?.();
          rotatedVersion = await updateStoredProjectAccessToken(
            integration,
            projectIdStr,
            rotatedToken,
            {
              credentialId: storedCredential.credentialId,
              credentialVersion: storedCredential.credentialVersion,
            },
            assertLeaseOwned
          );
        } catch (error) {
          // GitLab already rotated the token, but its new value was never stored (a store,
          // seal, or Cloud KMS failure). Revoke it so no live, unstored token is left behind.
          await revokeOrphanedProjectToken({
            integration,
            projectId,
            projectIdStr,
            tokenId: rotatedToken.id,
            userToken,
            instanceUrl,
            signal,
          });
          throw error;
        }

        logExceptInTest('[getOrCreateProjectAccessToken] Token rotated successfully', {
          projectId,
          newTokenId: rotatedToken.id,
          newExpiresAt: rotatedToken.expires_at,
        });

        return { token: rotatedToken.token, ...rotatedVersion };
      }

      if (replacedTokenUnsettled) {
        assertLeaseOwned?.();
        const removal = await settleReplacedProjectCredential(integration, projectIdStr, {
          userToken,
          expectedCredential: replacedTokenUnsettled,
          signal,
        });
        signal?.throwIfAborted();
        if (removal.outcome === 'retained') {
          logExceptInTest(
            '[getOrCreateProjectAccessToken] Replaced credential not settled; refusing replacement',
            {
              projectId,
              expectedTokenId: replacedTokenUnsettled.tokenId,
              retryable: removal.retryable,
              reason: removal.reason,
            }
          );
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: describeProjectTokenReplacementBlocker(removal.reason),
          });
        }
        createPrecondition = 'absent';
      }
    }
  }

  // No existing token or rotation failed, create a new one
  logExceptInTest('[getOrCreateProjectAccessToken] Creating new token', {
    projectId,
  });

  assertLeaseOwned?.();
  signal?.throwIfAborted();
  const userToken = await getValidGitLabToken(integration, actor, signal);
  // Minting needs the connection's own credential to hold Maintainer on the project, so a caller
  // can never widen the connection to a project it does not administer.
  let accessLevel: number | null;
  try {
    accessLevel = await fetchGitLabProjectAccessLevelWithRetry(
      userToken,
      projectIdStr,
      instanceUrl,
      signal
    );
  } catch (error) {
    // A provider 401 while enrolling means the connection's own credential must be replaced
    // before enabling can succeed. Only enrolment answers it here, and only for 401: a 403 is a
    // role verdict that keeps its existing classification, and the runtime webhook path keeps
    // its own answers unchanged.
    if (enrollment && error instanceof GitLabAuthenticationError && error.statusCode === 401) {
      logExceptInTest('[getOrCreateProjectAccessToken] GitLab rejected the connection credential', {
        projectId,
        status: error.statusCode,
      });
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message:
          'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
        cause: error,
      });
    }
    throw error;
  }
  signal?.throwIfAborted();
  if (accessLevel === null || accessLevel < GITLAB_ACCESS_LEVELS.MAINTAINER) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `Cannot use a bot token for project ${projectId}. You need Maintainer role or higher.`,
    });
  }
  const expiresAt = calculateProjectAccessTokenExpiry(365);

  try {
    assertLeaseOwned?.();
    signal?.throwIfAborted();
    const newToken = await createProjectAccessToken(
      userToken,
      projectId,
      KILO_BOT_TOKEN_NAME,
      expiresAt,
      ['api', 'self_rotate'], // api for full access, self_rotate for token rotation
      30, // Developer access level
      instanceUrl,
      signal
    );

    // Token value is only returned on creation
    if (!newToken.token) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'GitLab did not return token value after creation',
      });
    }

    let createdVersion: { credentialId: string; credentialVersion: number };
    try {
      assertLeaseOwned?.();
      createdVersion = await updateStoredProjectAccessToken(
        integration,
        projectIdStr,
        newToken,
        createPrecondition,
        assertLeaseOwned,
        unenrolledFence
      );
    } catch (error) {
      // The provider token was minted but never stored — most often because a concurrent
      // recovery or enrolment stored its own credential first and the expected-state check
      // refused the overwrite.
      await revokeOrphanedProjectToken({
        integration,
        projectId,
        projectIdStr,
        tokenId: newToken.id,
        userToken,
        instanceUrl,
        signal,
      });
      throw error;
    }

    logExceptInTest('[getOrCreateProjectAccessToken] Token created successfully', {
      projectId,
      tokenId: newToken.id,
      expiresAt: newToken.expires_at,
    });

    return { token: newToken.token, ...createdVersion };
  } catch (error) {
    // The run's deadline is not a provider refusal: never classify or settle around it.
    if (signal?.aborted) throw error;
    if (error instanceof GitLabAuthenticationError) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message:
          'GitLab rejected the connected credential. Reconnect the GitLab integration and try again.',
        cause: error,
      });
    }
    if (error instanceof GitLabProjectAccessTokenPermissionError) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          error.statusCode === 400
            ? buildGitLabBotTokenGroupPlanMessage(projectId)
            : buildGitLabBotTokenMaintainerRoleMessage(projectId),
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Keeps the integration's durable `git-forge` grant binding in step with a project credential the
 * same transaction just wrote. The grant names a credential version and token digest per project;
 * a rotation that changed either must move them together, or the broker refuses every read.
 */
async function syncGitLabForgeGrantProjectCredential(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  integrationId: string,
  projectId: string,
  entry: { credential_id: string; credential_version: number; token_digest: string }
): Promise<void> {
  const metadata = await readGitLabMetadataInTransaction(tx, integrationId);
  const binding = readGitLabForgeGrantBinding(metadata);
  if (!binding || binding.projects[projectId] === undefined) return;
  await mutateGitLabMetadataInTransaction(tx, integrationId, {
    set: {
      [GITLAB_FORGE_GRANT_METADATA_KEY]: {
        ...binding,
        projects: { ...binding.projects, [projectId]: entry },
      },
    },
  });
}

type GitLabUnenrolledProvisioningFence = {
  actor: GitLabCredentialActor;
  projectId: string;
};

/**
 * Best-effort revocation of a provider project token that was minted or rotated but never
 * stored, so no live, unstored token is left behind. A failed revocation is logged, the
 * token id is retained for the next cleanup, and the caller's own failure still surfaces.
 */
async function revokeOrphanedProjectToken({
  integration,
  projectId,
  projectIdStr,
  tokenId,
  userToken,
  instanceUrl,
  signal,
}: {
  integration: PlatformIntegration;
  projectId: string | number;
  projectIdStr: string;
  tokenId: number;
  userToken: string;
  instanceUrl: string;
  signal?: AbortSignal;
}): Promise<void> {
  try {
    await (signal
      ? revokeProjectAccessToken(userToken, projectId, tokenId, instanceUrl, signal)
      : revokeProjectAccessToken(userToken, projectId, tokenId, instanceUrl));
  } catch (revokeError) {
    logExceptInTest(
      '[getOrCreateProjectAccessToken] Failed to revoke orphaned project access token',
      {
        projectId,
        tokenId,
        error: revokeError instanceof Error ? revokeError.message : String(revokeError),
      }
    );
    // Keep the live orphan reachable for the next cleanup without touching the credential row.
    try {
      await retainUnrevokedProjectTokenId(integration.id, projectIdStr, tokenId, instanceUrl);
    } catch (retainError) {
      logExceptInTest(
        '[getOrCreateProjectAccessToken] Failed to retain an unrevoked orphaned token',
        {
          projectId,
          tokenId,
          error: retainError instanceof Error ? retainError.message : String(retainError),
        }
      );
    }
  }
}

/**
 * Stores only the exact encrypted project credential. The token is sealed before the
 * locks; a seal a concurrent writer made stale is redone outside them.
 */
async function updateStoredProjectAccessToken(
  ...args: Parameters<typeof writeStoredProjectAccessToken>
): Promise<{ credentialId: string; credentialVersion: number }> {
  const result = await retryStaleCredentialSeal(() => writeStoredProjectAccessToken(...args));
  invalidateGitLabProjectTokenValidationCache(args[0].id, args[1]);
  return result;
}

/** One seal-then-lock attempt; throws `StaleCredentialSealError` on a stale seal. */
async function writeStoredProjectAccessToken(
  integration: PlatformIntegration,
  projectId: string,
  providerToken: GitLabProjectAccessToken,
  expected?: { credentialId: string; credentialVersion: number } | 'absent',
  assertLeaseOwned?: () => void,
  unenrolledFence?: GitLabUnenrolledProvisioningFence
): Promise<{ credentialId: string; credentialVersion: number }> {
  if (!providerToken.token) {
    throw new Error('GitLab project access token value is required');
  }
  const token = providerToken.token;
  const integrationType = integration.integration_type;
  if (!GitLabAuthTypeSchema.safeParse(integrationType).success) {
    throw new Error('GitLab integration type must be OAuth or PAT');
  }

  const owner = getGitLabIntegrationOwner(integration);
  const metadata = requireMetadataRecord(integration.metadata);
  const providerBaseUrl = normalizeInstanceUrl(
    readOptionalMetadataString(metadata, 'gitlab_instance_url')
  );
  const authorizedAccountId = readGitLabAccountId(integration);
  if (authorizedAccountId === null) {
    throw new Error('GitLab integration has no connected account');
  }
  const providerMetadata = GitLabProjectAccessTokenMetadataSchema.parse({
    providerCredentialId: String(providerToken.id),
    expiresOn: providerToken.expires_at,
    authorizedAccountId,
  });
  const validatedAt = new Date().toISOString();
  const projectCredentialCondition = and(
    eq(platform_access_token_credentials.platform_integration_id, integration.id),
    eq(platform_access_token_credentials.provider_credential_type, 'project_access_token'),
    eq(platform_access_token_credentials.provider_resource_id, projectId)
  );
  const sealProjectToken = (credentialId: string, credentialVersion: number) =>
    encryptGitLabProjectAccessToken({
      token,
      credentialId,
      integrationId: integration.id,
      providerBaseUrl,
      owner,
      providerResourceId: projectId,
      credentialVersion,
    });

  // Seal before the locks, so the Cloud KMS round trip never holds the config advisory
  // lock or the integration row lock. The AAD binds the credential id and next version:
  // the caller's expectation names them, otherwise an unlocked read does; both are
  // re-checked under the locks below.
  const [observed] =
    expected === 'absent'
      ? []
      : expected !== undefined
        ? [{ id: expected.credentialId, credentialVersion: expected.credentialVersion }]
        : await db
            .select({
              id: platform_access_token_credentials.id,
              credentialVersion: platform_access_token_credentials.credential_version,
            })
            .from(platform_access_token_credentials)
            .where(projectCredentialCondition)
            .limit(1);
  const sealedCredentialId = observed?.id ?? randomUUID();
  const sealedCredentialVersion = (observed?.credentialVersion ?? 0) + 1;
  const tokenEncrypted = await sealProjectToken(sealedCredentialId, sealedCredentialVersion);

  return db.transaction(async tx => {
    // Same order as `enrollGitLabForgeGrant` and the agent-config writers: the advisory config
    // lock first, then the integration row. A config save or enrollment cannot commit between the
    // eligibility read below and the credential write.
    await lockAgentConfigForOwner(tx, owner, 'code_review', 'gitlab');
    // One lock order for config saves, reconnects, enrollment and provisioning: config advisory,
    // integration lifecycle advisory (inside this read), then the integration row lock. Taking the
    // row lock first would deadlock against a reconnect that holds the lifecycle lock.
    const currentMetadata = await readGitLabMetadataInTransaction(tx, integration.id);
    const [currentIntegration] = await tx
      .select({
        platform_account_id: platform_integrations.platform_account_id,
        platform_installation_id: platform_integrations.platform_installation_id,
        integration_type: platform_integrations.integration_type,
        integration_status: platform_integrations.integration_status,
        suspended_at: platform_integrations.suspended_at,
        auth_invalid_at: platform_integrations.auth_invalid_at,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, integration.id),
          eq(platform_integrations.platform, PLATFORM.GITLAB)
        )
      )
      .for('update');
    // The integration lifecycle lock is held: a holder that lost its recovery claim must not
    // overwrite the row the new holder owns.
    assertLeaseOwned?.();
    const currentProviderBaseUrl = normalizeInstanceUrl(
      readOptionalMetadataString(currentMetadata, 'gitlab_instance_url')
    );
    if (
      currentProviderBaseUrl !== providerBaseUrl ||
      currentIntegration?.integration_type !== integrationType
    ) {
      throw new Error('GitLab integration changed while storing project credential');
    }
    if (!currentIntegration || readGitLabAccountId(currentIntegration) !== authorizedAccountId) {
      throw new Error('GitLab integration changed while storing project credential');
    }
    if (!isPlatformIntegrationHealthy(currentIntegration)) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: GITLAB_RECONNECT_REQUIRED_MESSAGE,
      });
    }
    if (unenrolledFence) {
      // Revalidate the unenrolled fallback under the integration lifecycle lock: an enrollment,
      // tombstone, reconnect or deselection that committed after the initial read must roll back
      // this write instead of returning a token the live policy no longer allows.
      const projectIdNumber = /^[1-9][0-9]*$/.test(unenrolledFence.projectId)
        ? Number(unenrolledFence.projectId)
        : Number.NaN;
      const [reviewerConfig] = Number.isSafeInteger(projectIdNumber)
        ? await tx
            .select({
              config: agent_configs.config,
              projectSelected: gitLabReviewProjectSelected(projectIdNumber),
            })
            .from(agent_configs)
            .where(
              and(
                unenrolledFence.actor.organizationId
                  ? eq(agent_configs.owned_by_organization_id, unenrolledFence.actor.organizationId)
                  : eq(agent_configs.owned_by_user_id, unenrolledFence.actor.userId),
                eq(agent_configs.agent_type, 'code_review'),
                eq(agent_configs.platform, PLATFORM.GITLAB),
                eq(agent_configs.is_enabled, true)
              )
            )
            .limit(1)
        : [];
      const stillUnenrolled =
        !hasForgeGrantMetadataKey(currentMetadata, GITLAB_FORGE_GRANT_METADATA_KEY) &&
        reviewerConfig !== undefined &&
        configAllowsGitLabProject(
          reviewerConfig.config,
          reviewerConfig.projectSelected,
          projectIdNumber
        );
      if (!stillUnenrolled) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: GITLAB_RECONNECT_REQUIRED_MESSAGE,
        });
      }
    }
    const [existingCredential] = await tx
      .select()
      .from(platform_access_token_credentials)
      .where(projectCredentialCondition)
      .limit(1);
    if (expected === 'absent') {
      if (existingCredential) throw new ProjectCredentialReplacedError();
    } else if (
      expected !== undefined &&
      (existingCredential?.id !== expected.credentialId ||
        existingCredential.credential_version !== expected.credentialVersion)
    ) {
      throw new ProjectCredentialReplacedError();
    }
    const credentialId = existingCredential?.id ?? sealedCredentialId;
    const credentialVersion = (existingCredential?.credential_version ?? 0) + 1;
    if (credentialId !== sealedCredentialId || credentialVersion !== sealedCredentialVersion) {
      // Another writer committed between the unlocked read and the locks, so the sealed
      // AAD names a stale row or version. No Cloud KMS call runs under the locks: the
      // whole write seals again outside them.
      throw new StaleCredentialSealError();
    }

    if (existingCredential) {
      const updatedCredential = await tx
        .update(platform_access_token_credentials)
        .set({
          token_encrypted: tokenEncrypted,
          expires_at: null,
          provider_credential_type: 'project_access_token',
          provider_resource_id: projectId,
          provider_base_url: providerBaseUrl,
          authorized_by_user_id: null,
          provider_metadata: providerMetadata,
          provider_scopes: providerToken.scopes,
          provider_verified_at: validatedAt,
          credential_version: credentialVersion,
          last_validated_at: validatedAt,
        })
        .where(
          and(
            eq(platform_access_token_credentials.id, existingCredential.id),
            eq(
              platform_access_token_credentials.credential_version,
              existingCredential.credential_version
            )
          )
        )
        .returning({ id: platform_access_token_credentials.id });
      if (updatedCredential.length !== 1) {
        throw new ProjectCredentialReplacedError();
      }
      await syncGitLabForgeGrantProjectCredential(tx, integration.id, projectId, {
        credential_id: credentialId,
        credential_version: credentialVersion,
        token_digest: createHash('sha256').update(token).digest('hex'),
      });
      return { credentialId, credentialVersion };
    }

    await tx.insert(platform_access_token_credentials).values({
      id: credentialId,
      platform_integration_id: integration.id,
      token_encrypted: tokenEncrypted,
      expires_at: null,
      provider_credential_type: 'project_access_token',
      provider_resource_id: projectId,
      provider_base_url: providerBaseUrl,
      authorized_by_user_id: null,
      provider_metadata: providerMetadata,
      provider_scopes: providerToken.scopes,
      provider_verified_at: validatedAt,
      credential_version: credentialVersion,
      last_validated_at: validatedAt,
    });

    await syncGitLabForgeGrantProjectCredential(tx, integration.id, projectId, {
      credential_id: credentialId,
      credential_version: credentialVersion,
      token_digest: createHash('sha256').update(token).digest('hex'),
    });
    return { credentialId, credentialVersion };
  });
}

// ============================================================================
// Personal Access Token (PAT) Connection
// ============================================================================

/**
 * Re-export validatePersonalAccessToken for use in tRPC router
 */
export { validatePersonalAccessToken, type GitLabPATValidationResult };

const GITLAB_REPOSITORY_SYNC_WARNING =
  'Connected, but the repository list could not be loaded. Refresh the project list from the GitLab integration page.';

/**
 * Caches the connected account's repositories after the integration row and
 * credential are committed.
 *
 * A provider refusal here says nothing about the connection itself, so it is
 * reported as a warning on the successful result instead of failing the
 * connect. A new connection, or one whose previous list was dropped, then has
 * no cached list, so the next repository-list read refetches it (see
 * `listGitLabRepositories`); a same-instance reconnect keeps its last
 * successful list until the user refreshes it.
 *
 * `discardOnFailure` is for an instance change: the cached rows belong to the
 * previous GitLab instance, so they are dropped rather than shown against a
 * credential that cannot reach them.
 */
async function cacheConnectedGitLabRepositories(
  integrationId: string,
  token: string,
  instanceUrl: string
): Promise<string | undefined> {
  try {
    const repos = await fetchGitLabProjects(token, instanceUrl);
    await updateRepositoriesForIntegration(integrationId, repos);
    logExceptInTest('[connectWithPAT] Repositories cached', {
      integrationId,
      repoCount: repos.length,
    });
    return undefined;
  } catch (error) {
    logExceptInTest('[connectWithPAT] Repository sync failed after commit', {
      integrationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return GITLAB_REPOSITORY_SYNC_WARNING;
  }
}

/**
 * Connects GitLab using a Personal Access Token
 *
 * This is an alternative to OAuth for users who prefer PAT-based auth.
 * The PAT is used for:
 * - Account connection and identity verification
 * - Listing accessible repositories
 * - Creating webhooks (requires Maintainer role)
 * - Creating Project Access Tokens for code reviews
 *
 * Code reviews use Project Access Tokens (PrAT) so comments appear as a bot.
 *
 * If an existing integration exists, this function will update it instead of
 * creating a new one. This preserves webhook secrets and configured webhooks
 * so existing webhook configurations continue to work.
 * Replacing a credential clears its authentication invalidation in the same
 * transaction; connection health does not depend on the repository-cache sync.
 *
 * Reconnecting a suspended integration of the same account on the same instance
 * settles the project access tokens a disconnect could not revoke. The
 * presented credential is the only one that can revoke them, so this is the
 * point where a partially completed disconnect converges.
 *
 * @param owner - User or organization owner
 * @param token - Personal Access Token
 * @param instanceUrl - GitLab instance URL
 * @param authorizedByUserId - Authenticated Kilo user who supplied the PAT
 */
export async function connectWithPAT(
  owner: Owner,
  token: string,
  instanceUrl: string = DEFAULT_GITLAB_INSTANCE_URL,
  authorizedByUserId: string
): Promise<{
  success: boolean;
  integration: {
    id: string;
    accountLogin: string;
    accountId: string;
    instanceUrl: string;
  };
  warnings?: string[];
}> {
  let normalizedInstanceUrl: string;
  try {
    normalizedInstanceUrl = normalizeInstanceUrl(instanceUrl);
  } catch (error) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message:
        error instanceof GitLabInstanceUrlError ? error.message : 'Invalid GitLab instance URL',
    });
  }

  // 1. Validate the PAT
  const validation = await validatePersonalAccessToken(token, normalizedInstanceUrl);

  if (!validation.valid || !validation.user) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: validation.error || 'Invalid Personal Access Token',
    });
  }
  const validatedUser = validation.user;
  const validatedAt = new Date().toISOString();
  const providerMetadata = GitLabPersonalAccessTokenMetadataSchema.parse({
    providerCredentialId:
      validation.tokenInfo?.id === undefined ? undefined : String(validation.tokenInfo.id),
    expiresOn: validation.tokenInfo?.expiresAt ?? undefined,
  });

  // 2. Check for existing integration - update it instead of creating new
  const existingIntegration = await getGitLabIntegration(owner);

  if (existingIntegration) {
    let existingMetadata: Record<string, unknown> = {};
    let isInstanceChange = false;
    let isAccountChange = false;
    const existingAccountId = readGitLabAccountId(existingIntegration);
    const connectedAccountId = String(validatedUser.id);
    if (
      existingIntegration.integration_status === INTEGRATION_STATUS.SUSPENDED &&
      !storedInstanceUrlChanges(
        readStoredInstanceUrl(existingIntegration.metadata),
        normalizedInstanceUrl
      ) &&
      (existingAccountId === null || existingAccountId === connectedAccountId)
    ) {
      const settlement = await settleStoredProjectTokens(existingIntegration, token);
      logExceptInTest('[connectWithPAT] Reconnect settled retained project tokens', {
        integrationId: existingIntegration.id,
        settledProjectTokens: settlement === null ? null : settlement,
      });
    }

    const instanceChangeRequested = storedInstanceUrlChanges(
      readStoredInstanceUrl(existingIntegration.metadata),
      normalizedInstanceUrl
    );
    if (instanceChangeRequested) {
      const retained = await settleUnrevokedProjectTokenHandlesForInstance({
        integrationId: existingIntegration.id,
        instanceUrl: normalizedInstanceUrl,
        userToken: token,
        signal: AbortSignal.timeout(PROJECT_TOKEN_SETTLEMENT_BUDGET_MS),
      });
      if (retained.blockingProjectIds.length > 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: gitlabProjectTokensUnsettledMessage(retained.blockingProjectIds),
        });
      }
      await ensureStoredProjectTokensSettledBeforeInstanceChange(
        { ...existingIntegration, metadata: retained.metadata },
        gitLabCredentialActor(owner, authorizedByUserId)
      );
    }

    const primaryCredentialCondition = and(
      eq(platform_access_token_credentials.platform_integration_id, existingIntegration.id),
      isNull(platform_access_token_credentials.provider_resource_id)
    );
    const sealPersonalToken = (credentialId: string, credentialVersion: number) =>
      encryptGitLabPersonalAccessToken({
        token,
        credentialId,
        integrationId: existingIntegration.id,
        providerBaseUrl: normalizedInstanceUrl,
        owner,
        authorizedByUserId,
        credentialVersion,
      });
    await retryStaleCredentialSeal(async () => {
      // Seal before the locks, so the Cloud KMS round trip never holds the integration row
      // lock. The AAD binds the credential id and next version, read here without a lock
      // and re-checked under it below.
      const [observedPrimaryCredential] = await db
        .select({
          id: platform_access_token_credentials.id,
          credentialVersion: platform_access_token_credentials.credential_version,
        })
        .from(platform_access_token_credentials)
        .where(primaryCredentialCondition)
        .limit(1);
      const sealedCredentialId = observedPrimaryCredential?.id ?? randomUUID();
      const sealedCredentialVersion = (observedPrimaryCredential?.credentialVersion ?? 0) + 1;
      const tokenEncrypted = await sealPersonalToken(sealedCredentialId, sealedCredentialVersion);

      await db.transaction(async tx => {
        existingMetadata = await readGitLabMetadataInTransaction(tx, existingIntegration.id);
        const [currentIntegration] = await tx
          .select({
            platform_account_id: platform_integrations.platform_account_id,
            platform_installation_id: platform_integrations.platform_installation_id,
          })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, existingIntegration.id))
          .for('update')
          .limit(1);
        const currentAccountId =
          currentIntegration?.platform_account_id ?? currentIntegration?.platform_installation_id;
        isInstanceChange = storedInstanceUrlChanges(
          readStoredInstanceUrl(existingMetadata),
          normalizedInstanceUrl
        );
        isAccountChange =
          !isInstanceChange && currentAccountId != null && currentAccountId !== connectedAccountId;
        if (!instanceChangeRequested && isInstanceChange) {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'GitLab integration changed while connecting. Reload the integration and try again.',
          });
        }
        if (isInstanceChange) {
          const remaining = await listProjectIdsWithStoredTokens({
            id: existingIntegration.id,
            metadata: existingMetadata,
          });
          if (remaining.length > 0) {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: gitlabProjectTokensUnsettledMessage(remaining),
            });
          }
        }
        const [existingPrimaryCredential] = await tx
          .select()
          .from(platform_access_token_credentials)
          .where(primaryCredentialCondition)
          .limit(1);
        const credentialId = existingPrimaryCredential?.id ?? sealedCredentialId;
        const credentialVersion = (existingPrimaryCredential?.credential_version ?? 0) + 1;
        if (credentialId !== sealedCredentialId || credentialVersion !== sealedCredentialVersion) {
          // Another writer committed between the unlocked read and the lock, so the sealed
          // AAD names a stale row or version. No Cloud KMS call runs under the lock: the
          // whole write seals again outside it.
          throw new StaleCredentialSealError();
        }

        const retirement = retireGitLabForgeGrantMetadata(existingMetadata);
        await mutateGitLabMetadataInTransaction(tx, existingIntegration.id, {
          set: {
            gitlab_instance_url: normalizedInstanceUrl,
            webhook_secret:
              isInstanceChange || isAccountChange
                ? randomBytes(32).toString('hex')
                : (readOptionalMetadataString(existingMetadata, 'webhook_secret') ??
                  randomBytes(32).toString('hex')),
            ...(retirement.set ?? {}),
          },
          delete: [
            'access_token',
            'refresh_token',
            'token_expires_at',
            'client_id',
            'client_secret',
            'auth_type',
            ...retirement.delete,
            ...(isInstanceChange
              ? ['configured_webhooks', 'project_tokens']
              : isAccountChange
                ? ['configured_webhooks']
                : []),
          ],
        });

        await tx
          .update(platform_integrations)
          .set({
            integration_type: 'pat',
            platform_installation_id: String(validatedUser.id),
            platform_account_id: String(validatedUser.id),
            platform_account_login: validatedUser.username,
            scopes: validation.tokenInfo?.scopes ?? ['api'],
            integration_status: INTEGRATION_STATUS.ACTIVE,
            auth_invalid_at: null,
            auth_invalid_reason: null,
            suspended_at: null,
            ...(isInstanceChange || isAccountChange
              ? { repositories: null, repositories_synced_at: null }
              : {}),
            suspended_by: null,
            updated_at: new Date().toISOString(),
          })
          .where(eq(platform_integrations.id, existingIntegration.id));
        if (isInstanceChange || isAccountChange) {
          await fenceInstallationWorkGrants(tx, [existingIntegration.id]);
        }

        if (isInstanceChange) {
          await tx
            .delete(platform_access_token_credentials)
            .where(
              eq(platform_access_token_credentials.platform_integration_id, existingIntegration.id)
            );
        }

        if (existingPrimaryCredential && !isInstanceChange) {
          const updatedCredential = await tx
            .update(platform_access_token_credentials)
            .set({
              token_encrypted: tokenEncrypted,
              expires_at: null,
              provider_credential_type: 'personal_access_token',
              provider_resource_id: null,
              provider_base_url: normalizedInstanceUrl,
              authorized_by_user_id: authorizedByUserId,
              provider_metadata: providerMetadata,
              provider_scopes: validation.tokenInfo?.scopes ?? null,
              provider_verified_at: validatedAt,
              credential_version: credentialVersion,
              last_validated_at: validatedAt,
            })
            .where(
              and(
                eq(platform_access_token_credentials.id, existingPrimaryCredential.id),
                eq(
                  platform_access_token_credentials.credential_version,
                  existingPrimaryCredential.credential_version
                )
              )
            )
            .returning({ id: platform_access_token_credentials.id });
          if (updatedCredential.length !== 1) {
            throw new Error('GitLab PAT was replaced concurrently');
          }
        } else {
          await tx.insert(platform_access_token_credentials).values({
            id: credentialId,
            platform_integration_id: existingIntegration.id,
            token_encrypted: tokenEncrypted,
            expires_at: null,
            provider_credential_type: 'personal_access_token',
            provider_resource_id: null,
            provider_base_url: normalizedInstanceUrl,
            authorized_by_user_id: authorizedByUserId,
            provider_metadata: providerMetadata,
            provider_scopes: validation.tokenInfo?.scopes ?? null,
            provider_verified_at: validatedAt,
            credential_version: credentialVersion,
            last_validated_at: validatedAt,
          });
        }

        await tx
          .delete(platform_oauth_credentials)
          .where(eq(platform_oauth_credentials.platform_integration_id, existingIntegration.id));
      });
    });

    if (isInstanceChange) {
      logExceptInTest('[connectWithPAT] Instance URL changed — clearing stale config', {
        integrationId: existingIntegration.id,
        oldInstanceUrl: readOptionalMetadataString(existingMetadata, 'gitlab_instance_url'),
        newInstanceUrl: normalizedInstanceUrl,
      });
    }

    if (isAccountChange) {
      invalidateGitLabProjectTokenValidationCache(existingIntegration.id);
      invalidateGitLabCredentialStatusCache(existingIntegration.id);
      const retirement = await retireProjectCredentialsForReplacedAccount({
        integration: { id: existingIntegration.id, metadata: existingMetadata },
        userToken: token,
        currentAccountId: connectedAccountId,
      });
      logExceptInTest('[connectWithPAT] Connected account changed — retired project credentials', {
        integrationId: existingIntegration.id,
        retired: retirement.retired,
        retained: retirement.retained,
      });
    }

    if (isInstanceChange || isAccountChange) {
      await resetCodeReviewConfigForOwner(owner, PLATFORM.GITLAB);
    } else {
      // The reconnect retired the same connection's binding; its reviews must not stay on the
      // pre-enrolment fallback. Enrolment is best-effort and never fails the completed reconnect.
      await repairGitLabForgeGrantEnrollment(owner, authorizedByUserId);
    }

    invalidateGitLabCredentialStatusCache(existingIntegration.id);
    logExceptInTest('[connectWithPAT] Integration updated', {
      integrationId: existingIntegration.id,
      userId: validatedUser.id,
      username: validatedUser.username,
      instanceUrl: normalizedInstanceUrl,
      authType: 'pat',
      instanceChanged: isInstanceChange,
      preservedWebhookSecret:
        !isInstanceChange &&
        !isAccountChange &&
        !!readOptionalMetadataString(existingMetadata, 'webhook_secret'),
      preservedWebhooks:
        isInstanceChange || isAccountChange
          ? 0
          : countMetadataObjectEntries(existingMetadata.configured_webhooks),
    });

    // Fetch and cache repositories. The connection is already committed, so a
    // repository-list failure is a warning from here on, never a failed connect.
    const syncWarning = await cacheConnectedGitLabRepositories(
      existingIntegration.id,
      token,
      normalizedInstanceUrl
    );

    return {
      success: true,
      integration: {
        id: existingIntegration.id,
        accountLogin: validatedUser.username,
        accountId: String(validatedUser.id),
        instanceUrl: normalizedInstanceUrl,
      },
      warnings: [...(validation.warnings ?? []), ...(syncWarning ? [syncWarning] : [])],
    };
  }

  // 3. No existing integration - create new one with fresh webhook secret
  const webhookSecret = randomBytes(32).toString('hex');

  // 4. Prepare metadata
  const metadata: GitLabIntegrationMetadata = {
    // No refresh_token for PAT (PATs don't refresh)
    gitlab_instance_url: normalizedInstanceUrl,
    webhook_secret: webhookSecret,
  };

  const integrationId = randomUUID();
  const credentialId = randomUUID();
  const credentialVersion = 1;
  const tokenEncrypted = await encryptGitLabPersonalAccessToken({
    token,
    credentialId,
    integrationId,
    providerBaseUrl: normalizedInstanceUrl,
    owner,
    authorizedByUserId,
    credentialVersion,
  });

  // 5. Create the parent and encrypted credential atomically.
  const integration = await db.transaction(async tx => {
    const [createdIntegration] = await tx
      .insert(platform_integrations)
      .values({
        id: integrationId,
        owned_by_user_id: owner.type === 'user' ? owner.id : null,
        owned_by_organization_id: owner.type === 'org' ? owner.id : null,
        platform: PLATFORM.GITLAB,
        integration_type: 'pat',
        platform_installation_id: String(validatedUser.id), // Use GitLab user ID as "installation" ID
        platform_account_id: String(validatedUser.id),
        platform_account_login: validatedUser.username,
        permissions: null, // PAT doesn't have granular permissions like GitHub Apps
        scopes: validation.tokenInfo?.scopes ?? ['api'],
        repository_access: 'all', // PAT grants access to all user's projects
        integration_status: INTEGRATION_STATUS.ACTIVE,
        metadata,
        installed_at: validatedAt,
      })
      .returning();

    await tx.insert(platform_access_token_credentials).values({
      id: credentialId,
      platform_integration_id: integrationId,
      token_encrypted: tokenEncrypted,
      expires_at: null,
      provider_credential_type: 'personal_access_token',
      provider_resource_id: null,
      provider_base_url: normalizedInstanceUrl,
      authorized_by_user_id: authorizedByUserId,
      provider_metadata: providerMetadata,
      provider_scopes: validation.tokenInfo?.scopes ?? null,
      provider_verified_at: validatedAt,
      credential_version: credentialVersion,
      last_validated_at: validatedAt,
    });
    await tx
      .delete(platform_oauth_credentials)
      .where(eq(platform_oauth_credentials.platform_integration_id, integrationId));

    return createdIntegration;
  });

  logExceptInTest('[connectWithPAT] Integration created', {
    integrationId: integration.id,
    userId: validatedUser.id,
    username: validatedUser.username,
    instanceUrl: normalizedInstanceUrl,
    authType: 'pat',
  });

  // 6. Fetch and cache repositories. The integration is committed above, so a
  // repository-list failure is a warning from here on, never a failed connect.
  const syncWarning = await cacheConnectedGitLabRepositories(
    integration.id,
    token,
    normalizedInstanceUrl
  );

  return {
    success: true,
    integration: {
      id: integration.id,
      accountLogin: validatedUser.username,
      accountId: String(validatedUser.id),
      instanceUrl: normalizedInstanceUrl,
    },
    warnings: [...(validation.warnings ?? []), ...(syncWarning ? [syncWarning] : [])],
  };
}
