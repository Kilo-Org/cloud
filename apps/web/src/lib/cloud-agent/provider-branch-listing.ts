/**
 * Provider branch listing for the new-session flow.
 *
 * One entry point per repository identity, three providers: GitHub via
 * `githubAppsService.listBranches`, GitLab via `authorizeProject` plus
 * `fetchGitLabBranches`, Bitbucket Cloud via the s3 review layer's
 * authorized requests (`/refs/branches` + the repository object's
 * `mainbranch`). The server resolves the integration and the credentials
 * itself — no caller supplies an integration id, a token, or a host, and the
 * repository identity is re-checked against the integration's own cache on
 * every call.
 *
 * Bitbucket Cloud is organization-context only: a personal call returns the
 * explicit org-only unavailable state (FORBIDDEN with the shared copy from
 * the authorization layer), never an empty success.
 */
import 'server-only';

import * as z from 'zod';
import { TRPCError } from '@trpc/server';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import type { Owner } from '@/lib/integrations/core/types';
import {
  getGitHubIntegrationById,
  getIntegrationForOwner,
  getIntegrationsByOrganization,
} from '@/lib/integrations/db/platform-integrations';
import * as githubAppsService from '@/lib/integrations/github-apps-service';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { fetchGitHubBranchHead } from '@/lib/cloud-agent/github-branch-ops';
import { isGitHubRateLimitError } from '@/lib/integrations/platforms/github/adapter';
import { resolveBuiltInGitHubAppType } from '@kilocode/db/schema-types';
import { logCustomGitHubAppRefusal } from '@/lib/integrations/github/custom-app-telemetry';
import { isGitHubIpAllowListDenial } from '@/lib/integrations/platforms/github/ip-allow-list';
import {
  fetchGitLabBranchHead,
  fetchGitLabBranches,
  GitLabBranchesFetchError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  authorizeProject,
  GitLabReviewError,
  gitlabReviewErrorToTrpcError,
  gitlabReviewOwnerFor,
  type GitLabReviewOwner,
} from '@/lib/provider-review/gitlab-authorization';
import {
  authorizeRepository,
  BITBUCKET_ORGANIZATION_ONLY_MESSAGE,
  BitbucketReviewError,
  type BitbucketRepositoryAccess,
} from '@/lib/provider-review/bitbucket-authorization';
import { providerReviewErrorToTrpcError } from '@/lib/provider-review/error-mapping';
import { normalizeGitUrl } from '@kilocode/worker-utils/normalize-git-url';
import {
  fetchPage,
  repositoryPathGuard,
  requestBitbucketJson,
} from '@/lib/provider-review/bitbucket-read';

export type ProviderBranchPlatform = 'github' | 'gitlab' | 'bitbucket';

/** The exact remote head of one branch, or the explicit missing state. */
export type ProviderBranchHead = { sha: string } | { missing: true };

/** The provider a clone URL belongs to; `git` is any host Kilo does not model. */
export function providerBranchPlatformForGitUrl(gitUrl: string): ProviderBranchPlatform | 'git' {
  let hostname: string;
  try {
    hostname = new URL(normalizeGitUrl(gitUrl)).hostname.toLowerCase();
  } catch {
    return 'git';
  }
  if (hostname === 'github.com') return 'github';
  if (hostname === 'bitbucket.org') return 'bitbucket';
  if (hostname === 'gitlab.com' || hostname.includes('gitlab')) return 'gitlab';
  return 'git';
}

/** `owner/repo`, `group/project`, or `workspace/slug`, without a trailing `.git`. */
export function repositoryFullNameFromGitUrl(gitUrl: string): string | null {
  try {
    const path = new URL(normalizeGitUrl(gitUrl)).pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
    return path.includes('/') ? path : null;
  } catch {
    return null;
  }
}

export type ProviderBranchListing = {
  /** The provider's default branch, or null when the provider reports none. */
  defaultBranch: string | null;
  branches: string[];
  /**
   * True when the provider holds more branches than `branches` includes, so a
   * client presents the list as partial instead of as the whole repository.
   */
  truncated: boolean;
};

