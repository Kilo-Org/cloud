import type { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { z } from 'zod';
import {
  normalizeGitHubReviewDecision,
  type ReviewDecision,
} from '@kilocode/app-shared/cloud-agent';
import { REVIEW_SUMMARY_MARKER } from '@kilocode/app-shared/code-review';
import { GitHubEgressError, type GitHubEgressFetch } from '@kilocode/github-egress-client';
import {
  buildGitHubOAuthAccessTokenUrl,
  GitHubOAuthAccessTokenResponseSchema,
} from '@kilocode/db/github-identity';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import crypto from 'crypto';
import type { InstallationToken } from '@/lib/integrations/core/types';
import { MAX_INLINE_COMMENT_BODY_CHARS } from '@/lib/code-reviews/core/constants';
import {
  type GitHubAppType,
  getGitHubAppCredentials,
  getGitHubAppPreviousWebhookSecret,
  getGitHubAppWebhookSecret,
} from './app-selector';
import { isGitHubOwnerName, isGitHubRepositoryName } from './repository-coordinates';
import { isGitHubIpAllowListDenial } from './ip-allow-list';
import { lastLinkedPage } from './link-header';
import {
  checkGitHubPaginationBounds,
  GitHubListingBudget,
  withListingDeadline,
} from './listing-budget';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
  type GitHubRuntimePurpose,
} from '../../github/runtime-authorization';
import { assertGitHubInstallationDeletable } from './protected-installation';
import { gitHubEgressFetchForInstallation } from './egress';
import { createGitHubOctokit } from './octokit';
import { fetchGitHubBranchRefSha } from './branch-ref';
import { encodeGitHubPath } from './safe-paths';
import {
  GITHUB_CHECK_RUN_UPDATE_DEADLINE_MS,
  GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
  GitHubCheckRunUpdateError,
} from './check-run-update-error';
import { normalizeStackMetadata, type StackMetadataInput } from './pr-stack-cache';

export type { GitHubAppType } from './app-selector';

/**
 * The installation's Octokit client. An installation-token call for an organization with the
 * GitHub egress admin setting enabled goes through the shared egress; every other installation
 * keeps the direct path. An enabled installation with no usable egress configuration throws
 * here, before any GitHub request, and never falls back to the direct transport.
 */
async function installationOctokit(installationId: string, token: string): Promise<Octokit> {
  return createGitHubOctokit({
    auth: token,
    egress: await gitHubEgressFetchForInstallation(installationId),
  });
}

export type GitHubInstallationClientScope = {
  get(
    installationId: string,
    appType: GitHubAppType,
    expectedIntegrationId?: string,
    purpose?: GitHubRuntimePurpose
  ): Promise<Octokit>;
};

/**
 * One request-local cache of authorized installation clients. The in-flight
 * promise is memoized per installation and app type, so authorization and token
 * minting happen once per request. Authorization denials stay cached for the
 * request, while transient non-authorization rejections are evicted so later
 * effects can retry.
 */
export function createGitHubInstallationClientScope(): GitHubInstallationClientScope {
  const clients = new Map<string, Promise<Octokit>>();
  return {
    get(installationId, appType, expectedIntegrationId, purpose = 'workflow') {
      const normalizedAppType: GitHubAppType = appType === 'lite' ? 'lite' : 'standard';
      const normalizedIntegrationId = expectedIntegrationId || undefined;
      const key = `${installationId}:${normalizedAppType}:${normalizedIntegrationId ?? ''}:${purpose}`;
      const existing = clients.get(key);
      if (existing) return existing;
      const client = (async () => {
        const tokenData = await generateGitHubInstallationToken(
          installationId,
          normalizedAppType,
          normalizedIntegrationId,
          purpose
        );
        return await installationOctokit(installationId, tokenData.token);
      })();
      const trackedClient = client.catch(error => {
        if (
          !(error instanceof GitHubRuntimeAuthorizationError) &&
          clients.get(key) === trackedClient
        ) {
          clients.delete(key);
        }
        throw error;
      });
      clients.set(key, trackedClient);
      return trackedClient;
    },
  };
}

async function resolveInstallationClient(
  installationId: string,
  appType: GitHubAppType,
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<Octokit> {
  if (clientScope) {
    return await clientScope.get(installationId, appType, expectedIntegrationId, purpose);
  }
  const tokenData = await generateGitHubInstallationToken(
    installationId,
    appType,
    expectedIntegrationId,
    purpose
  );
  return await installationOctokit(installationId, tokenData.token);
}

export type GitHubInstallationRequest = {
  id: string;
  accountId: string;
  accountLogin: string;
  requesterId: string | null;
  requesterLogin: string | null;
};

export async function fetchGitHubInstallationRequests(
  appType: GitHubAppType = 'standard'
): Promise<GitHubInstallationRequest[]> {
  const credentials = await getGitHubAppCredentials(appType);
  const auth = createAppAuth({ appId: credentials.appId, privateKey: credentials.privateKey });
  const { token } = await auth({ type: 'app' });
  const octokit = createGitHubOctokit({ auth: token });

  const perPage = 100;
  const context = 'installation request listing';
  const budget = new GitHubListingBudget(context);
  try {
    const requests: GitHubInstallationRequest[] = [];
    let page = 1;

    while (true) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.apps.listInstallationRequestsForAuthenticatedApp({
          per_page: perPage,
          page,
          request: { signal: budget.signal },
        })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));

      requests.push(
        ...data.map(request => ({
          id: request.id.toString(),
          accountId: request.account.id.toString(),
          accountLogin: 'login' in request.account ? request.account.login : request.account.slug,
          requesterId: request.requester?.id?.toString() ?? null,
          requesterLogin: request.requester?.login ?? null,
        }))
      );

      if (data.length === 0) break;
      const isLastPage = data.length < perPage;
      checkGitHubPaginationBounds(page, requests.length, context);
      if (isLastPage) break;
      page++;
    }

    return requests;
  } finally {
    budget.dispose();
  }
}

/**
 * Outcome of authenticating a GitHub App webhook delivery.
 *
 * `unconfigured` means the app's webhook secret is absent, so no delivery can be
 * authenticated on this deployment: an HMAC computed with an empty key is not a
 * credential, and accepting it would let any caller forge a delivery.
 *
 * During a secret rotation, a delivery signed with the optional previous secret is
 * also `valid`; the previous secret never makes an unconfigured app acceptable.
 */
export type GitHubWebhookSignatureStatus = 'valid' | 'invalid' | 'unconfigured';

export async function verifyGitHubWebhookSignature(
  payload: string,
  signature: string,
  appType: GitHubAppType = 'standard'
): Promise<GitHubWebhookSignatureStatus> {
  const webhookSecret = await getGitHubAppWebhookSecret(appType);
  if (!webhookSecret) {
    return 'unconfigured';
  }

  if (signatureMatches(payload, signature, webhookSecret)) return 'valid';

  const previousSecret = await getGitHubAppPreviousWebhookSecret(appType);
  return previousSecret && signatureMatches(payload, signature, previousSecret)
    ? 'valid'
    : 'invalid';
}

function signatureMatches(payload: string, signature: string, secret: string): boolean {
  const expected = Buffer.from(
    'sha256=' + crypto.createHmac('sha256', secret).update(payload).digest('hex')
  );
  const actual = Buffer.from(signature);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export async function generateGitHubInstallationToken(
  installationId: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  signal?: AbortSignal,
  repositoryId?: number
): Promise<InstallationToken> {
  signal?.throwIfAborted();
  await assertGitHubInstallationRuntimeAuthorized(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    repositoryId
  );
  signal?.throwIfAborted();
  return await generateGitHubInstallationTokenForMaintenance(installationId, appType, signal);
}

/**
 * Installation token restricted to one repository identified by its immutable GitHub ID.
 */
export async function generateGitHubRepositoryInstallationToken(
  installationId: string,
  repositoryId: number,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow'
): Promise<InstallationToken> {
  await assertGitHubInstallationRuntimeAuthorized(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    repositoryId
  );
  return await generateGitHubInstallationTokenForMaintenance(installationId, appType, undefined, [
    repositoryId,
  ]);
}

export async function generateGitHubInstallationTokenForMaintenance(
  installationId: string,
  appType: GitHubAppType = 'standard',
  signal?: AbortSignal,
  repositoryIds?: number[]
): Promise<InstallationToken> {
  signal?.throwIfAborted();
  const credentials = await getGitHubAppCredentials(appType);

  if (!credentials.appId || !credentials.privateKey) {
    throw new Error(`GitHub ${appType} App credentials not configured`);
  }

  const egress = await gitHubEgressFetchForInstallation(installationId);
  const request =
    egress === null && signal === undefined
      ? undefined
      : createGitHubOctokit({ egress, signal }).request;
  const auth = createAppAuth({
    appId: credentials.appId,
    privateKey: credentials.privateKey,
    installationId,
    ...(request === undefined ? {} : { request }),
  });

  const authResult = await auth({
    type: 'installation',
    ...(repositoryIds ? { repositoryIds } : {}),
  });

  return {
    token: authResult.token,
    expires_at: authResult.expiresAt,
  };
}

const GITHUB_REPO_VERIFICATION_TOKEN_CACHE_MAX_ENTRIES = 512;
const GITHUB_REPO_VERIFICATION_TOKEN_CACHE_TTL_MS = 5 * 60_000;
const GITHUB_REPO_VERIFICATION_TOKEN_EXPIRY_BUFFER_MS = 60_000;

type GitHubRepositoryVerificationTokenScope = {
  installationId: string;
  appType: GitHubAppType;
  integrationId: string;
  repositoryId: number;
};

type GitHubRepositoryVerificationTokenEntry = GitHubRepositoryVerificationTokenScope & {
  token: string;
  expiresAtMs: number;
};

export type GitHubRepositoryVerificationTokenCacheScope = {
  installationId?: string;
  appType?: GitHubAppType;
  integrationId?: string;
  repositoryId?: number;
};

const repositoryVerificationTokenCache = new Map<string, GitHubRepositoryVerificationTokenEntry>();

function normalizeVerificationAppType(appType: GitHubAppType): GitHubAppType {
  return appType === 'lite' ? 'lite' : 'standard';
}

function repositoryVerificationTokenCacheKey(
  scope: GitHubRepositoryVerificationTokenScope
): string {
  return [
    scope.installationId,
    normalizeVerificationAppType(scope.appType),
    scope.integrationId,
    String(scope.repositoryId),
  ].join('\u0000');
}

function readRepositoryVerificationTokenCache(
  scope: GitHubRepositoryVerificationTokenScope,
  now: number
): string | null {
  const key = repositoryVerificationTokenCacheKey(scope);
  const entry = repositoryVerificationTokenCache.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= now) {
    repositoryVerificationTokenCache.delete(key);
    return null;
  }
  repositoryVerificationTokenCache.delete(key);
  repositoryVerificationTokenCache.set(key, entry);
  return entry.token;
}