/** The router output contract: `{ defaultBranch, branches, truncated }`, nothing else. */
export const ProviderBranchListingSchema = z
  .object({
    defaultBranch: z.string().nullable(),
    branches: z.array(z.string()),
    truncated: z.boolean(),
  })
  .strict();

/**
 * `owner/repo`, `group/sub/project`, or `workspace/slug` — a path with at
 * least one separator, bounded like the review router's project paths.
 */
export const repositoryFullNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/)
  .max(1024);

/** The two connection refusals, shared so every provider path words them alike. */
const missingConnectionMessage = (label: string) =>
  `No ${label} connection found for this account. Connect ${label} first.`;
const inactiveConnectionMessage = (label: string) =>
  `The ${label} connection is no longer active. Reconnect ${label} to continue.`;

/**
 * The GitHub refusal copy for a repository the connection cannot reach. The
 * provider status is the only detail carried over; no token, host, or
 * response body is ever embedded.
 */
const githubRepositoryForbiddenMessage =
  'GitHub refused access to this repository. Check the GitHub App installation and repository permissions.';
const githubRepositoryNotFoundMessage =
  'This repository was not found in your GitHub App installation. Install the GitHub App on the account that owns it.';

/** The active integration row of one owner and platform, or a clear refusal. */
async function requireActiveIntegration(owner: Owner, platform: string, label: string) {
  const integration = await getIntegrationForOwner(owner, platform);
  if (!integration) {
    throw new TRPCError({ code: 'NOT_FOUND', message: missingConnectionMessage(label) });
  }
  if (integration.integration_status !== INTEGRATION_STATUS.ACTIVE) {
    throw new TRPCError({ code: 'NOT_FOUND', message: inactiveConnectionMessage(label) });
  }
  return integration;
}

type GitHubBranchRef = { name: string; isDefault: boolean };

function toListing(branches: GitHubBranchRef[]): ProviderBranchListing {
  return {
    defaultBranch: branches.find(branch => branch.isDefault)?.name ?? null,
    branches: branches.map(branch => branch.name),
    // Both provider walks page until the provider runs out, so nothing here is
    // held back from the caller.
    truncated: false,
  };
}

type GitHubIntegrationRow = Awaited<ReturnType<typeof getIntegrationsByOrganization>>[number];

/** Does this installation's repository cache list the repository? GitHub paths are case-insensitive. */
function cachesRepository(integration: GitHubIntegrationRow, repositoryFullName: string): boolean {
  const wanted = repositoryFullName.toLowerCase();
  return (integration.repositories ?? []).some(
    repository => repository.full_name?.toLowerCase() === wanted
  );
}

/** The HTTP status of a provider refusal, when the thrown error carries one. */
function refusalStatus(error: unknown): unknown {
  return (error as { status?: unknown } | null)?.status;
}

/**
 * A GitHub rate limit, primary or secondary, is transient: it is never a
 * statement about an installation's access, so it may not be read as a
 * permanent refusal.
 */
function githubRateLimitTrpcError(error: unknown): TRPCError {
  return new TRPCError({
    code: 'BAD_GATEWAY',
    message: 'GitHub is limiting requests. Try again in a moment.',
    cause: error,
  });
}

/** Fixed copy for a GitHub branch read that failed past the refusal classes. */
const githubCredentialRefusedMessage =
  'Your GitHub connection is no longer valid. Reconnect GitHub and try again.';
const githubBranchesUnavailableMessage = 'GitHub did not answer the branch list. Try again.';

/**
 * Map a GitHub branch-listing failure that is neither a rate limit nor a
 * repository refusal. The callers handle 403 and 404 themselves, because only
 * they know whether another installation may still see the repository.
 *
 * The service layer already classified an oversized listing as
 * `PAYLOAD_TOO_LARGE`, and this mapper returns an already-classified
 * `TRPCError` unchanged.
 *
 * A 5xx is provider-side and stays retryable; Octokit also reports a request
 * that got no response as a 500. A 401 is the installation credential itself
 * being refused, which a reconnect fixes; a 451 is GitHub blocking the
 * repository for legal reasons, which is a refusal like 403. Anything else,
 * including an error with no HTTP status, is a Kilo-side defect and is
 * rethrown unchanged so it is not presented as a provider state.
 */
function githubBranchesErrorToTrpcError(error: unknown): unknown {
  // The list call's own refusals (a vanished integration, an incomplete
  // installation) are already classified and keep their specific code.
  if (error instanceof TRPCError) return error;
  const status = refusalStatus(error);
  if (status === 401) return githubCredentialRefusedTrpcError(error);
  if (status === 451) {
    return new TRPCError({
      code: 'FORBIDDEN',
      message: githubRepositoryForbiddenMessage,
      cause: error,
    });
  }
  if (typeof status === 'number' && status >= 500) {
    return new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: githubBranchesUnavailableMessage,
      cause: error,
    });
  }
  return error;
}

function githubCredentialRefusedTrpcError(error: unknown): TRPCError {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: githubCredentialRefusedMessage,
    cause: error,
  });
}

/** A refusal meaning "this installation cannot see that repository" — try the next one. */
function isRepositoryUnreachable(error: unknown): boolean {
  if (error instanceof TRPCError) return error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN';
  const status = refusalStatus(error);
  return status === 404 || status === 403;
}

function githubIpAllowListTrpcError(): TRPCError {
  logExceptInTest(
    JSON.stringify({
      event: 'cloud_agent.github_branch_head_denied',
      reason: GITHUB_IP_ALLOW_LIST_ERROR,
    })
  );
  return new TRPCError({
    code: 'FORBIDDEN',
    message:
      'The GitHub organization IP allow list blocks Kilo from reading this branch. Ask a GitHub organization administrator to review the allow list.',
    cause: new UpstreamApiError(GITHUB_IP_ALLOW_LIST_ERROR),
  });
}

/**
 * An organization can hold several GitHub installations, one per GitHub
 * account it connected. The primary (oldest healthy) row only sees its own
 * repositories, so the installation is resolved from the REPOSITORY: the one
 * whose repository cache lists it goes first, then the remaining healthy rows,
 * so a stale cache cannot hide a repository an installation can really see.
 * The caller still supplies no integration id — every candidate is an
 * organization-owned row, and `listBranches` re-checks that ownership.
 */
async function listOrganizationGitHubBranches(
  owner: Owner,
  organizationId: string,
  repositoryFullName: string
): Promise<ProviderBranchListing> {
  const integrations = (
    await getIntegrationsByOrganization(organizationId, PLATFORM.GITHUB, 'agent')
  ).filter(integration => resolveBuiltInGitHubAppType(integration.github_app_type) !== null);
  const healthy = integrations.filter(isPlatformIntegrationHealthy);
  if (healthy.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: integrations.length
        ? inactiveConnectionMessage('GitHub')
        : missingConnectionMessage('GitHub'),
    });
  }

  const candidates = [
    ...healthy.filter(integration => cachesRepository(integration, repositoryFullName)),
    ...healthy.filter(integration => !cachesRepository(integration, repositoryFullName)),
  ];
  let lastError: unknown;
  let rateLimitError: unknown;
  let credentialError: unknown;
  for (const integration of candidates) {
    try {
      const { branches } = await githubAppsService.listBranches(
        owner,
        integration.id,
        repositoryFullName,
        'agent'
      );
      return toListing(branches);
    } catch (error) {
      // Overloaded 403/429 answers arrive here too. Each installation has its
      // own quota, so a rate limit says nothing about the remaining candidates
      // and never ends the walk; it is remembered for the final refusal, which
      // then stays retryable instead of claiming no installation can see the
      // repository.
      if (isGitHubRateLimitError(error)) {
        rateLimitError ??= error;
        continue;
      }
      // A refused credential belongs to one installation; another may still
      // list the repository, so the reconnect state wins only if none does.
      if (refusalStatus(error) === 401) {
        credentialError ??= error;
        continue;
      }
      if (!isRepositoryUnreachable(error)) throw githubBranchesErrorToTrpcError(error);
      lastError = error;
    }
  }
  // A transient refusal outranks a permission one: the caller must retry
  // rather than show the install message for a repository a limited
  // installation may well list once the limit clears.
  if (rateLimitError) throw githubRateLimitTrpcError(rateLimitError);
  if (credentialError) throw githubCredentialRefusedTrpcError(credentialError);
  throw new TRPCError({
    code: 'NOT_FOUND',
    message:
      'This repository is not available in any connected GitHub installation. Install the GitHub App on the account that owns it.',
    cause: lastError,
  });
}