function writeRepositoryVerificationTokenCache(
  scope: GitHubRepositoryVerificationTokenScope,
  tokenData: InstallationToken,
  now: number
): void {
  if (!tokenData.expires_at) return;
  const expiresAtMs = Date.parse(tokenData.expires_at);
  if (!Number.isFinite(expiresAtMs)) return;
  const safetyDeadlineMs = expiresAtMs - GITHUB_REPO_VERIFICATION_TOKEN_EXPIRY_BUFFER_MS;
  if (safetyDeadlineMs <= now) return;
  const cacheExpiresAtMs = Math.min(
    now + GITHUB_REPO_VERIFICATION_TOKEN_CACHE_TTL_MS,
    safetyDeadlineMs
  );
  if (cacheExpiresAtMs <= now) return;

  const normalizedScope: GitHubRepositoryVerificationTokenScope = {
    ...scope,
    appType: normalizeVerificationAppType(scope.appType),
  };
  const key = repositoryVerificationTokenCacheKey(normalizedScope);
  repositoryVerificationTokenCache.delete(key);
  repositoryVerificationTokenCache.set(key, {
    ...normalizedScope,
    token: tokenData.token,
    expiresAtMs: cacheExpiresAtMs,
  });

  if (repositoryVerificationTokenCache.size <= GITHUB_REPO_VERIFICATION_TOKEN_CACHE_MAX_ENTRIES) {
    return;
  }
  for (const [entryKey, entry] of repositoryVerificationTokenCache) {
    if (entry.expiresAtMs <= now) {
      repositoryVerificationTokenCache.delete(entryKey);
    }
  }
  while (repositoryVerificationTokenCache.size > GITHUB_REPO_VERIFICATION_TOKEN_CACHE_MAX_ENTRIES) {
    const oldestKey = repositoryVerificationTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    repositoryVerificationTokenCache.delete(oldestKey);
  }
}

/**
 * Removes cached repository-verification installation tokens. Called with no scope, it clears
 * every entry; otherwise it removes only entries matching the supplied fields.
 */
export function invalidateGitHubRepositoryVerificationTokenCache(
  scope?: GitHubRepositoryVerificationTokenCacheScope
): void {
  if (!scope) {
    repositoryVerificationTokenCache.clear();
    return;
  }
  const normalizedAppType =
    scope.appType === undefined ? undefined : normalizeVerificationAppType(scope.appType);
  for (const [key, entry] of repositoryVerificationTokenCache) {
    if (scope.installationId !== undefined && entry.installationId !== scope.installationId) {
      continue;
    }
    if (normalizedAppType !== undefined && entry.appType !== normalizedAppType) continue;
    if (scope.integrationId !== undefined && entry.integrationId !== scope.integrationId) continue;
    if (scope.repositoryId !== undefined && entry.repositoryId !== scope.repositoryId) continue;
    repositoryVerificationTokenCache.delete(key);
  }
}

export async function verifyGitHubInstallationRepository(params: {
  installationId: string;
  integrationId: string;
  appType: GitHubAppType;
  repositoryId: number;
  repositoryFullName: string;
}) {
  const { installationId, integrationId, appType, repositoryId, repositoryFullName } = params;
  const [owner, repo, extra] = repositoryFullName.split('/');
  if (!owner || !repo || extra !== undefined) return false;
  const normalizedAppType = normalizeVerificationAppType(appType);
  const cacheScope: GitHubRepositoryVerificationTokenScope = {
    installationId,
    appType: normalizedAppType,
    integrationId,
    repositoryId,
  };
  const signal = AbortSignal.timeout(4000);

  const reposGet = async (token: string) => {
    const octokit = await installationOctokit(installationId, token);
    return await octokit.repos.get({ owner, repo, request: { signal } });
  };

  try {
    await assertGitHubInstallationRuntimeAuthorized(
      installationId,
      appType,
      integrationId,
      'workflow'
    );

    const cachedToken = readRepositoryVerificationTokenCache(cacheScope, Date.now());
    let token = cachedToken;
    let freshToken: InstallationToken | null = null;
    if (token === null) {
      freshToken = await generateGitHubInstallationTokenForMaintenance(
        installationId,
        appType,
        signal,
        [repositoryId]
      );
      token = freshToken.token;
    }

    try {
      const { data } = await reposGet(token);
      if (freshToken !== null) {
        writeRepositoryVerificationTokenCache(cacheScope, freshToken, Date.now());
      }
      return data.id === repositoryId && data.full_name === repositoryFullName;
    } catch (error) {
      if (cachedToken !== null && isHttpError(error)) {
        const rateLimit = toGitHubRateLimitError(error);
        if (rateLimit) throw rateLimit;
        if (error.status === 401) {
          invalidateGitHubRepositoryVerificationTokenCache(cacheScope);
          const retryToken = await generateGitHubInstallationTokenForMaintenance(
            installationId,
            appType,
            signal,
            [repositoryId]
          );
          try {
            const { data } = await reposGet(retryToken.token);
            writeRepositoryVerificationTokenCache(cacheScope, retryToken, Date.now());
            return data.id === repositoryId && data.full_name === repositoryFullName;
          } catch (retryError) {
            if (retryError instanceof GitHubRuntimeAuthorizationError) throw retryError;
            const retryRateLimit = toGitHubRateLimitError(retryError);
            if (retryRateLimit) throw retryRateLimit;
            if (isHttpError(retryError) && [401, 403, 404, 422].includes(retryError.status)) {
              return false;
            }
            throw retryError;
          }
        }
        if ([403, 404, 422].includes(error.status)) {
          invalidateGitHubRepositoryVerificationTokenCache(cacheScope);
        }
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof GitHubRuntimeAuthorizationError) {
      invalidateGitHubRepositoryVerificationTokenCache({
        installationId,
        appType: normalizedAppType,
        integrationId,
      });
      return false;
    }
    const rateLimit = toGitHubRateLimitError(error);
    if (rateLimit) throw rateLimit;
    if (isHttpError(error) && [401, 403, 404, 422].includes(error.status)) return false;
    throw error;
  }
}

export async function deleteGitHubInstallation(
  installationId: string,
  appType: GitHubAppType = 'standard'
): Promise<void> {
  // A local stack runs on the fixture app, and deleting its installation takes every forge fixture
  // offline. The guard runs before the credentials are read, so no request leaves Kilo.
  assertGitHubInstallationDeletable(installationId);
  const credentials = await getGitHubAppCredentials(appType);

  if (!credentials.appId || !credentials.privateKey) {
    throw new Error(`GitHub ${appType} App credentials not configured`);
  }

  const auth = createAppAuth({
    appId: credentials.appId,
    privateKey: credentials.privateKey,
  });

  const { token } = await auth({ type: 'app' });
  const octokit = createGitHubOctokit({ auth: token });

  await octokit.apps.deleteInstallation({
    installation_id: parseInt(installationId),
  });
  invalidateGitHubRepositoryVerificationTokenCache({
    installationId,
    appType: normalizeVerificationAppType(appType),
  });
}

export async function verifyAndDeleteGitHubOrganizationInstallation(params: {
  installationId: string;
  accountId: string;
  appType: GitHubAppType;
}): Promise<void> {
  assertGitHubInstallationDeletable(params.installationId);
  const credentials = await getGitHubAppCredentials(params.appType);
  if (!credentials.appId || !credentials.privateKey)
    throw new Error('GitHub App credentials unavailable');
  const installationId = Number(params.installationId);
  const accountId = Number(params.accountId);
  if (!Number.isSafeInteger(installationId) || !Number.isSafeInteger(accountId)) {
    throw new Error('GitHub installation identity unavailable');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const auth = createAppAuth({ appId: credentials.appId, privateKey: credentials.privateKey });
    const { token } = await auth({ type: 'app' });
    const octokit = createGitHubOctokit({ auth: token });
    const installation = await octokit.apps.getInstallation({
      installation_id: installationId,
      request: { signal: controller.signal },
    });
    const account = installation.data.account;
    if (
      installation.data.id !== installationId ||
      account?.id !== accountId ||
      !account ||
      !('type' in account) ||
      account.type !== 'Organization' ||
      (installation.data.app_id !== undefined &&
        installation.data.app_id.toString() !== credentials.appId)
    ) {
      throw new Error('GitHub installation identity mismatch');
    }
    const deleted = await octokit.apps.deleteInstallation({
      installation_id: installationId,
      request: { signal: controller.signal },
    });
    if (deleted.status !== 204) throw new Error('GitHub installation deletion not confirmed');
    invalidateGitHubRepositoryVerificationTokenCache({
      installationId: params.installationId,
      appType: normalizeVerificationAppType(params.appType),
    });
  } finally {
    clearTimeout(timeout);
  }
}

type GitHubRepository = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  created_at: string;
};

type GitHubBranch = {
  name: string;
  isDefault: boolean;
};

/**
 * One paged read of the repositories an app installation can reach.
 *
 * Both callers mint their own token, so this takes the authenticated client and
 * keeps the archived filter, the projection and the stop condition in one place.
 */
async function listInstallationRepositories(
  octokit: Octokit,
  signal?: AbortSignal
): Promise<GitHubRepository[]> {
  const perPage = 100;
  const context = 'repository listing';
  const budget = new GitHubListingBudget(context);
  const requestSignal = signal ? AbortSignal.any([budget.signal, signal]) : budget.signal;

  try {
    const repositories: GitHubRepository[] = [];
    let page = 1;

    while (true) {
      signal?.throwIfAborted();
      const { data } = await withListingDeadline(budget, () =>
        octokit.apps.listReposAccessibleToInstallation({
          per_page: perPage,
          page,
          request: { signal: requestSignal },
        })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data.repositories)));

      repositories.push(
        ...data.repositories
          .filter(repository => !repository.archived)
          .map(repository => ({
            id: repository.id,
            name: repository.name,
            full_name: repository.full_name,
            private: repository.private,
            created_at: repository.created_at ?? new Date().toISOString(),
          }))
      );

      if (data.repositories.length === 0) break;
      const isLastPage = data.repositories.length < perPage;
      checkGitHubPaginationBounds(page, repositories.length, context);
      if (isLastPage) break;
      page++;
    }

    return repositories;
  } finally {
    budget.dispose();
  }
}

export async function fetchGitHubRepositories(
  installationId: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  repositoryId?: number
): Promise<GitHubRepository[]> {
  const tokenData = await generateGitHubInstallationToken(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    undefined,
    repositoryId
  );
  return listInstallationRepositories(await installationOctokit(installationId, tokenData.token));
}

export async function fetchGitHubRepositoriesForMaintenance(
  installationId: string,
  appType: GitHubAppType,
  signal?: AbortSignal
): Promise<GitHubRepository[]> {
  signal?.throwIfAborted();
  const tokenData = await generateGitHubInstallationTokenForMaintenance(
    installationId,
    appType,
    signal
  );
  signal?.throwIfAborted();
  const octokit = await installationOctokit(installationId, tokenData.token);
  return listInstallationRepositories(octokit, signal);
}

function repositoryMovedOrRenamedError(repositoryFullName: string): Error {
  return new Error(
    `GitHub repository ${repositoryFullName} moved or was renamed. The shared egress does not follow redirects; use the current repository name.`
  );
}

export async function fetchGitHubBranches(
  installationId: string,
  repositoryFullName: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow'
): Promise<GitHubBranch[]> {
  const tokenData = await generateGitHubInstallationToken(
    installationId,
    appType,
    expectedIntegrationId,
    purpose
  );
  const octokit = await installationOctokit(installationId, tokenData.token);

  const [owner, repo] = repositoryFullName.split('/');

  const repoResponse = await octokit.repos.get({ owner, repo }).catch((error: unknown) => {
    if (isHttpError(error) && error.status >= 300 && error.status < 400) {
      throw repositoryMovedOrRenamedError(repositoryFullName);
    }
    throw error;
  });
  if (repoResponse.status >= 300 && repoResponse.status < 400) {
    throw repositoryMovedOrRenamedError(repositoryFullName);
  }
  const defaultBranch = repoResponse.data?.default_branch;
  if (!defaultBranch) {
    throw repositoryMovedOrRenamedError(repositoryFullName);
  }

  const branches: GitHubBranch[] = [];
  const perPage = 100;
  const context = 'branch listing';
  const budget = new GitHubListingBudget(context);

  try {
    let page = 1;

    while (true) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.repos.listBranches({
          owner,
          repo,
          per_page: perPage,
          page,
          request: { signal: budget.signal },
        })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));

      branches.push(
        ...data.map(branch => ({
          name: branch.name,
          isDefault: branch.name === defaultBranch,
        }))
      );

      if (data.length === 0) break;
      const isLastPage = data.length < perPage;
      checkGitHubPaginationBounds(page, branches.length, context);
      if (isLastPage) break;
      page++;
    }
  } finally {
    budget.dispose();
  }

  return branches;
}