async function listGitHubBranches(
  owner: Owner,
  repositoryFullName: string
): Promise<ProviderBranchListing> {
  if (owner.type === 'org') {
    return listOrganizationGitHubBranches(owner, owner.id, repositoryFullName);
  }
  const integration = await requireActiveIntegration(owner, PLATFORM.GITHUB, 'GitHub');
  try {
    const { branches } = await githubAppsService.listBranches(
      owner,
      integration.id,
      repositoryFullName
    );
    return toListing(branches);
  } catch (error) {
    // A blocked or missing repository is GitHub's own refusal, not a server
    // fault: surface it as 403/404 so the caller stops retrying a 500. 403 is
    // overloaded — a rate-limited request is transient and stays retryable,
    // whether GitHub answers 403 or 429.
    if (isGitHubRateLimitError(error)) throw githubRateLimitTrpcError(error);
    const status = refusalStatus(error);
    if (status === 403) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: githubRepositoryForbiddenMessage,
        cause: error,
      });
    }
    if (status === 404) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: githubRepositoryNotFoundMessage,
        cause: error,
      });
    }
    throw githubBranchesErrorToTrpcError(error);
  }
}

/**
 * Map a GitLab branches HTTP refusal onto the router error states. Only the
 * status is carried over; the adapter's message stays out of the copy.
 *
 * The token belongs to the connection, so a refused credential (401) and, for
 * an organization-owned connection, a 403 are the connection's: both take the
 * reconnect state the review-layer mapper above returns for the same
 * classes, so one call cannot answer two different things depending on which
 * step refused. A personal connection's 403 stays a permission refusal.
 */
function gitlabBranchesErrorToTrpcError(
  error: GitLabBranchesFetchError,
  owner: GitLabReviewOwner
): TRPCError {
  switch (error.status) {
    case 401:
      return new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Your GitLab connection is no longer valid. Reconnect GitLab and try again.',
        cause: error,
      });
    case 403:
      return owner.type === 'organization'
        ? new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Your GitLab connection does not allow listing branches of this project. Reconnect GitLab if the connection has expired.',
            cause: error,
          })
        : new TRPCError({
            code: 'FORBIDDEN',
            message: 'Your GitLab role does not allow listing branches of this project.',
            cause: error,
          });
    case 404:
      return new TRPCError({
        code: 'NOT_FOUND',
        message: 'This GitLab project was not found, or your GitLab connection cannot access it.',
        cause: error,
      });
    default:
      // 5xx and anything else is a provider-side failure to retry, never a 500.
      return new TRPCError({
        code: 'BAD_GATEWAY',
        message: "GitLab could not list this project's branches. Try again.",
        cause: error,
      });
  }
}

async function listGitLabBranches(
  owner: Owner,
  actor: { userId: string; organizationId?: string },
  repositoryFullName: string
): Promise<ProviderBranchListing> {
  // authorizeProject is the review layer's GitLab authorization: the token
  // and instance URL are server-derived, and the project must match the
  // integration's repository cache (case-insensitive full path) — the same
  // authorization boundary the Bitbucket path enforces through
  // authorizeRepository. Without it, any project path the connected token
  // can reach would be listable.
  const reviewOwner = gitlabReviewOwnerFor(owner, actor.userId);
  try {
    const access = await authorizeProject(reviewOwner, repositoryFullName);
    const branches = await fetchGitLabBranches(
      access.accessToken,
      access.projectPath,
      access.instanceUrl
    );
    return toListing(branches.map(branch => ({ name: branch.name, isDefault: branch.default })));
  } catch (error) {
    if (error instanceof GitLabReviewError) throw gitlabReviewErrorToTrpcError(error, reviewOwner);
    if (error instanceof GitLabBranchesFetchError)
      throw gitlabBranchesErrorToTrpcError(error, reviewOwner);
    throw error;
  }
}