/**
 * The installation's current details, read with an App JWT. GitHub applies an organization's IP
 * allow list to the App's own requests too, so an installation of an enrolled organization reads
 * through the shared egress; a user-owned installation stays direct.
 */
export async function fetchGitHubInstallationDetails(
  installationId: string,
  appType: GitHubAppType = 'standard'
): Promise<{
  id: number;
  account: {
    id: number;
    login: string;
    type: string;
  };
  repository_selection: string;
  permissions: Record<string, string>;
  events: string[];
  created_at: string;
}> {
  const credentials = await getGitHubAppCredentials(appType);

  if (!credentials.appId || !credentials.privateKey) {
    throw new Error(`GitHub ${appType} App credentials not configured`);
  }

  const auth = createAppAuth({
    appId: credentials.appId,
    privateKey: credentials.privateKey,
  });

  const { token } = await auth({ type: 'app' });
  const octokit = createGitHubOctokit({
    auth: token,
    egress: await gitHubEgressFetchForInstallation(installationId),
  });

  const { data } = await octokit.apps.getInstallation({
    installation_id: parseInt(installationId),
  });

  return {
    id: data.id,
    account: {
      id: data.account?.id ?? 0,
      login: (data.account as { login?: string })?.login ?? '',
      type: (data.account as { type?: string })?.type ?? 'User',
    },
    repository_selection: data.repository_selection ?? 'all',
    permissions: data.permissions as Record<string, string>,
    events: data.events ?? [],
    created_at: data.created_at,
  };
}

const GitHubRepositoryByIdSchema = z.object({
  id: z.number(),
  name: z.string().min(1),
  full_name: z.string().min(1),
  private: z.boolean(),
});

/**
 * Fetches a single repository's authoritative live metadata by immutable numeric GitHub ID so
 * out-of-order `repository.renamed` webhook deliveries cannot regress newer cached names.
 * Returns null when the repository no longer exists or is no longer accessible to the installation.
 */
export async function fetchGitHubRepositoryById(
  installationId: string,
  repositoryId: number,
  appType: GitHubAppType = 'standard'
): Promise<{
  id: number;
  name: string;
  full_name: string;
  private: boolean;
} | null> {
  // Webhook routing already verified the signature and installation routability/sharing; use the
  // maintenance token path so agent_only and multi-workflow shared installations work too.
  const tokenData = await generateGitHubInstallationTokenForMaintenance(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);
  try {
    const response = await octokit.request('GET /repositories/{repository_id}', {
      repository_id: repositoryId,
    });
    return GitHubRepositoryByIdSchema.parse(response.data);
  } catch (error) {
    if (isHttpError(error) && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Used to show that Kilo is reviewing a PR (e.g., 👀 eyes reaction).
 */
export async function addReactionToPR(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  reaction: 'eyes' | '+1' | '-1' | 'laugh' | 'confused' | 'heart' | 'hooray' | 'rocket',
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<void> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );

  await octokit.reactions.createForIssue({
    owner,
    repo,
    issue_number: prNumber,
    content: reaction,
  });
}

/**
 * Creates a new top-level comment on a PR (issue comment).
 */
export async function createPRComment(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<void> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );

  await octokit.issues.createComment({
    owner,
    repo,
    issue_number: prNumber,
    body,
  });

  logExceptInTest('[createPRComment] Created comment', { owner, repo, prNumber });
}

/**
 * Checks whether a comment containing the given marker already exists on a PR.
 * Reads at most MAX_KILO_REVIEW_COMMENT_PAGES pages from both ends of the
 * comment list and counts comments attributed to the Kilo GitHub App only.
 */
export async function hasPRCommentWithMarker(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  marker: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<boolean> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );
  const appId = String((await getGitHubAppCredentials(appType)).appId);

  const { comments, reachedScanLimit } = await scanPRIssueComments(octokit, owner, repo, prNumber);

  const found = comments.some(c => c.body?.includes(marker) && isAuthoredByApp(c, appId));

  logExceptInTest('[hasPRCommentWithMarker] Scanned comments', {
    owner,
    repo,
    prNumber,
    scannedComments: comments.length,
    found,
    reachedScanLimit,
  });

  return found;
}

/**
 * Returns the permission string ('admin' | 'maintain' | 'write' | 'read' | 'none') or null
 * when GitHub gives a definitive non-answer: the collaborator is unknown (404), GitHub
 * reports a permission outside the known set, a 403 or 422 from the token mint or the
 * lookup, or the installation is unavailable (the mint answers 404 or the runtime
 * authorization rejects the installation). Rate limits are thrown as typed
 * {@link GitHubRateLimitError}s so callers can surface the reset time; other thrown
 * failures — App-credential rejections (typed
 * {@link GitHubCredentialRejectionError}), installation-token rejections on the
 * lookup (raw 401), server errors, and network failures — are thrown so callers
 * can decide whether to retry rather than treating a temporary failure as a
 * denial.
 */
export type CollaboratorPermission = 'admin' | 'maintain' | 'write' | 'read' | 'none';

const KNOWN_PERMISSIONS = new Set<string>(['admin', 'maintain', 'write', 'read', 'none']);

export async function getCollaboratorPermissionLevel(
  installationId: string,
  owner: string,
  repo: string,
  username: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string
): Promise<CollaboratorPermission | null> {
  let tokenData: InstallationToken;
  try {
    tokenData = await generateGitHubInstallationToken(
      installationId,
      appType,
      expectedIntegrationId
    );
  } catch (error) {
    // GitHub answers the token mint for an installation it no longer exposes
    // (removed or suspended) with a 404; without a token this App cannot query
    // collaborators at all, so that is a definitive null.
    if (isHttpError(error) && error.status === 404) return null;
    // A rejected installation runtime authorization means no installation is
    // connected for this request — a definitive "no installation connected"
    // answer, not something to retry.
    if (error instanceof GitHubRuntimeAuthorizationError) return null;
    // 429 and rate-shaped 403s are typed rate-limit failures so callers can
    // surface the reset time.
    const rateLimit = toGitHubRateLimitError(error);
    if (rateLimit) throw rateLimit;
    // A 401 means the App credentials were rejected — Kilo's own failure, not
    // a permission answer — so it must not settle the check as a denial. A
    // fresh mint cannot clear it (the same credentials are sent again), so it
    // is typed as a persistent configuration failure callers do not retry.
    if (isHttpError(error) && error.status === 401) {
      warnExceptInTest('[getCollaboratorPermissionLevel] Installation token mint failed', {
        installationId,
        owner,
        repo,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new GitHubCredentialRejectionError(error);
    }
    // Any other 4xx (403 the installation cannot query collaborators, 422) is
    // a definitive non-answer, not something to retry.
    if (isHttpError(error) && error.status >= 400 && error.status < 500) return null;
    warnExceptInTest('[getCollaboratorPermissionLevel] Installation token mint failed', {
      installationId,
      owner,
      repo,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const octokit = await installationOctokit(installationId, tokenData.token);

  try {
    const { data } = await octokit.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username,
    });

    if (KNOWN_PERMISSIONS.has(data.permission)) {
      // Safe: value validated against the known set above
      return data.permission as CollaboratorPermission;
    }
    return null;
  } catch (error) {
    // GitHub answers for an unknown collaborator (or a repository the
    // installation cannot reach) with a 404; that is a definitive null.
    if (isHttpError(error) && error.status === 404) return null;
    // 429 and rate-shaped 403s are typed rate-limit failures so callers can
    // surface the reset time.
    const rateLimit = toGitHubRateLimitError(error);
    if (rateLimit) throw rateLimit;
    // A 401 means the installation token was rejected — the permission was
    // never evaluated, so it must not settle the check as a denial. Unlike the
    // mint 401 this is not a credential-rejection class: a fresh mint can
    // clear it (the installation token, not the App credentials, was
    // refused), so the raw error is rethrown and stays retryable.
    if (isHttpError(error) && error.status === 401) {
      warnExceptInTest('[getCollaboratorPermissionLevel] Collaborator lookup failed', {
        owner,
        repo,
        username,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    // Any other 4xx (403 the installation cannot query collaborators, 422) is
    // a definitive non-answer, not something to retry.
    if (isHttpError(error) && error.status >= 400 && error.status < 500) return null;
    warnExceptInTest('[getCollaboratorPermissionLevel] Collaborator lookup failed', {
      owner,
      repo,
      username,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function replyToReviewComment(
  installationId: string,
  owner: string,
  repo: string,
  pullNumber: number,
  commentId: number,
  body: string,
  appType: GitHubAppType = 'standard'
): Promise<void> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  await octokit.pulls.createReplyForReviewComment({
    owner,
    repo,
    pull_number: pullNumber,
    comment_id: commentId,
    body,
  });
}

const GitHubOAuthErrorResponseSchema = z.object({
  error: z.string().min(1),
});

/**
 * Used during installation request flow to identify the GitHub user.
 *
 * @param codeVerifier - The PKCE code verifier, required when the
 *   authorization request that produced `code` included a code_challenge
 *   (as `beginConnection` does). GitHub rejects redemption of such a code
 *   with `invalid_grant` if the verifier isn't sent.
 *
 * Exchanges directly with GitHub's token endpoint rather than through
 * `@octokit/oauth-methods`' `exchangeWebFlowCode`: that library never
 * forwards a supplied `codeVerifier` to GitHub for `clientType:
 * 'github-app'` (confirmed against the installed package — no
 * code_verifier/codeVerifier reference exists anywhere in it), which
 * silently broke every PKCE-bound exchange. This mirrors
 * `exchangeGitHubUserAuthorizationCode` in `user-authorization.ts`, which
 * already exchanges directly and already works correctly.
 */
export async function exchangeGitHubOAuthCode(
  code: string,
  appType: GitHubAppType = 'standard',
  codeVerifier?: string,
  redirectUri?: string
): Promise<{
  id: string;
  login: string;
  accessToken: string;
}> {
  const credentials = await getGitHubAppCredentials(appType);

  if (!credentials.clientId || !credentials.clientSecret) {
    throw new Error(`Missing GitHub ${appType} App credentials`);
  }

  let response: Response;
  try {
    response = await fetch(buildGitHubOAuthAccessTokenUrl(), {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        grant_type: 'authorization_code',
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      }),
    });
  } catch (error) {
    logExceptInTest('[exchangeGitHubOAuthCode] Token exchange request failed');
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    throw new Error('GitHub OAuth token exchange request failed');
  }
  if (!response.ok) {
    throw new Error(`GitHub OAuth code exchange failed (${response.status})`);
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch {
    throw new Error('GitHub OAuth code exchange returned a non-JSON response');
  }
  // GitHub's token endpoint returns HTTP 200 with an `error` body for OAuth
  // failures like invalid_grant (missing/invalid code_verifier, expired or
  // already-used code), not a non-2xx status.
  const errorBody = GitHubOAuthErrorResponseSchema.safeParse(responseBody);
  if (errorBody.success) {
    throw new Error('GitHub OAuth code exchange failed');
  }
  const parsedToken = GitHubOAuthAccessTokenResponseSchema.safeParse(responseBody);
  if (!parsedToken.success) {
    throw new Error('GitHub OAuth code exchange returned an invalid token response');
  }

  const accessToken = parsedToken.data.access_token;

  const octokit = createGitHubOctokit({ auth: accessToken });

  const { data: githubUser } = await octokit.rest.users
    .getAuthenticated({ request: { signal: AbortSignal.timeout(10_000) } })
    .catch((error: unknown) => {
      const message = 'GitHub OAuth authenticated user lookup failed';
      if (isHttpError(error)) {
        throw Object.assign(new Error(`${message} (${error.status})`), { status: error.status });
      }
      throw new Error(message);
    });

  return {
    id: githubUser.id.toString(),
    login: githubUser.login,
    accessToken,
  };
}

const KILO_REVIEW_COMMENTS_PER_PAGE = 100;
const MAX_KILO_REVIEW_COMMENT_PAGES = 5;
const MAX_PR_INLINE_COMMENT_BODY_BYTES = 512 * 1024;

type PRIssueComment = {
  id: number;
  body?: string | null;
  updated_at: string;
  performed_via_github_app?: { id?: number | string } | null;
};

type GitHubAppAuthorship = { performed_via_github_app?: { id?: number | string | null } | null };

/**
 * Reports whether the app that owns this credential created the comment.
 * GitHub returns the app id as a number, so compare the string forms.
 */
function isAuthoredByApp(comment: GitHubAppAuthorship, appId: string): boolean {
  return String(comment.performed_via_github_app?.id ?? '') === appId;
}

/**
 * Reads pull-request issue comments from both ends of the list within the
 * MAX_KILO_REVIEW_COMMENT_PAGES budget: the first pages and the last pages.
 * GitHub returns issue comments oldest first and accepts no ordering
 * parameter, so a bounded scan has to choose which pages to skip. The comments
 * Kilo writes once and then maintains in place — the review summary and the
 * billing notice — stay where they were created, near the oldest end, while
 * the newest discussion stays at the end; reading only one end would miss one
 * of them. `reachedScanLimit` reports that older comments were not read.
 */
async function scanPRIssueComments(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number
): Promise<{ comments: PRIssueComment[]; reachedScanLimit: boolean }> {
  const base = {
    owner,
    repo,
    issue_number: prNumber,
    per_page: KILO_REVIEW_COMMENTS_PER_PAGE,
  };

  // One walk shares one signal and deadline: every page of this scan is charged to the same
  // total duration.
  const budget = new GitHubListingBudget('PR issue-comment scan');

  try {
    const firstResponse = await withListingDeadline(budget, () =>
      octokit.issues.listComments({ ...base, page: 1, request: { signal: budget.signal } })
    );
    budget.retain(Buffer.byteLength(JSON.stringify(firstResponse.data)));
    const lastPage = lastLinkedPage(firstResponse.headers.link) ?? 1;
    const comments: PRIssueComment[] = [...firstResponse.data];

    if (lastPage <= MAX_KILO_REVIEW_COMMENT_PAGES) {
      for (let page = 2; page <= lastPage; page++) {
        const { data } = await withListingDeadline(budget, () =>
          octokit.issues.listComments({ ...base, page, request: { signal: budget.signal } })
        );
        budget.retain(Buffer.byteLength(JSON.stringify(data)));
        comments.push(...data);
      }
      return { comments, reachedScanLimit: false };
    }

    const pagesAfterTheFirst = MAX_KILO_REVIEW_COMMENT_PAGES - 1;
    const headPages = Math.ceil(pagesAfterTheFirst / 2);
    const tailPages = pagesAfterTheFirst - headPages;

    for (let page = 2; page <= 1 + headPages; page++) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.issues.listComments({ ...base, page, request: { signal: budget.signal } })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));
      comments.push(...data);
    }
    for (let page = lastPage - tailPages + 1; page <= lastPage; page++) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.issues.listComments({ ...base, page, request: { signal: budget.signal } })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));
      comments.push(...data);
    }

    return { comments, reachedScanLimit: true };
  } finally {
    budget.dispose();
  }
}

/**
 * Looks for the canonical Kilo review summary marker in issue comments.
 */
export async function findKiloReviewComment(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<{ commentId: number; body: string } | null> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );
  const appId = String((await getGitHubAppCredentials(appType)).appId);

  const { comments, reachedScanLimit } = await scanPRIssueComments(octokit, owner, repo, prNumber);

  logExceptInTest('[findKiloReviewComment] Fetched comments', {
    owner,
    repo,
    prNumber,
    totalComments: comments.length,
  });

  const markedComments = comments.filter(
    c => c.body?.includes(REVIEW_SUMMARY_MARKER) && isAuthoredByApp(c, appId)
  );

  if (markedComments.length > 0) {
    const latestComment = markedComments.sort((a, b) => {
      return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
    })[0];
    logExceptInTest('[findKiloReviewComment] Found comment with marker', {
      owner,
      repo,
      prNumber,
      commentId: latestComment.id,
      markedCommentsCount: markedComments.length,
      detectionMethod: 'marker',
    });
    return { commentId: latestComment.id, body: latestComment.body || '' };
  }

  if (reachedScanLimit) {
    throw new Error('Kilo review comment lookup exceeded the safe issue-comment scan limit');
  }

  logExceptInTest('[findKiloReviewComment] No existing Kilo review comment found', {
    owner,
    repo,
    prNumber,
    totalComments: comments.length,
  });

  return null;
}

type PRIssueCommentDetail = {
  id: number;
  body?: string | null;
  issue_url?: string | null;
  performed_via_github_app?: { id?: number | string | null } | null;
};

function isKiloReviewCommentOnPullRequest(
  comment: PRIssueCommentDetail,
  owner: string,
  repo: string,
  prNumber: number,
  appId: string
): boolean {
  if (!isAuthoredByApp(comment, appId)) return false;
  if (!comment.body?.includes(REVIEW_SUMMARY_MARKER)) return false;
  if (typeof comment.issue_url !== 'string') return false;
  try {
    const parts = new URL(comment.issue_url).pathname.split('/').filter(Boolean);
    return (
      parts.length === 5 &&
      parts[0] === 'repos' &&
      parts[1]?.toLowerCase() === owner.toLowerCase() &&
      parts[2]?.toLowerCase() === repo.toLowerCase() &&
      parts[3] === 'issues' &&
      parts[4] === String(prNumber)
    );
  } catch {
    return false;
  }
}

/**
 * Reads one issue comment by id and returns its body only when it is still the
 * Kilo review summary comment for this pull request. A missing comment (404) or
 * one that fails authorship, marker, or PR-association validation is `null`.
 */
export async function readKiloReviewCommentIfFresh(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  commentId: number,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<{ commentId: number; body: string } | null> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );
  const appId = String((await getGitHubAppCredentials(appType)).appId);

  try {
    const { data } = await octokit.rest.issues.getComment({
      owner,
      repo,
      comment_id: commentId,
    });
    if (data.id !== commentId) return null;
    if (!isKiloReviewCommentOnPullRequest(data, owner, repo, prNumber, appId)) return null;
    return { commentId: data.id, body: data.body ?? '' };
  } catch (error) {
    if (isHttpError(error) && error.status === 404) return null;
    throw error;
  }
}

export async function updateKiloReviewComment(
  installationId: string,
  owner: string,
  repo: string,
  commentId: number,
  body: string,
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<void> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );

  await octokit.issues.updateComment({
    owner,
    repo,
    comment_id: commentId,
    body,
  });

  logExceptInTest('[updateKiloReviewComment] Updated comment', {
    owner,
    repo,
    commentId,
  });
}

/**
 * Fields the REST comment type omits but the API returns on every review comment.
 * `position` is absent, not null, for comments on lines that no longer exist.
 */
type ReviewCommentExtras = {
  position?: number | null;
  performed_via_github_app?: { id?: number | string | null } | null;
};

/**
 * Used to detect duplicates and track outdated inline comments.
 *
 * `authoredByKilo` reports whether this app identity created the comment, through the same
 * `isAuthoredByApp` predicate the summary readers use.
 */
export async function fetchPRInlineComments(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  appType: GitHubAppType = 'standard'
): Promise<
  Array<{
    id: number;
    path: string;
    line: number | null;
    body: string;
    isOutdated: boolean;
    authoredByKilo: boolean;
    user: { login: string };
  }>
> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);
  const appId = String((await getGitHubAppCredentials(appType)).appId);

  const comments: Array<{
    id: number;
    path: string;
    line: number | null;
    body: string;
    isOutdated: boolean;
    authoredByKilo: boolean;
    user: { login: string };
  }> = [];

  let reachedPageLimit = false;
  let reachedByteLimit = false;
  let storedBodyBytes = 0;

  // One walk shares one signal and deadline: every page of this listing is charged to the same
  // total duration.
  const budget = new GitHubListingBudget('PR inline comment listing');

  try {
    for (let page = 1; page <= MAX_KILO_REVIEW_COMMENT_PAGES; page++) {
      const { data } = await withListingDeadline(budget, () =>
        octokit.pulls.listReviewComments({
          owner,
          repo,
          pull_number: prNumber,
          per_page: KILO_REVIEW_COMMENTS_PER_PAGE,
          page,
          // Newest comments first, so a page or byte cap keeps the freshest
          // duplicate-detection hints and drops the oldest ones.
          sort: 'created',
          direction: 'desc',
          request: { signal: budget.signal },
        })
      );
      budget.retain(Buffer.byteLength(JSON.stringify(data)));
      const rows = data as Array<(typeof data)[number] & ReviewCommentExtras>;

      for (const c of rows) {
        const body = c.body.slice(0, MAX_INLINE_COMMENT_BODY_CHARS);
        storedBodyBytes += Buffer.byteLength(body);
        comments.push({
          id: c.id,
          path: c.path,
          line: c.line ?? null,
          body,
          isOutdated: c.position == null,
          authoredByKilo: isAuthoredByApp(c, appId),
          user: { login: c.user?.login ?? 'unknown' },
        });

        if (storedBodyBytes >= MAX_PR_INLINE_COMMENT_BODY_BYTES) {
          reachedByteLimit = true;
          break;
        }
      }

      if (reachedByteLimit || data.length < KILO_REVIEW_COMMENTS_PER_PAGE) break;
      reachedPageLimit = page === MAX_KILO_REVIEW_COMMENT_PAGES;
    }
  } finally {
    budget.dispose();
  }

  logExceptInTest('[fetchPRInlineComments] Fetched comments', {
    owner,
    repo,
    prNumber,
    totalComments: comments.length,
    reachedPageLimit,
    reachedByteLimit,
  });

  return comments;
}

export async function getPRHeadCommit(
  installationId: string,
  owner: string,
  repo: string,
  prNumber: number,
  appType: GitHubAppType = 'standard'
): Promise<string> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  const { data: pr } = await octokit.pulls.get({
    owner,
    repo,
    pull_number: prNumber,
  });

  logExceptInTest('[getPRHeadCommit] Got HEAD commit', {
    owner,
    repo,
    prNumber,
    headSha: pr.head.sha.substring(0, 8),
  });

  return pr.head.sha;
}

type GitHubRepositoryContent = {
  type?: string;
  content?: string;
  encoding?: string;
  sha?: string;
};

export function decodeGitHubBase64Content(content: string): string {
  return Buffer.from(content.replace(/\n/g, ''), 'base64').toString('utf8');
}

/**
 * Fetches a root text file from a repository at a specific ref.
 * Returns null for missing files, directories, or unsupported content responses.
 */