/**
 * The repository-metadata response: `GET /2.0/repositories/{ws}/{slug}`
 * returns the repository object, whose `mainbranch` is the default branch.
 * Bitbucket Cloud has no `/branch-model` endpoint — every other Bitbucket
 * adapter here (bitbucket-api.ts, workspace-access-token-adapter.ts) takes
 * the default branch from `mainbranch.name`.
 */
const BitbucketRepositoryMetadataSchema = z
  .object({
    mainbranch: z
      .object({ name: z.string().min(1) })
      .nullable()
      .optional(),
  })
  .passthrough();

const BitbucketBranchRefSchema = z
  .object({
    name: z.string().min(1),
    type: z.string().optional(),
  })
  .passthrough();

/** Bound the page follow: a workspace with more branches than this is pathological. */
const MAX_BRANCH_PAGES = 20;

function repositoryApiPath(access: BitbucketRepositoryAccess): string {
  return `/2.0/repositories/${encodeURIComponent(access.workspace.slug)}/${encodeURIComponent(access.repository.slug)}`;
}

async function listBitbucketBranches(
  input: { userId: string; organizationId?: string },
  repositoryFullName: string
): Promise<ProviderBranchListing> {
  if (!input.organizationId) {
    // Explicit org-only unavailable state — never an empty success. The copy
    // is the shared constant from the authorization layer, so the review
    // surface and the branch listing refuse in the same words.
    throw new TRPCError({ code: 'FORBIDDEN', message: BITBUCKET_ORGANIZATION_ONLY_MESSAGE });
  }
  const separator = repositoryFullName.indexOf('/');
  const workspace = repositoryFullName.slice(0, separator);
  const repoSlug = repositoryFullName.slice(separator + 1);
  if (separator < 1 || repoSlug.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The Bitbucket repository must be named "workspace/repository".',
    });
  }

  let access: BitbucketRepositoryAccess;
  try {
    // authorizeRepository re-derives the connected workspace identity from
    // the integration and verifies the repository against its cache — a
    // client cannot steer it to another workspace.
    access = await authorizeRepository(
      { type: 'organization', organizationId: input.organizationId, userId: input.userId },
      workspace,
      repoSlug
    );
  } catch (error) {
    if (error instanceof BitbucketReviewError) throw providerReviewErrorToTrpcError(error);
    throw error;
  }

  let defaultBranch: string | null = null;
  try {
    const metadata = BitbucketRepositoryMetadataSchema.safeParse(
      await requestBitbucketJson(access, repositoryApiPath(access))
    );
    defaultBranch = metadata.success ? (metadata.data.mainbranch?.name ?? null) : null;
  } catch {
    // A repository-metadata read failure must not blank the branch list; the
    // session flow works without a preselected default.
  }

  const names: string[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  // Set only when the page budget ends the walk with a cursor still pointing
  // at a next page: the provider holds branches this listing does not include.
  let truncated = false;
  try {
    for (let page = 0; page < MAX_BRANCH_PAGES; page += 1) {
      const result = await fetchPage(
        access,
        `${repositoryApiPath(access)}/refs/branches`,
        `bitbucket-branches:${access.repository.fullName}`,
        cursor,
        repositoryPathGuard(access)
      );
      for (const value of result.values) {
        const parsed = BitbucketBranchRefSchema.safeParse(value);
        if (!parsed.success) continue;
        if (parsed.data.type !== undefined && parsed.data.type !== 'branch') continue;
        if (seen.has(parsed.data.name)) continue;
        seen.add(parsed.data.name);
        names.push(parsed.data.name);
      }
      if (!result.nextCursor || result.nextCursor === cursor) break;
      cursor = result.nextCursor;
      if (page === MAX_BRANCH_PAGES - 1) truncated = true;
    }
  } catch (error) {
    if (error instanceof BitbucketReviewError) throw providerReviewErrorToTrpcError(error);
    throw error;
  }

  // The default branch is what the session checks out, and it is selected
  // before the list is browsed, so a partial walk must still offer it: a
  // default that sorts past the page budget would otherwise be unselectable.
  const branches =
    defaultBranch !== null && !seen.has(defaultBranch) ? [defaultBranch, ...names] : names;

  return { defaultBranch, branches, truncated };
}