export async function fetchGitHubRootTextFileAtRef(params: {
  token: string;
  owner: string;
  repo: string;
  path: string;
  ref: string;
  /** Sends the read through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<string | null> {
  const { token, owner, repo, path, ref } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const encodedPath = encodeGitHubPath(path, 'content');

  try {
    const { data } = await octokit.request(`GET /repos/{owner}/{repo}/contents/${encodedPath}`, {
      owner,
      repo,
      ref,
      request: { signal: AbortSignal.timeout(10_000) },
    });

    if (Array.isArray(data)) return null;

    const content = data as GitHubRepositoryContent;
    if (content.type !== 'file' || content.encoding !== 'base64' || !content.content) {
      return null;
    }

    return decodeGitHubBase64Content(content.content);
  } catch (error) {
    if (isHttpError(error) && error.status === 404) {
      return null;
    }
    throw error;
  }
}

export async function fetchGitHubRepositoryDefaultBranch(params: {
  token: string;
  owner: string;
  repo: string;
  /** Sends the read through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<string> {
  const { token, owner, repo } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const { data } = await octokit.repos.get({
    owner,
    repo,
    request: { signal: AbortSignal.timeout(10_000) },
  });
  return data.default_branch;
}

export async function fetchGitHubRepositoryDefaultBranchSha(params: {
  token: string;
  owner: string;
  repo: string;
  /** Sends the reads through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<string> {
  const branch = await fetchGitHubRepositoryDefaultBranch(params);
  const octokit = createGitHubOctokit({ auth: params.token, egress: params.egress });
  return fetchGitHubBranchRefSha({
    octokit,
    owner: params.owner,
    repo: params.repo,
    branch,
    signal: AbortSignal.timeout(10_000),
  });
}

export async function fetchGitHubRepositorySize(params: {
  token: string;
  owner: string;
  repo: string;
  /** Sends the read through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<string | null> {
  const { token, owner, repo } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const { data } = await octokit.repos.get({ owner, repo });

  if (typeof data.size !== 'number') {
    return null;
  }

  return `${Math.round(data.size / 1024)} MiB`;
}

export async function createGitHubBranch(params: {
  token: string;
  owner: string;
  repo: string;
  branchName: string;
  baseBranch: string;
  /** Sends the calls through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<void> {
  const { token, owner, repo, branchName, baseBranch } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const baseSha = await fetchGitHubBranchRefSha({
    octokit,
    owner,
    repo,
    branch: baseBranch,
    signal: AbortSignal.timeout(10_000),
  });

  try {
    await octokit.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${branchName}`,
      sha: baseSha,
      request: { signal: AbortSignal.timeout(10_000) },
    });
  } catch (error) {
    if (
      isHttpError(error) &&
      error.status === 422 &&
      /reference already exists/i.test(error.message)
    ) {
      return;
    }
    throw error;
  }
}

export async function createOrUpdateGitHubRootTextFile(params: {
  token: string;
  owner: string;
  repo: string;
  path: string;
  branch: string;
  message: string;
  content: string;
  /** Sends the calls through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<void> {
  const { token, owner, repo, path, branch, message, content } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const encodedPath = encodeGitHubPath(path, 'content');
  let sha: string | undefined;

  try {
    const { data } = await octokit.request(`GET /repos/{owner}/{repo}/contents/${encodedPath}`, {
      owner,
      repo,
      ref: branch,
      request: { signal: AbortSignal.timeout(10_000) },
    });
    if (!Array.isArray(data)) {
      const existing = data as GitHubRepositoryContent;
      if (existing.type === 'file') {
        if (
          existing.encoding === 'base64' &&
          typeof existing.content === 'string' &&
          decodeGitHubBase64Content(existing.content) === content
        ) {
          return;
        }
        sha = existing.sha;
      }
    }
  } catch (error) {
    if (!isHttpError(error) || error.status !== 404) {
      throw error;
    }
  }

  await octokit.request(`PUT /repos/{owner}/{repo}/contents/${encodedPath}`, {
    owner,
    repo,
    branch,
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    ...(sha ? { sha } : {}),
    request: { signal: AbortSignal.timeout(10_000) },
  });
}

export async function createGitHubPullRequest(params: {
  token: string;
  owner: string;
  repo: string;
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
  /** Sends the calls through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<{ number: number; url: string }> {
  const { token, owner, repo, title, body, headBranch, baseBranch } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const { data } = await octokit.pulls.create({
    owner,
    repo,
    title,
    body,
    head: headBranch,
    base: baseBranch,
    request: { signal: AbortSignal.timeout(10_000) },
  });

  return { number: data.number, url: data.html_url };
}

export type GitHubHeadPullRequest = { number: number; url: string };

/**
 * Lists the repository's pull requests for a head branch, preferring the open
 * one; the API returns newest first.
 */
export async function fetchGitHubPullRequestForHeadBranch(params: {
  token: string;
  owner: string;
  repo: string;
  headBranch: string;
  /** Sends the read through the shared egress; absent keeps the direct path. */
  egress?: GitHubEgressFetch | null;
}): Promise<GitHubHeadPullRequest | null> {
  const { token, owner, repo, headBranch } = params;
  const octokit = createGitHubOctokit({ auth: token, egress: params.egress });
  const { data } = await octokit.pulls.list({
    owner,
    repo,
    state: 'all',
    head: `${owner}:${headBranch}`,
    per_page: 100,
    request: { signal: AbortSignal.timeout(10_000) },
  });

  const matching = data.filter(pull => pull.head.ref === headBranch);
  const pull = matching.find(candidate => candidate.state === 'open') ?? matching[0];
  return pull ? { number: pull.number, url: pull.html_url } : null;
}

export async function getGitHubReviewComment(
  installationId: string,
  owner: string,
  repo: string,
  commentId: number,
  appType: GitHubAppType = 'standard'
): Promise<{
  id: number;
  body: string;
  userLogin: string | null;
  /** GitHub account type of the comment author: 'User' | 'Bot' | 'Organization'. */
  userType: string | null;
  /** Numeric GitHub user id of the comment author; survives an App rename. */
  userId: number | null;
  inReplyToId: number | null;
} | null> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  try {
    const { data } = await octokit.pulls.getReviewComment({
      owner,
      repo,
      comment_id: commentId,
    });
    return {
      id: data.id,
      body: data.body,
      userLogin: data.user?.login ?? null,
      userType: data.user?.type ?? null,
      userId: data.user?.id ?? null,
      inReplyToId: data.in_reply_to_id ?? null,
    };
  } catch (error) {
    if (isHttpError(error) && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Whether the error is a GitHub HTTP answer. An egress refusal or transport failure is not: it
 * carries a status of its own, but it says nothing about the repository's existence or the
 * caller's permission, so callers must not read it as a definitive GitHub answer.
 */
function isHttpError(error: unknown): error is { status: number; message: string } {
  return (
    !(error instanceof GitHubEgressError) &&
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number'
  );
}

export type AssociatedPullRequest = {
  number: number;
  htmlUrl: string;
  state: 'open' | 'closed' | 'merged' | 'draft';
  title: string;
  headSha: string;
  updatedAt: string; // ISO
  createdAt?: string;
  /**
   * `owner/name` of the PR's base repository, as reported by GitHub. Used to
   * verify that a session's stored link actually names this repository rather
   * than trusting the branch name alone. `fetchPullRequestByNumber` always
   * populates it; it is optional so callers that only need the previous fields
   * keep compiling, and the identity helper treats its absence as no evidence.
   */
  baseRepoFullName?: string;
  /**
   * `owner/name` of the PR's head repository, as reported by GitHub. Empty when
   * the head repository is gone (for example a deleted fork); a fork or another
   * repository never satisfies the session-repo check.
   */
  headRepoFullName?: string;
  /** Branch the PR was opened from, as reported by GitHub. */
  headRef?: string;
  baseSha?: string;
  /** Branch the PR targets, as reported by GitHub. */
  baseRef?: string;
  mergeable?: boolean | null;
  mergeableState?: string | null;
  stackNumber?: number | null;
  stackPosition?: number | null;
  stackSize?: number | null;
  /**
   * SHAs of the PR's commits. Populated only when the caller passes
   * `includeCommits` and the session SHA is not already the PR head. `undefined`
   * means "not fetched", not "no commits". The walk is capped at
   * `MAX_COMMIT_PAGES` pages so a very large PR cannot turn one refresh into
   * hundreds of sequential GitHub calls.
   */
  commitShas?: string[];
};

/**
 * Bound on the commit pages walked when a session head SHA is not the PR head.
 * 100 commits per page, so at most 1 + `MAX_COMMIT_PAGES` GitHub calls. A
 * session SHA beyond this window is treated as unverified (no PR shown) rather
 * than paging through thousands of commits.
 */
const MAX_COMMIT_PAGES = 10;
const COMMITS_PER_PAGE = 100;

/**
 * Thrown when GitHub returns a rate-limit response. The caller can surface
 * `resetAt` to the user so they know when to retry.
 */
export class GitHubRateLimitError extends Error {
  public readonly resetAt: Date;
  constructor(resetAt: Date) {
    super(`GitHub rate limited until ${resetAt.toISOString()}`);
    this.name = 'GitHubRateLimitError';
    this.resetAt = resetAt;
  }
}

/**
 * Thrown when a GraphQL response body reports a top-level `errors` list or
 * omits data the caller asked for. GitHub answers those with HTTP 200, so
 * without this the failed read would look like a definite answer and callers
 * would store it as one.
 */
export class GitHubGraphQlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubGraphQlError';
  }
}

/**
 * Thrown when GitHub rejects the App credentials with a 401 on the
 * installation-token mint in {@link getCollaboratorPermissionLevel}. A mint
 * 401 means the App ID or private key Kilo configured is not accepted, a
 * persistent Kilo-side configuration failure that no retry or fresh mint can
 * clear, so callers classify it as configuration instead of retrying. A 401 on
 * the collaborator lookup is NOT wrapped: there a fresh mint can clear the
 * rejection (the installation token was refused, not the App credentials), so
 * the lookup rethrows the raw error and callers may retry.
 */
export class GitHubCredentialRejectionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'GitHubCredentialRejectionError';
    this.cause = cause;
  }
}

export function isGitHubCredentialRejection(error: unknown): boolean {
  return error instanceof GitHubCredentialRejectionError;
}

function getResponseHeader(error: unknown, name: string): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const response = (error as { response?: { headers?: Record<string, unknown> } }).response;
  const headers = response?.headers;
  if (!headers) return undefined;
  const value = headers[name] ?? headers[name.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}

function retryAfterDeadlineMs(error: unknown, now: number): number | null {
  const header = getResponseHeader(error, 'retry-after')?.trim();
  if (!header) return null;
  // A bare number is a delta in seconds; anything else is an HTTP date.
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isFinite(seconds) ? now + seconds * 1000 : null;
  }
  const timestamp = Date.parse(header);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function primaryResetDeadlineMs(error: unknown): number | null {
  // The primary reset only applies once the quota is exhausted; otherwise the
  // future reset of a still-usable quota would over-wait secondary limits.
  if (getResponseHeader(error, 'x-ratelimit-remaining') !== '0') return null;
  const resetHeader = getResponseHeader(error, 'x-ratelimit-reset');
  if (!resetHeader) return null;
  const resetSeconds = Number(resetHeader);
  if (!Number.isFinite(resetSeconds) || resetSeconds <= 0) return null;
  return resetSeconds * 1000;
}

function parseRateLimitResetAt(error: unknown, now = Date.now()): Date {
  const deadlines = [retryAfterDeadlineMs(error, now), primaryResetDeadlineMs(error)].filter(
    (deadline): deadline is number =>
      deadline !== null && Number.isFinite(new Date(deadline).getTime())
  );
  // Retry-After applies to secondary limits; the primary reset applies while
  // the quota is exhausted. When both apply, wait for the later deadline.
  // Without a usable signal, wait the documented minimum.
  if (deadlines.length === 0) return new Date(now + 60_000);
  return new Date(Math.max(...deadlines));
}

function getErrorMessage(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
}

/**
 * Is this GitHub failure a rate limit (primary, secondary, or abuse) rather
 * than a permission refusal? 403 carries both meanings, so callers that map
 * 403 to a permanent error must ask this first.
 */
export function isGitHubRateLimitError(error: unknown): boolean {
  if (!isHttpError(error)) return false;
  // 429 is unambiguously rate limiting.
  if (error.status === 429) return true;
  // `x-ratelimit-remaining: 0` signals the primary rate limit is exhausted
  // regardless of status.
  const remaining = getResponseHeader(error, 'x-ratelimit-remaining');
  if (remaining === '0') return true;
  // 403 is overloaded: it can mean rate/abuse limiting OR a plain permission
  // denial (e.g. installation lacks pull request access). A Retry-After header
  // is GitHub's secondary-limit signal even when the message omits the phrase.
  if (error.status === 403) {
    if (getResponseHeader(error, 'retry-after') !== undefined) return true;
    const message = getErrorMessage(error).toLowerCase();
    return (
      message.includes('rate limit') ||
      message.includes('secondary rate limit') ||
      message.includes('abuse')
    );
  }
  return false;
}

/**
 * Normalize a GitHub failure into the typed rate-limit error that callers
 * propagate across refresh legs. Returns `null` when the failure is not a rate
 * limit, and returns the existing error unchanged when it is already typed so
 * its deadline is not recomputed or lost.
 */
export function toGitHubRateLimitError(error: unknown): GitHubRateLimitError | null {
  if (error instanceof GitHubRateLimitError) return error;
  if (!isGitHubRateLimitError(error)) return null;
  return new GitHubRateLimitError(parseRateLimitResetAt(error));
}

// GraphQL reports rate limiting in a HTTP 200 body; scan every entry because
// the limiting error is not guaranteed to be first.
const GRAPHQL_RATE_LIMIT_CODES = new Set([
  'RATE_LIMITED',
  'SECONDARY_RATE_LIMIT',
  'ABUSE_DETECTION',
]);

export const graphQlEnvelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.unknown()).optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isRateLimitGraphQlError(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const codes: unknown[] = [entry.type];
  if (isRecord(entry.extensions)) codes.push(entry.extensions.code);
  return codes.some(
    code => typeof code === 'string' && GRAPHQL_RATE_LIMIT_CODES.has(code.toUpperCase())
  );
}

/**
 * GraphQL answers rate limits with HTTP 200, so there are no rate headers to
 * classify. Reuse the adapter's header parser against a synthetic 429 carrying
 * the response's actual headers to keep one deadline rule.
 */
export function graphQlRateLimitError(headers: unknown): GitHubRateLimitError | null {
  return toGitHubRateLimitError({
    status: 429,
    message: 'GitHub GraphQL rate limit',
    response: { headers },
  });
}

/**
 * Look up a pull request by its number using an installation token.
 *
 * Used by the stored-link-first refresh path: the session carries a concrete
 * PR URL, so we fetch that exact PR instead of searching by branch.
 *
 * @returns The PR, or `null` when the PR does not exist (or the repo is no
 *   longer accessible to this installation).
 * @throws {GitHubRateLimitError} when GitHub rate-limits the request.
 */
export async function fetchPullRequestByNumber(params: {
  installationId: number;
  owner: string;
  repo: string;
  number: number;
  appType: GitHubAppType;
  /**
   * When set, also fetch the PR's commit SHAs so a caller can verify a session
   * head SHA that is not the PR's current head (for example the session pushed
   * an earlier commit and later commits landed on the same branch).
   * Defaults to false to keep the common case to a single API call.
   */
  includeCommits?: boolean;
  /**
   * The session's reported head SHA. When it equals the PR's current head the
   * caller can accept the link from the head alone, so the commit walk is
   * skipped entirely. Without it (or when it differs) the walk runs, capped at
   * `MAX_COMMIT_PAGES`.
   */
  expectedHeadSha?: string | null;
  /**
   * Shared deadline for every GitHub request this call makes, including the
   * installation-token mint. Optional so existing callers keep their current
   * behaviour.
   */
  signal?: AbortSignal;
  expectedIntegrationId?: string;
  purpose?: GitHubRuntimePurpose;
}): Promise<AssociatedPullRequest | null> {
  const {
    installationId,
    owner,
    repo,
    number,
    appType,
    includeCommits = false,
    expectedHeadSha = null,
    signal,
    expectedIntegrationId,
    purpose = 'workflow',
  } = params;

  const requestOptions = signal ? { request: { signal } } : {};
  const tokenData = await generateGitHubInstallationToken(
    String(installationId),
    appType,
    expectedIntegrationId,
    purpose,
    signal
  ).catch((error: unknown) => {
    throw toGitHubRateLimitError(error) ?? error;
  });
  const octokit = await installationOctokit(String(installationId), tokenData.token);

  try {
    const { data: pr } = await octokit.pulls.get({
      owner,
      repo,
      pull_number: number,
      ...requestOptions,
    });

    const state: AssociatedPullRequest['state'] =
      pr.merged_at != null
        ? 'merged'
        : pr.state === 'open' && pr.draft
          ? 'draft'
          : pr.state === 'open'
            ? 'open'
            : 'closed';

    let commitShas: string[] | undefined;
    if (includeCommits) {
      const expected = expectedHeadSha?.trim().toLowerCase();
      const prHeadSha = pr.head.sha.trim().toLowerCase();
      // The session's SHA already is the PR head: `verifySessionPullRequestLink`
      // accepts it from the head alone, so no commit walk is needed. This keeps
      // the normal new-CLI refresh to a single GitHub call regardless of how
      // many commits the PR has grown to.
      if (!expected || expected !== prHeadSha) {
        commitShas = [];
        for (let page = 1; page <= MAX_COMMIT_PAGES; page += 1) {
          const { data } = await octokit.pulls.listCommits({
            owner,
            repo,
            pull_number: number,
            per_page: COMMITS_PER_PAGE,
            page,
            ...requestOptions,
          });
          for (const commit of data) {
            if (typeof commit.sha === 'string') commitShas.push(commit.sha);
          }
          if (data.length < COMMITS_PER_PAGE) break;
        }
      }
    }

    const stack = normalizeStackMetadata(
      (
        pr as typeof pr & {
          stack?: StackMetadataInput;
        }
      ).stack,
      pr.number
    );
    return {
      number: pr.number,
      htmlUrl: pr.html_url,
      state,
      title: pr.title,
      headSha: pr.head.sha,
      updatedAt: pr.updated_at,
      createdAt: pr.created_at,
      baseRepoFullName: pr.base.repo?.full_name ?? `${owner}/${repo}`,
      headRepoFullName: pr.head.repo?.full_name ?? '',
      headRef: pr.head.ref,
      baseSha: pr.base.sha,
      baseRef: pr.base.ref,
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      stackNumber: stack.number,
      stackPosition: stack.position,
      stackSize: stack.size,
      ...(commitShas ? { commitShas } : {}),
    };
  } catch (error) {
    const rateLimitError = toGitHubRateLimitError(error);
    if (rateLimitError) throw rateLimitError;
    if (isHttpError(error) && error.status === 404) {
      warnExceptInTest('[fetchPullRequestByNumber] PR not found or repo not accessible', {
        owner,
        repo,
        number,
      });
      return null;
    }
    throw error;
  }
}

/**
 * One open pull request a recovery sweep may reconsider.
 */
export type OpenPullRequest = {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
  authorId: number;
  authorLogin: string;
  authorAvatarUrl: string;
  authorType: string;
  labels: string[];
  headSha: string;
  headRef: string;
  headRepoFullName: string | null;
  headRepoCloneUrl: string | null;
  headRepoHtmlUrl: string | null;
  baseSha: string;
  baseRef: string;
  baseRepoId: number;
  baseRepoName: string;
  baseRepoFullName: string;
};

type GitHubPullRequestForRecovery = {
  number: number;
  title: string;
  body?: string | null;
  draft?: boolean | null;
  html_url: string;
  created_at: string;
  updated_at: string;
  user?: {
    id?: number | null;
    login?: string | null;
    avatar_url?: string | null;
    type?: string | null;
  } | null;
  labels?: Array<string | { name?: string | null }>;
  head: {
    sha: string;
    ref: string;
    repo?: {
      full_name?: string | null;
      clone_url?: string | null;
      html_url?: string | null;
    } | null;
  };
  base: {
    sha: string;
    ref: string;
    repo?: { id?: number | null; name?: string | null; full_name?: string | null } | null;
  };
};

function mapOpenPullRequest(pull: GitHubPullRequestForRecovery): OpenPullRequest {
  const baseRepo = pull.base.repo;
  if (!baseRepo || typeof baseRepo.id !== 'number') {
    throw new Error('Pull request response is missing its base repository');
  }
  return {
    number: pull.number,
    title: pull.title,
    body: pull.body ?? null,
    draft: pull.draft === true,
    htmlUrl: pull.html_url,
    createdAt: pull.created_at,
    updatedAt: pull.updated_at,
    authorId: pull.user?.id ?? 0,
    authorLogin: pull.user?.login ?? '',
    authorAvatarUrl: pull.user?.avatar_url ?? '',
    authorType: pull.user?.type ?? 'User',
    labels: (pull.labels ?? [])
      .map(label => (typeof label === 'string' ? label : (label.name ?? '')))
      .filter(name => name !== ''),
    headSha: pull.head.sha,
    headRef: pull.head.ref,
    headRepoFullName: pull.head.repo?.full_name ?? null,
    headRepoCloneUrl: pull.head.repo?.clone_url ?? null,
    headRepoHtmlUrl: pull.head.repo?.html_url ?? null,
    baseSha: pull.base.sha,
    baseRef: pull.base.ref,
    baseRepoId: baseRepo.id,
    baseRepoName: baseRepo.name ?? '',
    baseRepoFullName: baseRepo.full_name ?? '',
  };
}

/**
 * Lists the most recently updated open pull requests of one repository, newest
 * first. A recovery sweep reads this to reach a pull request whose review never
 * started, which no webhook delivery will report again.
 *
 * @throws {GitHubRateLimitError} on 403 secondary rate limit.
 */
export async function fetchOpenPullRequests(params: {
  installationId: string;
  owner: string;
  repo: string;
  limit: number;
  appType?: GitHubAppType;
  signal?: AbortSignal;
}): Promise<OpenPullRequest[]> {
  const { installationId, owner, repo, limit, appType = 'standard', signal } = params;

  const requestOptions = signal ? { request: { signal } } : {};
  const tokenData = await generateGitHubInstallationToken(
    installationId,
    appType,
    undefined,
    'workflow',
    signal
  ).catch((error: unknown) => {
    throw toGitHubRateLimitError(error) ?? error;
  });
  const octokit = await installationOctokit(installationId, tokenData.token);

  try {
    const { data } = await octokit.pulls.list({
      owner,
      repo,
      state: 'open',
      sort: 'updated',
      direction: 'desc',
      per_page: limit,
      ...requestOptions,
    });

    return data.map(mapOpenPullRequest);
  } catch (error) {
    throw toGitHubRateLimitError(error) ?? error;
  }
}

/**
 * Fetches one open pull request by number. The recovery sweep knows the pull
 * request from a stored review, so it must not depend on the pull request
 * remaining inside the repository's most recently updated open list.
 */
export async function fetchOpenPullRequestByNumber(params: {
  installationId: string;
  owner: string;
  repo: string;
  number: number;
  appType?: GitHubAppType;
  signal?: AbortSignal;
}): Promise<OpenPullRequest | null> {
  const { installationId, owner, repo, number, appType = 'standard', signal } = params;

  const requestOptions = signal ? { request: { signal } } : {};
  const tokenData = await generateGitHubInstallationToken(
    installationId,
    appType,
    undefined,
    'workflow',
    signal
  ).catch((error: unknown) => {
    throw toGitHubRateLimitError(error) ?? error;
  });
  const octokit = await installationOctokit(installationId, tokenData.token);

  try {
    const { data: pull } = await octokit.pulls.get({
      owner,
      repo,
      pull_number: number,
      ...requestOptions,
    });
    if (pull.state !== 'open') return null;
    return mapOpenPullRequest(pull);
  } catch (error) {
    const rateLimitError = toGitHubRateLimitError(error);
    if (rateLimitError) throw rateLimitError;
    if (isHttpError(error) && error.status === 404) return null;
    throw error;
  }
}