/**
 * The exact remote head of one branch. This is the single preflight point for
 * a base branch: it answers both "is it pushed?" and "which commit is it?",
 * against the same integration `prepareSession` will use.
 */
export async function getProviderBranchHead(input: {
  platform: ProviderBranchPlatform;
  userId: string;
  organizationId?: string;
  repositoryFullName: string;
  branch: string;
  githubIntegrationId?: string;
}): Promise<ProviderBranchHead> {
  const owner: Owner = input.organizationId
    ? { type: 'org', id: input.organizationId }
    : { type: 'user', id: input.userId };
  switch (input.platform) {
    case 'github':
      return getGitHubBranchHead(owner, input);
    case 'gitlab':
      return getGitLabBranchHead(
        owner,
        {
          userId: input.userId,
          ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        },
        input.repositoryFullName,
        input.branch
      );
    case 'bitbucket':
      return getBitbucketBranchHead(input, input.repositoryFullName, input.branch);
  }
}

async function getGitHubBranchHead(
  owner: Owner,
  input: {
    repositoryFullName: string;
    branch: string;
    userId: string;
    githubIntegrationId?: string;
    organizationId?: string;
  }
): Promise<ProviderBranchHead> {
  const call = async (integration: GitHubIntegrationRow): Promise<ProviderBranchHead> => {
    const appType = resolveBuiltInGitHubAppType(integration.github_app_type);
    if (!appType) {
      logCustomGitHubAppRefusal('cloud_agent.github_branch_head_denied');
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Custom GitHub Apps are not supported by this action',
      });
    }
    if (!integration.platform_installation_id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'The GitHub installation for this repository is incomplete. Reconnect GitHub.',
      });
    }
    const head = await fetchGitHubBranchHead({
      installationId: integration.platform_installation_id,
      appType,
      expectedIntegrationId: integration.id,
      repositoryFullName: input.repositoryFullName,
      branch: input.branch,
      purpose: 'agent',
    });
    return head === null ? { missing: true } : head;
  };

  /**
   * One installation with no alternative to walk to, so its answer is the
   * connection's own: a refused credential takes the reconnect state and a
   * rate limit stays retryable, the same classes the branch list answers for
   * one connection.
   */
  const callOnly = async (integration: GitHubIntegrationRow): Promise<ProviderBranchHead> => {
    try {
      return await call(integration);
    } catch (error) {
      if (isGitHubRateLimitError(error)) throw githubRateLimitTrpcError(error);
      if (refusalStatus(error) === 401) throw githubCredentialRefusedTrpcError(error);
      if (isGitHubIpAllowListDenial(error)) throw githubIpAllowListTrpcError();
      throw error;
    }
  };

  if (input.githubIntegrationId) {
    const integration = await getGitHubIntegrationById(owner, input.githubIntegrationId);
    if (!integration || !isPlatformIntegrationHealthy(integration)) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: inactiveConnectionMessage('GitHub'),
      });
    }
    return callOnly(integration);
  }

  if (owner.type === 'org') {
    const integrations = (await getIntegrationsByOrganization(owner.id, PLATFORM.GITHUB, 'agent'))
      .filter(integration => resolveBuiltInGitHubAppType(integration.github_app_type) !== null)
      .filter(isPlatformIntegrationHealthy);
    if (integrations.length === 0) {
      throw new TRPCError({ code: 'NOT_FOUND', message: missingConnectionMessage('GitHub') });
    }
    const wanted = input.repositoryFullName.toLowerCase();
    const candidates = [
      ...integrations.filter(row =>
        (row.repositories ?? []).some(repository => repository.full_name?.toLowerCase() === wanted)
      ),
      ...integrations.filter(
        row =>
          !(row.repositories ?? []).some(
            repository => repository.full_name?.toLowerCase() === wanted
          )
      ),
    ];
    let lastError: unknown;
    let rateLimitError: unknown;
    let credentialError: unknown;
    let ipAllowListDenied = false;
    for (const integration of candidates) {
      try {
        const head = await call(integration);
        if (ipAllowListDenied && 'missing' in head) break;
        return head;
      } catch (error) {
        if (isGitHubRateLimitError(error)) {
          rateLimitError ??= error;
          continue;
        }
        // A refused credential belongs to one installation; another may still
        // resolve the branch, so the reconnect state wins only if none does.
        if (refusalStatus(error) === 401) {
          credentialError ??= error;
          continue;
        }
        if (!isRepositoryUnreachable(error)) throw error;
        ipAllowListDenied ||= isGitHubIpAllowListDenial(error);
        lastError = error;
      }
    }
    if (rateLimitError) throw githubRateLimitTrpcError(rateLimitError);
    if (credentialError) throw githubCredentialRefusedTrpcError(credentialError);
    if (ipAllowListDenied) throw githubIpAllowListTrpcError();
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: githubRepositoryNotFoundMessage,
      cause: lastError,
    });
  }

  const integration = await requireActiveIntegration(owner, PLATFORM.GITHUB, 'GitHub');
  return callOnly(integration);
}