export type { ReviewDecision };

export type BatchedPrInput = {
  alias: string;
  owner: string;
  repo: string;
  number: number;
};

const reviewDecisionEntrySchema = z
  .object({
    pullRequest: z.object({ reviewDecision: z.string().nullable() }).nullable(),
  })
  .nullable();

/** Largest PR number GitHub's GraphQL `Int` argument can carry. */
const GRAPHQL_INT_MAX = 2_147_483_647;

/**
 * An entry the batched query can ask GitHub about: repository coordinates that
 * follow GitHub's name rules and a PR number inside GraphQL's `Int` range.
 * Anything else is left out of the request, so one unusable entry cannot fail
 * the rest of the batch.
 */
function isActionableReviewDecisionInput(input: BatchedPrInput): boolean {
  return (
    isGitHubOwnerName(input.owner) &&
    isGitHubRepositoryName(input.repo) &&
    Number.isInteger(input.number) &&
    input.number > 0 &&
    input.number <= GRAPHQL_INT_MAX
  );
}

type ReviewDecisionQueryEntry = {
  /** The caller's key in the returned Map. */
  callerAlias: string;
  /** Fixed alias generated here; the only alias the query text carries. */
  fieldAlias: string;
  owner: string;
  repo: string;
  number: number;
};

/**
 * Fetches `reviewDecision` for multiple PRs in a single aliased GraphQL query.
 * All PRs must belong to the same installation (one token is generated).
 * Returns a Map from alias → ReviewDecision|null, where `null` means GitHub
 * definitively reported no review decision. Entries that are not actionable
 * (see {@link isActionableReviewDecisionInput}) are absent from the Map, which
 * callers read as "no review decision".
 *
 * Repository coordinates and PR numbers cross the GraphQL boundary as
 * operation variables, so the document text holds only fixed literals and the
 * generated `pr<N>` aliases.
 *
 * @throws {GitHubGraphQlError} when GitHub's response reports errors or does
 *   not carry a decision for every requested PR, so a failed read is never
 *   returned as a definite `null`.
 * @throws {GitHubRateLimitError} on a GraphQL rate limit or a 403 secondary
 *   rate limit.
 */
export async function fetchBatchedReviewDecisions(args: {
  installationId: string;
  prs: BatchedPrInput[];
  appType?: GitHubAppType;
}): Promise<Map<string, ReviewDecision | null>> {
  const { installationId, prs, appType = 'standard' } = args;
  const result = new Map<string, ReviewDecision | null>();

  const entries: ReviewDecisionQueryEntry[] = prs
    .filter(isActionableReviewDecisionInput)
    .map(({ alias, owner, repo, number }, index) => ({
      callerAlias: alias,
      fieldAlias: `pr${index}`,
      owner,
      repo,
      number,
    }));
  if (entries.length === 0) return result;

  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  const variableDeclarations = entries
    .map((_, index) => `$owner${index}: String!, $name${index}: String!, $number${index}: Int!`)
    .join(', ');
  const fields = entries
    .map(
      ({ fieldAlias }, index) =>
        `${fieldAlias}: repository(owner: $owner${index}, name: $name${index}) { pullRequest(number: $number${index}) { reviewDecision } }`
    )
    .join('\n');
  const variables: Record<string, string | number> = {};
  entries.forEach(({ owner, repo, number }, index) => {
    variables[`owner${index}`] = owner;
    variables[`name${index}`] = repo;
    variables[`number${index}`] = number;
  });

  try {
    const response = await octokit.request('POST /graphql', {
      query: `query(${variableDeclarations}) {\n${fields}\n}`,
      variables,
    });

    const body = graphQlEnvelopeSchema.safeParse(response.data);
    if (!body.success) {
      throw new GitHubGraphQlError(
        'GitHub returned an invalid GraphQL response for review decisions'
      );
    }
    if (body.data.errors && body.data.errors.length > 0) {
      if (body.data.errors.some(isRateLimitGraphQlError)) {
        const rateError = graphQlRateLimitError(response.headers);
        if (rateError) throw rateError;
      }
      throw new GitHubGraphQlError('GitHub reported errors while reading review decisions');
    }
    const data = body.data.data;
    if (!isRecord(data)) {
      throw new GitHubGraphQlError('GitHub did not return review decision data');
    }

    for (const { callerAlias, fieldAlias } of entries) {
      if (!(fieldAlias in data)) {
        throw new GitHubGraphQlError(
          'GitHub did not return a review decision for every requested pull request'
        );
      }
      const entry = reviewDecisionEntrySchema.safeParse(data[fieldAlias]);
      if (!entry.success) {
        throw new GitHubGraphQlError(
          'GitHub returned an invalid GraphQL response for review decisions'
        );
      }
      result.set(
        callerAlias,
        normalizeGitHubReviewDecision(entry.data?.pullRequest?.reviewDecision)
      );
    }
    return result;
  } catch (error) {
    const rateLimitError = toGitHubRateLimitError(error);
    if (rateLimitError) throw rateLimitError;
    if (error instanceof GitHubGraphQlError) throw error;
    const message = 'GitHub GraphQL request failed while reading review decisions';
    if (isHttpError(error)) {
      throw Object.assign(new GitHubGraphQlError(`${message} (${error.status})`), {
        status: error.status,
        ...(isGitHubIpAllowListDenial(error) && { ipAllowListDenied: true }),
      });
    }
    throw new GitHubGraphQlError(message);
  }
}

/**
 * Fetches the rolled-up `reviewDecision` for a single PR via GitHub's GraphQL API.
 * Returns lowercase values matching our DB enum, or `null` only when GitHub
 * definitively reports null (no required reviewers and no review submitted
 * yet). A coordinate or PR number that is not actionable yields `null` without
 * any request.
 * @throws {GitHubGraphQlError} when the read did not complete.
 * @throws {GitHubRateLimitError} on a GraphQL rate limit or a 403 secondary
 *   rate limit.
 */
export async function fetchPullRequestReviewDecision(args: {
  installationId: string;
  owner: string;
  repo: string;
  number: number;
  appType?: GitHubAppType;
}): Promise<ReviewDecision | null> {
  const { installationId, owner, repo, number, appType = 'standard' } = args;
  const results = await fetchBatchedReviewDecisions({
    installationId,
    prs: [{ alias: 'pr0', owner, repo, number }],
    appType,
  });
  return results.get('pr0') ?? null;
}

export async function getRepositoryDetails(
  installationId: string,
  repoFullName: string,
  appType: GitHubAppType = 'standard'
): Promise<{
  fullName: string;
  cloneUrl: string;
  htmlUrl: string;
  isEmpty: boolean;
  isPrivate: boolean;
} | null> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  const [owner, repo] = repoFullName.split('/');
  if (!owner || !repo) {
    return null;
  }

  try {
    const { data: repoData } = await octokit.repos.get({
      owner,
      repo,
    });

    let isEmpty = false;
    try {
      const { data: commits } = await octokit.repos.listCommits({
        owner,
        repo,
        per_page: 1,
      });
      isEmpty = commits.length === 0;
    } catch (error) {
      // 409 Conflict means "Git Repository is empty" - this is expected for empty repos
      if (isHttpError(error) && error.status === 409) {
        isEmpty = true;
      } else {
        throw error;
      }
    }

    logExceptInTest('[getRepositoryDetails] Got repository details', {
      fullName: repoData.full_name,
      isEmpty,
      private: repoData.private,
    });

    return {
      fullName: repoData.full_name,
      cloneUrl: repoData.clone_url,
      htmlUrl: repoData.html_url,
      isEmpty,
      isPrivate: repoData.private,
    };
  } catch (error) {
    if (isHttpError(error) && error.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * The installation settings page is where users grant access to newly
 * created repos.
 */
export async function getInstallationSettingsUrl(
  installationId: string,
  appType: GitHubAppType = 'standard'
): Promise<string> {
  const credentials = await getGitHubAppCredentials(appType);

  if (!credentials.appId || !credentials.privateKey) {
    throw new Error(`GitHub ${appType} App credentials not configured`);
  }

  const auth = createAppAuth({
    appId: credentials.appId,
    privateKey: credentials.privateKey,
  });

  const { token } = await auth({ type: 'app' });
  const octokit = createGitHubOctokit({ auth: token });

  const { data } = await octokit.apps.getInstallation({
    installation_id: parseInt(installationId),
  });

  const accountLogin = (data.account as { login?: string })?.login ?? '';
  const accountType = (data.account as { type?: string })?.type ?? 'User';

  if (accountType === 'Organization') {
    return `https://github.com/organizations/${accountLogin}/settings/installations/${installationId}`;
  }
  return `https://github.com/settings/installations/${installationId}`;
}

export async function checkExistingFork(
  installationId: string,
  accountLogin: string,
  sourceOwner: string,
  sourceRepo: string,
  appType: GitHubAppType = 'standard'
): Promise<{ exists: boolean; fullName: string | null }> {
  const tokenData = await generateGitHubInstallationToken(installationId, appType);
  const octokit = await installationOctokit(installationId, tokenData.token);

  try {
    const { data: repo } = await octokit.repos.get({
      owner: accountLogin,
      repo: sourceRepo,
    });

    if (repo.fork && repo.parent?.full_name === `${sourceOwner}/${sourceRepo}`) {
      return {
        exists: true,
        fullName: repo.full_name,
      };
    }

    // User has a repo with the same name but it's not a fork of our source
    // This is an edge case - the fork will be created with a different name
    return { exists: false, fullName: null };
  } catch (error) {
    if (isHttpError(error) && error.status === 404) {
      return { exists: false, fullName: null };
    }
    throw error;
  }
}

// How many merges a head may stack before its branch content is treated as unknown.
const mergeHeadWalkLimit = 10;

const mergeCommitTreeSchema = z.object({
  tree: z.object({
    sha: z.string().min(1),
  }),
});

export type MergeHeadContent =
  | Readonly<{ kind: 'not_merge' }>
  // The heads a review of the merge head can cover: every merge head on its first-parent chain, then
  // the branch commit the chain ends on, all sharing an identical git tree.
  | Readonly<{ kind: 'review_content'; shas: readonly string[] }>
  // A merge that changes the tree relative to its first parent, advances the merge-base beyond its
  // first parent (e.g. `git merge -s ours`), takes code from outside the base branch, has an
  // unexpected parent count, or has a chain that cannot be read.
  | Readonly<{ kind: 'unreviewed_content' }>;

/**
 * Resolves what a synchronize head carries. A head that stacks two-parent merges of
 * base commits already reachable from its first parent without changing its tree
 * carries the exact tree and merge-base of the branch commit its first-parent chain
 * ends on, so the chain names the heads a review of any of them covers. Any merge
 * whose tree differs from its first parent (including an evil merge or a merge
 * bringing new changes from base), whose second parent is not already an ancestor
 * of its first parent (preventing `git merge -s ours` from silently reverting base
 * commits), whose tree SHA is missing, whose parent count is not 2, or whose second
 * parent is not base content returns `unreviewed_content` so it falls through to a
 * review instead of a skip.
 */
export async function resolveMergeHeadContent(args: {
  appType: GitHubAppType;
  baseSha: string;
  headSha: string;
  installationId: string;
  owner: string;
  repo: string;
}): Promise<MergeHeadContent> {
  try {
    const tokenData = await generateGitHubInstallationToken(args.installationId, args.appType);
    const octokit = await installationOctokit(args.installationId, tokenData.token);
    const shas: string[] = [];
    let current = args.headSha;
    let expectedTreeSha: string | null = null;

    for (let depth = 0; depth <= mergeHeadWalkLimit; depth += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Each parent names the next commit to read.
      const { data } = await octokit.git.getCommit({
        owner: args.owner,
        repo: args.repo,
        commit_sha: current,
      });
      const [firstParent, secondParent] = data.parents;
      if (data.parents.length < 2 && depth === 0) {
        return { kind: 'not_merge' };
      }

      const parsedTree = mergeCommitTreeSchema.safeParse(data);
      if (!parsedTree.success) {
        logExceptInTest('[resolveMergeHeadContent] Commit response is missing tree SHA', {
          owner: args.owner,
          repo: args.repo,
          sha: current.substring(0, 8),
        });
        return { kind: 'unreviewed_content' };
      }
      const commitTreeSha = parsedTree.data.tree.sha;
      if (expectedTreeSha === null) {
        expectedTreeSha = commitTreeSha;
      } else if (commitTreeSha !== expectedTreeSha) {
        logExceptInTest('[resolveMergeHeadContent] Merge commit tree differs from first parent', {
          owner: args.owner,
          repo: args.repo,
          headSha: args.headSha.substring(0, 8),
          sha: current.substring(0, 8),
          expectedTreeSha: expectedTreeSha.substring(0, 8),
          actualTreeSha: commitTreeSha.substring(0, 8),
        });
        return { kind: 'unreviewed_content' };
      }

      if (data.parents.length < 2) {
        return { kind: 'review_content', shas: shas.concat(current) };
      }
      if (data.parents.length !== 2 || !firstParent?.sha || !secondParent?.sha) {
        logExceptInTest('[resolveMergeHeadContent] Merge commit has unexpected parent count', {
          owner: args.owner,
          repo: args.repo,
          sha: current.substring(0, 8),
          parentCount: data.parents.length,
        });
        return { kind: 'unreviewed_content' };
      }
      // oxlint-disable-next-line no-await-in-loop -- Both comparisons decide whether this merge is a no-op base merge.
      const [baseComparison, parentComparison] = await Promise.all([
        octokit.repos.compareCommits({
          owner: args.owner,
          repo: args.repo,
          base: args.baseSha,
          head: secondParent.sha,
        }),
        octokit.repos.compareCommits({
          owner: args.owner,
          repo: args.repo,
          base: firstParent.sha,
          head: secondParent.sha,
        }),
      ]);
      if (baseComparison.data.status !== 'behind' && baseComparison.data.status !== 'identical') {
        logExceptInTest(
          '[resolveMergeHeadContent] Merge takes content from outside the base branch',
          {
            owner: args.owner,
            repo: args.repo,
            sha: current.substring(0, 8),
            secondParent: secondParent.sha.substring(0, 8),
            status: baseComparison.data.status,
          }
        );
        return { kind: 'unreviewed_content' };
      }
      if (
        parentComparison.data.status !== 'behind' &&
        parentComparison.data.status !== 'identical'
      ) {
        logExceptInTest(
          '[resolveMergeHeadContent] Merge advances merge-base beyond first parent without tree changes',
          {
            owner: args.owner,
            repo: args.repo,
            sha: current.substring(0, 8),
            firstParent: firstParent.sha.substring(0, 8),
            secondParent: secondParent.sha.substring(0, 8),
            status: parentComparison.data.status,
          }
        );
        return { kind: 'unreviewed_content' };
      }
      shas.push(current);
      current = firstParent.sha;
    }

    logExceptInTest('[resolveMergeHeadContent] Merge chain exceeds the walk limit', {
      owner: args.owner,
      repo: args.repo,
      sha: args.headSha.substring(0, 8),
    });
    return { kind: 'unreviewed_content' };
  } catch (error) {
    logExceptInTest('[resolveMergeHeadContent] Failed to walk the merge chain:', error);
    return { kind: 'unreviewed_content' };
  }
}

/**
 * Conclusion values for a completed GitHub Check Run.
 * @see https://docs.github.com/en/rest/checks/runs#create-a-check-run
 */
export type CheckRunConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'timed_out'
  | 'action_required';

type CheckRunOutput = {
  title: string;
  summary: string;
  text?: string;
};

const checkRunConclusions: Readonly<Record<CheckRunConclusion, true>> = {
  action_required: true,
  cancelled: true,
  failure: true,
  neutral: true,
  success: true,
  timed_out: true,
};

function isCheckRunConclusion(value: string | null | undefined): value is CheckRunConclusion {
  return value !== null && value !== undefined && Object.hasOwn(checkRunConclusions, value);
}

/**
 * Creates a GitHub Check Run on a commit.
 *
 * Used when a code review is first queued so the PR immediately shows
 * a pending "Kilo Code Review" check that can be configured as a
 * required status check in branch protection rules.
 *
 * @returns The numeric Check Run ID (store this to update the check later)
 */
export async function createCheckRun(
  installationId: string,
  owner: string,
  repo: string,
  headSha: string,
  options: {
    detailsUrl?: string;
    output?: CheckRunOutput;
    // Set for a head that is already decided, such as one that carries content a
    // finished review covered: the run is created completed with that conclusion.
    conclusion?: CheckRunConclusion;
  } = {},
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<number> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );
  const completed = options.conclusion !== undefined;

  const { data } = await octokit.checks.create({
    owner,
    repo,
    name: CHECK_RUN_NAME,
    head_sha: headSha,
    status: completed ? 'completed' : 'queued',
    ...(options.conclusion ? { conclusion: options.conclusion } : {}),
    ...(completed ? { completed_at: new Date().toISOString() } : {}),
    ...(options.detailsUrl ? { details_url: options.detailsUrl } : {}),
    ...(options.output ? { output: options.output } : {}),
  });

  logExceptInTest('[createCheckRun] Created check run', {
    owner,
    repo,
    headSha: headSha.substring(0, 8),
    checkRunId: data.id,
    conclusion: options.conclusion,
  });

  return data.id;
}

/** The check run name the Kilo Code Review creates on a pull request head. */
const CHECK_RUN_NAME = 'Kilo Code Review';

/**
 * The id of the latest Kilo Code Review run that already exists on a commit, or
 * undefined when the commit carries none. A read failure also answers
 * undefined after it is logged, so the caller cannot tell it from "no run"; the
 * caller's fallback is a re-gate, and a decided duplicate run answers 422,
 * which the create path logs and leaves in place.
 */
export async function findLatestCheckRunId(
  installationId: string,
  owner: string,
  repo: string,
  headSha: string,
  appType: GitHubAppType = 'standard'
): Promise<number | undefined> {
  try {
    const tokenData = await generateGitHubInstallationToken(installationId, appType);
    const octokit = await installationOctokit(installationId, tokenData.token);
    const { data } = await octokit.checks.listForRef({
      owner,
      repo,
      ref: headSha,
      check_name: CHECK_RUN_NAME,
      filter: 'latest',
      per_page: 1,
    });
    const [latest] = data.check_runs;
    return latest?.id;
  } catch (error) {
    logExceptInTest('[findLatestCheckRunId] Failed to list check runs:', error);
    return undefined;
  }
}

/**
 * Reads the conclusion a check run finished with, so a later commit that
 * carries the same reviewed content can be gated with the same verdict.
 * Returns undefined when the run cannot be read or has no conclusion yet.
 */
export async function getCheckRunConclusion(
  installationId: string,
  owner: string,
  repo: string,
  checkRunId: number,
  appType: GitHubAppType = 'standard'
): Promise<CheckRunConclusion | undefined> {
  try {
    const tokenData = await generateGitHubInstallationToken(installationId, appType);
    const octokit = await installationOctokit(installationId, tokenData.token);
    const { data } = await octokit.checks.get({
      owner,
      repo,
      check_run_id: checkRunId,
    });
    const conclusion = data.conclusion ?? undefined;
    return isCheckRunConclusion(conclusion) ? conclusion : undefined;
  } catch (error) {
    logExceptInTest('[getCheckRunConclusion] Failed to read check run:', error);
    return undefined;
  }
}

/** Waits between retries of a check run update that GitHub answered with a 5xx. */
const CHECK_RUN_UPDATE_RETRY_DELAYS_MS = [250, 750] as const;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientGitHubError(error: unknown): error is { status: number } {
  return isHttpError(error) && error.status >= 500 && error.status <= 599;
}

/**
 * Updates an existing GitHub Check Run.
 *
 * Called as the review progresses through its lifecycle:
 * - queued  -> in_progress  (review starts running)
 * - in_progress -> completed (review finishes, with a conclusion)
 *
 * A 5xx is a transient GitHub failure and is retried a bounded number of times:
 * a terminal update that gives up leaves the check unfinished on the pull
 * request, which blocks merging when the check is required. The whole loop shares
 * one deadline, including the backoff and any in-flight request, because the
 * completion callback has its own limited time budget. A 404 is not retried; the
 * check run or its repository is gone and will not come back.
 */
export async function updateCheckRun(
  installationId: string,
  owner: string,
  repo: string,
  checkRunId: number,
  options: {
    status?: 'queued' | 'in_progress' | 'completed';
    conclusion?: CheckRunConclusion;
    detailsUrl?: string;
    output?: CheckRunOutput;
  },
  appType: GitHubAppType = 'standard',
  expectedIntegrationId?: string,
  purpose: GitHubRuntimePurpose = 'workflow',
  clientScope?: GitHubInstallationClientScope
): Promise<void> {
  const octokit = await resolveInstallationClient(
    installationId,
    appType,
    expectedIntegrationId,
    purpose,
    clientScope
  );

  const deadline = Date.now() + GITHUB_CHECK_RUN_UPDATE_DEADLINE_MS;
  const abortController = new AbortController();
  const deadlineTimer = setTimeout(
    () => abortController.abort(),
    GITHUB_CHECK_RUN_UPDATE_DEADLINE_MS
  );
  deadlineTimer.unref?.();

  const request = {
    owner,
    repo,
    check_run_id: checkRunId,
    ...(options.status ? { status: options.status } : {}),
    ...(options.conclusion ? { conclusion: options.conclusion } : {}),
    ...(options.detailsUrl ? { details_url: options.detailsUrl } : {}),
    ...(options.output ? { output: options.output } : {}),
    ...(options.status === 'completed' ? { completed_at: new Date().toISOString() } : {}),
    request: { signal: abortController.signal },
  };

  let attempts = 0;
  const deadlineExceeded = (cause?: unknown) =>
    new GitHubCheckRunUpdateError(undefined, attempts, {
      reason: GITHUB_CHECK_RUN_UPDATE_DEADLINE_REASON,
      cause,
    });

  try {
    for (;;) {
      if (abortController.signal.aborted || Date.now() >= deadline) {
        throw deadlineExceeded();
      }

      attempts++;
      try {
        await octokit.checks.update(request);
        break;
      } catch (error) {
        // An aborted request reaches here as an AbortError, which Octokit's fetch wrapper
        // reports with status 500. The signal, not the status, decides what happened.
        if (abortController.signal.aborted) throw deadlineExceeded(error);

        const retryDelay = CHECK_RUN_UPDATE_RETRY_DELAYS_MS[attempts - 1];
        if (!isTransientGitHubError(error) || retryDelay === undefined) {
          throw new GitHubCheckRunUpdateError(
            isHttpError(error) ? error.status : undefined,
            attempts,
            { cause: error }
          );
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) throw deadlineExceeded(error);

        logExceptInTest(
          JSON.stringify({
            event: 'github_check_run_update_retry',
            checkRunId,
            httpStatus: error.status,
            attempt: attempts,
          })
        );
        await sleep(Math.min(retryDelay, remaining));
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
  }

  logExceptInTest('[updateCheckRun] Updated check run', {
    owner,
    repo,
    checkRunId,
    status: options.status,
    conclusion: options.conclusion,
  });
}