async function getGitLabBranchHead(
  owner: Owner,
  actor: { userId: string; organizationId?: string },
  repositoryFullName: string,
  branch: string
): Promise<ProviderBranchHead> {
  const reviewOwner = gitlabReviewOwnerFor(owner, actor.userId);
  try {
    const access = await authorizeProject(reviewOwner, repositoryFullName);
    const head = await fetchGitLabBranchHead(
      access.accessToken,
      access.projectPath,
      branch,
      access.instanceUrl
    );
    return head === null ? { missing: true } : head;
  } catch (error) {
    if (error instanceof GitLabReviewError) throw gitlabReviewErrorToTrpcError(error, reviewOwner);
    if (error instanceof GitLabBranchesFetchError) {
      throw gitlabBranchesErrorToTrpcError(error, reviewOwner);
    }
    throw error;
  }
}

async function getBitbucketBranchHead(
  input: { userId: string; organizationId?: string },
  repositoryFullName: string,
  branch: string
): Promise<ProviderBranchHead> {
  if (!input.organizationId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: BITBUCKET_ORGANIZATION_ONLY_MESSAGE });
  }
  const separator = repositoryFullName.indexOf('/');
  const workspace = repositoryFullName.slice(0, separator);
  const repoSlug = repositoryFullName.slice(separator + 1);
  if (separator < 1 || repoSlug.length === 0) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The Bitbucket repository must be named "workspace/repository".',
    });
  }

  let access: BitbucketRepositoryAccess;
  try {
    access = await authorizeRepository(
      { type: 'organization', organizationId: input.organizationId, userId: input.userId },
      workspace,
      repoSlug
    );
  } catch (error) {
    if (error instanceof BitbucketReviewError) throw providerReviewErrorToTrpcError(error);
    throw error;
  }

  try {
    const data = await requestBitbucketJson<{ target?: { hash?: string } }>(
      access,
      `${repositoryApiPath(access)}/refs/branches/${encodeURIComponent(branch)}`
    );
    return typeof data?.target?.hash === 'string' ? { sha: data.target.hash } : { missing: true };
  } catch (error) {
    if (error instanceof BitbucketReviewError) {
      if (error.kind === 'not_found') return { missing: true };
      throw providerReviewErrorToTrpcError(error);
    }
    throw error;
  }
}

/**
 * List the branches of one repository on one provider. The owner identity
 * comes from the caller's context (the router passes `ctx.user.id` plus a
 * guard-checked organizationId); the integration, token, and repository
 * identity are re-derived here on every call.
 */
export async function listProviderRepositoryBranches(input: {
  platform: ProviderBranchPlatform;
  userId: string;
  organizationId?: string;
  repositoryFullName: string;
}): Promise<ProviderBranchListing> {
  const owner: Owner = input.organizationId
    ? { type: 'org', id: input.organizationId }
    : { type: 'user', id: input.userId };
  const actor = {
    userId: input.userId,
    ...(input.organizationId ? { organizationId: input.organizationId } : {}),
  };
  switch (input.platform) {
    case 'github':
      return listGitHubBranches(owner, input.repositoryFullName);
    case 'gitlab':
      return listGitLabBranches(owner, actor, input.repositoryFullName);
    case 'bitbucket':
      return listBitbucketBranches(input, input.repositoryFullName);
  }
}
