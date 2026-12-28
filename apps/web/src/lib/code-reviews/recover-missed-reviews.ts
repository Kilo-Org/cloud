/**
 * Recovery for a code review that never started.
 *
 * A review starts from a pull request webhook. When GitHub does not deliver that
 * event, the pull request keeps no review and no check run, and nothing else
 * revisits it. This sweep reads the most recently updated open pull requests of
 * a bounded slice of installed repositories and hands each pull request without
 * a review for its head to the handler the webhook uses, so every eligibility
 * rule (draft, bot author, repository selection, agent config, council, existing
 * review) applies unchanged.
 *
 * The slice rotates over all installed repositories with the clock, so every
 * repository is reached across successive runs without keeping a cursor. The
 * database selects the slice, so one run transfers a bounded number of rows
 * however large the installation fleet is.
 *
 * The synthesized event replays `synchronize` rather than `opened`, because the
 * sweep cannot know which delivery it missed and `synchronize` is the stricter
 * of the two: it also runs the handler's merge-head guard, so a head that
 * merges base content a review already covers is gated from that review instead
 * of being reviewed a second time.
 *
 * A head that already has a review stopped on a transient failure is restarted
 * through the same sequence the manual retry uses, under an attempt cap. The
 * restart reapplies the reviewer configuration and the repository, bot and
 * review-type rules the handler would apply to a new head, because it reaches
 * no handler itself.
 */

import * as z from 'zod';
import pLimit from 'p-limit';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  platform_integrations,
  type CloudAgentCodeReview,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import {
  fetchOpenPullRequestByNumber,
  fetchOpenPullRequests,
  type OpenPullRequest,
} from '@/lib/integrations/platforms/github/adapter';
import { isGitHubRepositoryAccessBlockedError } from '@/lib/integrations/platforms/github/repository-access-blocked';
import {
  isPlatformIntegrationHealthy,
  platformIntegrationHealthSql,
} from '@/lib/integrations/core/health';
import {
  assertGitHubInstallationRuntimeAuthorized,
  GitHubRuntimeAuthorizationError,
} from '@/lib/integrations/github/runtime-authorization';
import { resolveReviewRoutingIntegration } from '@/lib/integrations/github/review-repository-assignments';
import { PLATFORM, GITHUB_ACTION } from '@/lib/integrations/core/constants';
import { isGitHubForkPullRequest } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-checkout-ref';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import {
  logAutomatedReviewAdmissionSkipped,
  readAutomatedReviewEntitlement,
  type AutomatedReviewEntitlement,
} from '@/lib/code-reviews/core/organization-admission';
import type { CodeReviewPlatform } from '@/lib/code-reviews/core/schemas';
import {
  automatedReviewBranchExclusion,
  type BranchExclusionScope,
} from '@/lib/code-reviews/core/branch-exclusions';
import { logBranchExclusionSkip } from '@/lib/code-reviews/core/branch-exclusion-log';
import { getManualCodeReviewConfig } from '@/lib/code-reviews/manual-config';
import {
  findActiveReviewsForPR,
  findExistingReview,
  getSessionUsageFromBilling,
  listCodeReviewAttempts,
  type ReviewScope,
} from '@/lib/code-reviews/db/code-reviews';
import {
  AUTOMATIC_RETRY_ATTEMPT_LIMIT,
  canRetryFailedSessionUsage,
  isAutomaticallyRetryableFailure,
  isAutomaticallyRetryableReview,
  retryFailedCodeReview,
  type ReviewerConfigRow,
} from './retry-review';
import {
  determineAutomatedReviewType,
  isCouncilActive,
  type AutomatedReviewPrFacts,
} from '@kilocode/worker-utils/code-review-council';
import { CodeReviewAgentConfigSchema } from '@kilocode/db/schema-types';
import {
  PullRequestPayloadSchema,
  type PullRequestPayload,
} from '@/lib/integrations/platforms/github/webhook-schemas';
import { handlePullRequestCodeReview } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-handler';
import type { Owner } from '@/lib/code-reviews/core';
import { logExceptInTest, warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';

/** Repositories one run may inspect. Each costs one list request. */
export const RECOVER_MISSED_REVIEWS_REPO_LIMIT = 40;

/** Pull requests read per repository, most recently updated first. */
export const RECOVER_MISSED_REVIEWS_PR_LIMIT = 20;

/** A pull request whose last update is older than this is outside the sweep. */
export const RECOVER_MISSED_REVIEWS_LOOKBACK_HOURS = 24;

/** Reviews one run may start, so a backlog drains over several runs. */
export const RECOVER_MISSED_REVIEWS_START_LIMIT = 10;

/** Minutes after its automatic retry a failed review waits before the sweep restarts it. */
export const RECOVER_FAILED_REVIEW_RETRY_DELAY_MINUTES = 60;

/** Failed reviews one run reads for the targeted retry pass. */
export const RECOVER_FAILED_REVIEW_CANDIDATE_LIMIT = 100;

/** Minutes between runs of the cron that calls this sweep. */
const RECOVER_MISSED_REVIEWS_INTERVAL_MINUTES = 15;

/** Repository sweeps one run runs at once. */
export const RECOVER_CONCURRENCY = 4;

export type RecoverMissedReviewsSummary = {
  repositoriesConsidered: number;
  integrationsUnavailable: number;
  pullRequestsConsidered: number;
  /**
   * New reviews this run queued. A restart is reported in `reviewsRetried`
   * instead, so a reader of this counter still counts first reviews only.
   */
  reviewsStarted: number;
  /** Failed reviews reset and handed back to dispatch by this run. */
  reviewsRetried: number;
  /**
   * Failed reviews this run left alone because their unattended attempts are
   * spent. Each one needs a person to restart it, so the count is the sweep's
   * escalation signal rather than another skip.
   */
  retriesExhausted: number;
  skippedExisting: number;
  skippedActiveReview: number;
  /** Failed reviews the reviewer configuration does not let a restart run. */
  skippedRetryRefused: number;
  /** Failed reviews the spend bound or missing usage keeps from an unattended restart. */
  skippedRetrySpend: number;
  /**
   * Installed repository entries the sweep cannot address, because the payload
   * needs a numeric platform id. Counted across the installation fleet, so it
   * reports a standing gap rather than one run's work.
   */
  unaddressableRepositories: number;
  skippedStale: number;
  skippedDraft: number;
  skippedWithoutOwner: number;
  /**
   * Installed repositories GitHub refuses to the installation itself, such as
   * one it blocked. The refusal belongs to the repository, not to Kilo, so the
   * sweep skips it without a Sentry error.
   */
  blockedRepositories: number;
  skippedStartLimit: number;
  skippedAssignedUnavailable: number;
  refusedByHandler: number;
  providerFailures: number;
};

/** One installed repository with the integration that owns its installation. */
type RecoverableRepository = {
  integration: PlatformIntegration;
  repositoryId: number;
  fullName: string;
  ownerLogin: string;
  repoName: string;
};

type RecoveryRun = {
  cutoffMs: number;
  summary: RecoverMissedReviewsSummary;
  /**
   * Slots of the per-run start budget that produced work: a new review handed
   * to the handler or a retry whose attempt was created, even when dispatch
   * then failed. A reservation is released only when nothing started.
   */
  startsReserved: number;
  /** One entitlement snapshot per organization for the whole run. */
  entitlements: Map<string, Promise<AutomatedReviewEntitlement>>;
};

function readRunAutomatedReviewEntitlement(
  run: RecoveryRun,
  owner: Owner,
  platform: CodeReviewPlatform
): Promise<AutomatedReviewEntitlement> {
  if (owner.type !== 'org') return readAutomatedReviewEntitlement(owner, platform);
  const key = `${platform}:${owner.id.trim().toLowerCase()}`;
  const existing = run.entitlements.get(key);
  if (existing) return existing;
  const pending = readAutomatedReviewEntitlement(owner, platform).then(
    entitlement => {
      if (entitlement.admission === 'check_failed') {
        run.entitlements.delete(key);
      }
      return entitlement;
    },
    error => {
      run.entitlements.delete(key);
      throw error;
    }
  );
  run.entitlements.set(key, pending);
  return pending;
}

function summaryWith(counts: Partial<RecoverMissedReviewsSummary>): RecoverMissedReviewsSummary {
  return {
    repositoriesConsidered: 0,
    integrationsUnavailable: 0,
    pullRequestsConsidered: 0,
    reviewsStarted: 0,
    reviewsRetried: 0,
    retriesExhausted: 0,
    skippedExisting: 0,
    skippedActiveReview: 0,
    skippedRetryRefused: 0,
    skippedRetrySpend: 0,
    unaddressableRepositories: 0,
    skippedStale: 0,
    skippedDraft: 0,
    skippedWithoutOwner: 0,
    blockedRepositories: 0,
    skippedStartLimit: 0,
    skippedAssignedUnavailable: 0,
    refusedByHandler: 0,
    providerFailures: 0,
    ...counts,
  };
}

/**
 * Every installed repository of a healthy GitHub integration, expanded in the
 * database. The sweep never loads the fleet into memory: only the selected
 * slice crosses the wire.
 */
function installedRepositoriesSql(): SQL {
  return sql`
    FROM ${platform_integrations}
    CROSS JOIN LATERAL jsonb_array_elements(${platform_integrations.repositories}) AS entry(repository)
    WHERE ${platform_integrations.platform} = ${PLATFORM.GITHUB}
      AND (${platformIntegrationHealthSql()})
      AND ${platform_integrations.platform_installation_id} IS NOT NULL
      AND jsonb_typeof(${platform_integrations.repositories}) = 'array'
  `;
}

/**
 * A stored repository entry the payload can name: the review payload carries the
 * platform's numeric repository id, and the owner and name split on one slash.
 * A GitHub installation stores a number; anything else cannot be reviewed.
 *
 * An entry without a string name makes a comparison answer NULL rather than
 * false, so every count wraps the predicate in COALESCE and the entry lands in
 * the unaddressable bucket.
 */
function addressableRepositorySql(): SQL {
  return sql`
    jsonb_typeof(repository->'id') = 'number'
    AND split_part(repository->>'full_name', '/', 1) <> ''
    AND split_part(repository->>'full_name', '/', 2) <> ''
  `;
}

const installedRepositoriesCountSchema = z.object({
  addressable: z.number(),
  unaddressable: z.number(),
});

const repositorySliceRowSchema = z.object({
  integration_id: z.string(),
  repository_id: z.number(),
  full_name: z.string(),
});

/**
 * The slice this run inspects, as an offset into the ordered installed
 * repositories. Successive runs step by one slice, so every repository is swept
 * within `ceil(total / slice)` runs.
 */
export function recoverMissedReviewsSliceOffset(installedRepositories: number, now: Date): number {
  if (installedRepositories <= RECOVER_MISSED_REVIEWS_REPO_LIMIT) return 0;
  const intervalMs = RECOVER_MISSED_REVIEWS_INTERVAL_MINUTES * 60 * 1000;
  const slices = Math.ceil(installedRepositories / RECOVER_MISSED_REVIEWS_REPO_LIMIT);
  return (Math.floor(now.getTime() / intervalMs) % slices) * RECOVER_MISSED_REVIEWS_REPO_LIMIT;
}

/** The installed repositories of the slice that starts at `offset`. */
async function readRepositorySlice(
  offset: number
): Promise<Array<{ integrationId: string; repositoryId: number; fullName: string }>> {
  const result = await db.execute(sql`
    SELECT
      ${platform_integrations.id} AS integration_id,
      (repository->>'id')::double precision AS repository_id,
      repository->>'full_name' AS full_name
    ${installedRepositoriesSql()}
      AND ${addressableRepositorySql()}
    ORDER BY full_name, integration_id
    LIMIT ${RECOVER_MISSED_REVIEWS_REPO_LIMIT}
    OFFSET ${offset}
  `);
  const rows = z.array(repositorySliceRowSchema).parse(result.rows);
  return rows.map(row => ({
    integrationId: row.integration_id,
    repositoryId: row.repository_id,
    fullName: row.full_name,
  }));
}

/** How many installed repositories there are, and how many cannot be addressed. */
async function countInstalledRepositories(): Promise<
  z.infer<typeof installedRepositoriesCountSchema>
> {
  const result = await db.execute(sql`
    SELECT
      count(*) FILTER (WHERE COALESCE(${addressableRepositorySql()}, false))::int AS addressable,
      count(*) FILTER (WHERE NOT COALESCE(${addressableRepositorySql()}, false))::int
        AS unaddressable
    ${installedRepositoriesSql()}
  `);
  return installedRepositoriesCountSchema.parse(result.rows[0]);
}

const failedReviewCandidateRowSchema = z.object({
  review_id: z.string(),
  platform_integration_id: z.string(),
  repo_full_name: z.string(),
  pr_number: z.number(),
  head_sha: z.string(),
  provider_repository_id: z.string().nullable(),
  review_created_at: z.string(),
  failed_cli_session_id: z.string().nullable(),
});

type FailedReviewCandidate = {
  reviewId: string;
  integrationId: string;
  repoFullName: string;
  prNumber: number;
  headSha: string;
  providerRepositoryId: string | null;
  reviewCreatedAt: string;
  failedCliSessionId: string | null;
};

/**
 * Recently failed GitHub webhook reviews whose first attempt timed out and
 * whose callback-authorized `infra_failure` retry then timed out or became
 * unavailable. The range on `completed_at` uses its partial index, and the
 * retry must be at least one delay old so a review does not restart before its
 * immediate fresh-session retry has settled. The attempt cap is enforced again
 * at restart, so a race with another retry cannot exceed it.
 */
async function readFailedReviewCandidates(now: Date): Promise<FailedReviewCandidate[]> {
  const windowStart = new Date(
    now.getTime() - RECOVER_MISSED_REVIEWS_LOOKBACK_HOURS * 60 * 60 * 1000
  ).toISOString();
  const retryCutoff = new Date(
    now.getTime() - RECOVER_FAILED_REVIEW_RETRY_DELAY_MINUTES * 60 * 1000
  ).toISOString();
  const result = await db.execute(sql`
    SELECT
      review.id AS review_id,
      review.platform_integration_id AS platform_integration_id,
      review.repo_full_name AS repo_full_name,
      review.pr_number AS pr_number,
      review.head_sha AS head_sha,
      review.provider_repository_id AS provider_repository_id,
      to_char(review.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AS review_created_at,
      COALESCE(retry_attempt.cli_session_id, review.cli_session_id) AS failed_cli_session_id
    FROM ${cloud_agent_code_reviews} AS review
    JOIN ${cloud_agent_code_review_attempts} AS first_attempt
      ON first_attempt.code_review_id = review.id
      AND first_attempt.attempt_number = 1
      AND first_attempt.status = 'failed'
      AND first_attempt.terminal_reason = 'assistant_timeout'
    JOIN ${cloud_agent_code_review_attempts} AS retry_attempt
      ON retry_attempt.code_review_id = review.id
      AND retry_attempt.retry_of_attempt_id = first_attempt.id
      AND retry_attempt.retry_reason = 'infra_failure'
      AND retry_attempt.status = 'failed'
      AND retry_attempt.terminal_reason IN ('assistant_timeout', 'assistant_unavailable')
      AND retry_attempt.completed_at IS NOT NULL
      AND retry_attempt.completed_at <= ${retryCutoff}
    WHERE review.status = 'failed'
      AND review.platform = ${PLATFORM.GITHUB}
      AND review.manual_config IS NULL
      AND review.terminal_reason IN ('assistant_timeout', 'assistant_unavailable')
      AND review.platform_integration_id IS NOT NULL
      AND review.completed_at >= ${windowStart}
      AND review.completed_at <= ${retryCutoff}
      AND NOT EXISTS (
        SELECT 1
        FROM ${cloud_agent_code_review_attempts} AS later_attempt
        WHERE later_attempt.code_review_id = review.id
          AND later_attempt.attempt_number >= ${AUTOMATIC_RETRY_ATTEMPT_LIMIT}
      )
    ORDER BY review.completed_at ASC, review.id ASC
    LIMIT ${RECOVER_FAILED_REVIEW_CANDIDATE_LIMIT}
  `);
  return z
    .array(failedReviewCandidateRowSchema)
    .parse(result.rows)
    .map(row => ({
      reviewId: row.review_id,
      integrationId: row.platform_integration_id,
      repoFullName: row.repo_full_name,
      prNumber: row.pr_number,
      headSha: row.head_sha,
      providerRepositoryId: row.provider_repository_id,
      reviewCreatedAt: row.review_created_at,
      failedCliSessionId: row.failed_cli_session_id,
    }));
}

async function readCandidateIntegrations(
  candidates: FailedReviewCandidate[]
): Promise<Map<string, PlatformIntegration>> {
  const integrationIds = [...new Set(candidates.map(candidate => candidate.integrationId))];
  if (integrationIds.length === 0) return new Map();
  const integrations = await db
    .select()
    .from(platform_integrations)
    .where(inArray(platform_integrations.id, integrationIds));
  return new Map(integrations.map(integration => [integration.id, integration]));
}

/**
 * The workflow holder whose routing and readiness the targeted pass starts
 * from. A delegated review stores its assigned organization's agent-only
 * integration; workflow authorization must run on the current holder before
 * routing resolves back to the stored integration.
 */
async function resolveWorkflowIntegration(
  storedIntegration: PlatformIntegration
): Promise<PlatformIntegration | null> {
  if (storedIntegration.github_connection_role !== 'agent_only') return storedIntegration;
  if (!storedIntegration.github_installation_id) return null;
  const [workflow] = await db
    .select()
    .from(platform_integrations)
    .where(
      and(
        eq(platform_integrations.platform, PLATFORM.GITHUB),
        eq(platform_integrations.github_installation_id, storedIntegration.github_installation_id),
        eq(platform_integrations.github_connection_role, 'workflow')
      )
    )
    .limit(1);
  return workflow ?? null;
}

/**
 * The installed repository entry a failed review belongs to, or null when its
 * integration is unhealthy or no longer serves that repository. The stored
 * review row reaches the same addressable installation entry the slice uses.
 */
function failedReviewRepository(
  candidate: FailedReviewCandidate,
  integration: PlatformIntegration
): RecoverableRepository | null {
  if (integration.platform !== PLATFORM.GITHUB) return null;
  if (!isPlatformIntegrationHealthy(integration)) return null;
  const [ownerLogin, repoName] = candidate.repoFullName.split('/');
  if (ownerLogin === undefined || ownerLogin === '') return null;
  if (repoName === undefined || repoName === '') return null;
  const repository = Array.isArray(integration.repositories)
    ? integration.repositories.find(
        entry =>
          entry.full_name === candidate.repoFullName && typeof entry.id === 'number' && entry.id > 0
      )
    : undefined;
  if (repository === undefined || typeof repository.id !== 'number') return null;
  if (
    candidate.providerRepositoryId !== null &&
    candidate.providerRepositoryId !== String(repository.id)
  ) {
    return null;
  }
  return {
    integration,
    repositoryId: repository.id,
    fullName: candidate.repoFullName,
    ownerLogin,
    repoName,
  };
}

/**
 * Two association rows can reach one installation (a retained row for history
 * beside a healthy sibling). Deduplication keeps one sweep per repository, so
 * a repository is never handed to the handler twice in one run.
 */
function dedupeRepositories(repositories: RecoverableRepository[]): RecoverableRepository[] {
  const seen = new Map<string, RecoverableRepository>();
  for (const entry of repositories) {
    seen.set(`${entry.integration.id}:${entry.fullName}`, entry);
  }
  return [...seen.values()];
}

/** Joins the selected slice to the integration rows the handler needs. */
function repositoriesFromSlice(
  slice: Array<{ integrationId: string; repositoryId: number; fullName: string }>,
  integrations: PlatformIntegration[]
): RecoverableRepository[] {
  const byId = new Map(integrations.map(integration => [integration.id, integration]));
  const repositories: RecoverableRepository[] = [];
  for (const row of slice) {
    const integration = byId.get(row.integrationId);
    // The integration row can change between the two reads; a removed one is
    // swept by a later run.
    if (integration === undefined) continue;
    const [ownerLogin, repoName] = row.fullName.split('/');
    if (ownerLogin === undefined || ownerLogin === '') continue;
    if (repoName === undefined || repoName === '') continue;
    repositories.push({
      integration,
      repositoryId: row.repositoryId,
      fullName: row.fullName,
      ownerLogin,
      repoName,
    });
  }
  return dedupeRepositories(repositories);
}

/**
 * A repository renamed on GitHub keeps the integration row's old full name, and
 * the sweep's stored segments then read as a false mismatch that would bill a
 * request whose PR list returns nothing. Re-read the name once from the PR
 * response and skip the entry when it does not resolve to the same repository.
 */
function isKnownRepositoryName(pulls: OpenPullRequest[], entry: RecoverableRepository): boolean {
  const reported = pulls.find(pull => pull.baseRepoFullName !== null);
  if (reported === undefined) return true; // No pull request to verify against.
  const [ownerLogin, repoName] = reported.baseRepoFullName.split('/');
  if (ownerLogin === undefined || repoName === undefined) return false;
  return ownerLogin === entry.ownerLogin && repoName === entry.repoName;
}

async function resolveReviewOwner(integration: PlatformIntegration): Promise<Owner | null> {
  if (integration.owned_by_organization_id) {
    const botUserId = await getBotUserId(integration.owned_by_organization_id, 'code-review');
    // The webhook handler runs the review for the requester when the org has no
    // bot user yet; recovery must name the same owner or the integration's
    // already-missed reviews stay missed.
    const userId = botUserId ?? integration.kilo_requester_user_id ?? null;
    if (userId === null || userId === '') return null;
    return { type: 'org', id: integration.owned_by_organization_id, userId };
  }
  if (integration.owned_by_user_id) {
    return { type: 'user', id: integration.owned_by_user_id, userId: integration.owned_by_user_id };
  }
  return null;
}

/**
 * The per-integration prerequisites of a sweep: the review owner, a usable
 * installation id, and an authorized association. An integration with many
 * repositories in one slice repeats none of these lookups.
 */
type IntegrationReadiness =
  | { status: 'ready'; owner: Owner; installationId: number }
  | { status: 'without_owner' }
  | { status: 'unusable_installation' }
  | { status: 'unauthorized' }
  | { status: 'failed'; error: unknown };

async function readIntegrationReadiness(
  integration: PlatformIntegration
): Promise<IntegrationReadiness> {
  try {
    const owner = await resolveReviewOwner(integration);
    if (owner === null) return { status: 'without_owner' };

    const installationId = Number(integration.platform_installation_id);
    if (!Number.isInteger(installationId) || installationId <= 0) {
      warnExceptInTest('[recoverMissedReviews] Unusable installation', {
        integrationId: integration.id,
      });
      return { status: 'unusable_installation' };
    }

    // The selected association owns the delivery: installation-wide
    // authorization must never carry a different association's identity, as on
    // the webhook path.
    await assertGitHubInstallationRuntimeAuthorized(
      String(installationId),
      integration.github_app_type ?? 'standard',
      integration.id
    );
    return { status: 'ready', owner, installationId };
  } catch (error) {
    if (error instanceof GitHubRuntimeAuthorizationError) return { status: 'unauthorized' };
    return { status: 'failed', error };
  }
}

type PlannedRepository = { entry: RecoverableRepository; readiness: IntegrationReadiness };

/** Resolves the shared prerequisites once per integration of the slice. */
async function planRepositories(
  repositories: RecoverableRepository[]
): Promise<PlannedRepository[]> {
  const integrations = new Map<string, PlatformIntegration>();
  for (const entry of repositories) {
    integrations.set(entry.integration.id, entry.integration);
  }
  const limit = pLimit(RECOVER_CONCURRENCY);
  const readiness = new Map(
    await Promise.all(
      [...integrations].map(([integrationId, integration]) =>
        limit(async () => [integrationId, await readIntegrationReadiness(integration)] as const)
      )
    )
  );

  const planned: PlannedRepository[] = [];
  for (const entry of repositories) {
    const resolved = readiness.get(entry.integration.id);
    if (resolved === undefined) continue;
    planned.push({ entry, readiness: resolved });
  }
  return planned;
}

function reportRepositoryFailure(
  entry: RecoverableRepository,
  error: unknown,
  summary: RecoverMissedReviewsSummary
): void {
  summary.providerFailures += 1;
  captureException(error, {
    tags: { operation: 'recoverMissedReviews' },
    extra: { integrationId: entry.integration.id, repository: entry.fullName },
  });
  logExceptInTest('[recoverMissedReviews] Repository sweep failed:', {
    integrationId: entry.integration.id,
    repository: entry.fullName,
  });
}

/**
 * The webhook payload shape for a pull request read from the API, so recovery
 * runs through the webhook handler unchanged.
 *
 * The sweep cannot know which delivery it missed, so it replays the stricter
 * one. `synchronize` is the only action that runs the handler's merge-head
 * guard, and a recovered head that is a merge of base content a review already
 * covers must not start a second, billable review of that content.
 */
function toPullRequestPayload(
  pull: OpenPullRequest,
  entry: RecoverableRepository,
  installationId: number
): PullRequestPayload {
  return PullRequestPayloadSchema.parse({
    action: GITHUB_ACTION.SYNCHRONIZE,
    pull_request: {
      number: pull.number,
      title: pull.title,
      body: pull.body,
      state: 'open',
      draft: pull.draft,
      html_url: pull.htmlUrl,
      created_at: pull.createdAt,
      user: {
        id: pull.authorId,
        login: pull.authorLogin,
        avatar_url: pull.authorAvatarUrl,
        type: pull.authorType,
      },
      labels: pull.labels.map(name => ({ name })),
      head: {
        sha: pull.headSha,
        ref: pull.headRef,
        repo:
          pull.headRepoFullName === null
            ? null
            : {
                full_name: pull.headRepoFullName,
                ...(pull.headRepoCloneUrl === null ? {} : { clone_url: pull.headRepoCloneUrl }),
                ...(pull.headRepoHtmlUrl === null ? {} : { html_url: pull.headRepoHtmlUrl }),
              },
      },
      base: { sha: pull.baseSha, ref: pull.baseRef },
    },
    repository: {
      id: pull.baseRepoId,
      name: pull.baseRepoName || entry.repoName,
      full_name: pull.baseRepoFullName || entry.fullName,
      owner: { login: entry.ownerLogin },
    },
    installation: { id: installationId },
  });
}

/** The optional part of a stored configuration the restart gate reads. */
const RestartConfigSchema = CodeReviewAgentConfigSchema.partial();

/** Why a restart does not run under the owner's current configuration. */
type RestartRefusalReason =
  /** No readable configuration, so no restart runs unattended. */
  | 'config_unreadable'
  /** The owner removed this repository from the selected set. */
  | 'repository_not_selected'
  /** The pull request targets a branch the owner excluded from automatic reviews. */
  | 'branch_excluded'
  /** The owner asks the sweep to skip bot-authored pull requests. */
  | 'bot_pull_request'
  /** The current configuration would run this pull request as a standard review. */
  | 'review_type_not_selected'
  /** The organization's trial is access-blocked, so a restart could not run. */
  | 'organization_access_blocked'
  /** The organization's entitlement could not be read, so a restart is too uncertain. */
  | 'admission_check_failed';

type RestartAdmission =
  /** The current configuration admits the restart; the row saves it a read. */
  | { admitted: true; agentConfig: ReviewerConfigRow }
  | { admitted: false; reason: 'branch_excluded'; exclusionScope: BranchExclusionScope }
  | { admitted: false; reason: Exclude<RestartRefusalReason, 'branch_excluded'> };

/**
 * Whether the current configuration still selects the review type this row
 * stored.
 *
 * The webhook handler decides council or standard from the current
 * configuration and the pull request facts, and the dispatch that runs a
 * restart only re-checks that a council configuration is still active. Council
 * is the expensive path, so a restart repeats the whole decision here: a stored
 * council review the current configuration would start as standard is left for
 * a person, rather than spending council on a pull request the owner no longer
 * selects it for.
 *
 * An inactive council configuration needs no decision of its own, because the
 * dispatch already runs that restart as a standard review. A stored standard
 * review is never widened to council by a restart, which would spend the
 * council budget without a trigger.
 */
type StoredReviewTypeSelection = 'selected' | 'not_selected' | 'check_failed';

async function isStoredReviewTypeStillSelected(params: {
  review: CloudAgentCodeReview;
  pull: OpenPullRequest;
  config: z.infer<typeof RestartConfigSchema>;
  fallbackFullName: string;
  readEntitlement: () => Promise<AutomatedReviewEntitlement>;
}): Promise<StoredReviewTypeSelection> {
  const { review, pull, config, fallbackFullName, readEntitlement } = params;
  if (review.review_type !== 'council') return 'selected';

  const councilConfigActive = isCouncilActive(config.council);
  if (!councilConfigActive) return 'selected';

  const councilEnabledForRepo =
    Array.isArray(config.council_enabled_repository_ids) &&
    config.council_enabled_repository_ids.includes(pull.baseRepoId);
  // The entitlement lookup is a database read, so it runs only behind the two
  // cheap checks the handler also uses first. The same snapshot later answers
  // admission.
  let councilEntitled = false;
  if (councilEnabledForRepo) {
    const entitlement = await readEntitlement();
    if (entitlement.admission === 'check_failed') return 'check_failed';
    councilEntitled = entitlement.councilEntitled;
  }
  const prFacts: AutomatedReviewPrFacts = {
    isDraft: pull.draft,
    isBot: pull.authorType === 'Bot',
    isFork: isGitHubForkPullRequest(
      pull.headRepoFullName,
      pull.baseRepoFullName || fallbackFullName
    ),
    author: pull.authorLogin,
    labels: pull.labels,
  };

  return determineAutomatedReviewType(prFacts, {
    councilEntitled,
    councilConfigActive,
    councilEnabledForRepo,
    selection: { requiredLabels: config.council?.required_labels },
  }) === 'council'
    ? 'selected'
    : 'not_selected';
}

/**
 * Whether the owner's current Code Reviewer configuration admits this restart.
 *
 * The sweep hands a pull request without a review to the handler, which applies
 * every configuration rule. A restart reaches no handler, so it repeats the
 * rules a stored review can outlive: a repository the owner removed from the
 * selected set, a source branch the owner excluded from automatic reviews, a bot
 * pull request the owner asks to skip, and a review type the current
 * configuration no longer selects. A manual review keeps the request a person
 * made and is not subject to any of them.
 */
async function admitRestart(params: {
  owner: Owner;
  review: CloudAgentCodeReview;
  pull: OpenPullRequest;
  fallbackFullName: string;
  run: RecoveryRun;
}): Promise<RestartAdmission> {
  const { owner, review, pull, fallbackFullName, run } = params;
  let entitlementPromise: Promise<AutomatedReviewEntitlement> | undefined;
  const readEntitlement = () => {
    entitlementPromise ??= readRunAutomatedReviewEntitlement(run, owner, PLATFORM.GITHUB);
    return entitlementPromise;
  };
  const manualConfig = getManualCodeReviewConfig(review);
  let agentConfig: ReviewerConfigRow | null = null;

  // A manual review keeps the request a person made, so the configuration
  // rules below do not apply to it. The entitlement gate still does: an
  // unattended restart must not spend a run on a session the Worker refuses.
  if (manualConfig === null) {
    const storedConfig = await getAgentConfigForOwner(owner, 'code_review', PLATFORM.GITHUB);
    const parsedConfig = RestartConfigSchema.safeParse(storedConfig?.config);
    if (!parsedConfig.success) return { admitted: false, reason: 'config_unreadable' };
    const config = parsedConfig.data;

    if (
      config.repository_selection_mode === 'selected' &&
      Array.isArray(config.selected_repository_ids) &&
      !config.selected_repository_ids.includes(pull.baseRepoId)
    ) {
      return { admitted: false, reason: 'repository_not_selected' };
    }

    // Match the handler's precedence: an excluded branch takes priority over the bot rule.
    const branchExclusionScope = automatedReviewBranchExclusion(config, {
      repositoryId: pull.baseRepoId,
      headBranch: pull.headRef,
    });
    if (branchExclusionScope !== null) {
      return { admitted: false, reason: 'branch_excluded', exclusionScope: branchExclusionScope };
    }

    const skipBotPullRequests = config.skip_bot_pull_requests ?? true;
    if (skipBotPullRequests && pull.authorType === 'Bot') {
      return { admitted: false, reason: 'bot_pull_request' };
    }

    const reviewTypeSelection = await isStoredReviewTypeStillSelected({
      review,
      pull,
      config,
      fallbackFullName,
      readEntitlement,
    });
    if (reviewTypeSelection === 'check_failed') {
      return { admitted: false, reason: 'admission_check_failed' };
    }
    if (reviewTypeSelection === 'not_selected') {
      return { admitted: false, reason: 'review_type_not_selected' };
    }

    agentConfig = storedConfig ?? null;
  }

  // The webhook path skips a fresh delivery for an access-blocked organization;
  // an existing review's restart is the same admission. This runs after every
  // configuration refusal above, so the skip event counts only restarts that
  // would otherwise start. The next sweep re-reads the plan, so renewal needs
  // no stored state.
  const entitlement = await readEntitlement();
  if (entitlement.admission === 'access_blocked') {
    logAutomatedReviewAdmissionSkipped(PLATFORM.GITHUB);
    return { admitted: false, reason: 'organization_access_blocked' };
  }
  if (entitlement.admission === 'check_failed') {
    return { admitted: false, reason: 'admission_check_failed' };
  }

  return { admitted: true, agentConfig };
}

type ReviewTargetResolution =
  | {
      kind: 'ready';
      scope: ReviewScope;
      reviewIntegration: PlatformIntegration;
      reviewOwner: Owner;
    }
  | { kind: 'assigned_unavailable' }
  | { kind: 'without_owner' };

/**
 * Resolves the routing integration, owner and review scope of one installed
 * repository. The repository sweep and the targeted failed-review pass share
 * this decision, so both reach an assigned repository as the same organization.
 */
async function resolveReviewTarget(params: {
  entry: RecoverableRepository;
  owner: Owner;
  installationId: number;
  prNumber: number;
}): Promise<ReviewTargetResolution> {
  const { entry, owner, installationId, prNumber } = params;
  const routing = await resolveReviewRoutingIntegration(entry.integration, entry.repositoryId);
  if (routing.status === 'unavailable') return { kind: 'assigned_unavailable' };
  const reviewIntegration = routing.status === 'assigned' ? routing.integration : entry.integration;
  const reviewOwner =
    routing.status === 'assigned' ? await resolveReviewOwner(reviewIntegration) : owner;
  if (reviewOwner === null) return { kind: 'without_owner' };
  if (routing.status === 'assigned') {
    try {
      await assertGitHubInstallationRuntimeAuthorized(
        String(installationId),
        reviewIntegration.github_app_type ?? 'standard',
        reviewIntegration.id,
        'code_review',
        entry.repositoryId
      );
    } catch (error) {
      if (error instanceof GitHubRuntimeAuthorizationError) {
        return { kind: 'assigned_unavailable' };
      }
      throw error;
    }
  }
  return {
    kind: 'ready',
    scope: {
      owner: reviewOwner,
      platform: 'github',
      repoFullName: entry.fullName,
      prNumber,
      platformIntegrationId: reviewIntegration.id,
    },
    reviewIntegration,
    reviewOwner,
  };
}

function recordReviewTargetSkip(
  target: Exclude<ReviewTargetResolution, { kind: 'ready' }>,
  summary: RecoverMissedReviewsSummary
): void {
  if (target.kind === 'assigned_unavailable') {
    summary.skippedAssignedUnavailable += 1;
  } else {
    summary.skippedWithoutOwner += 1;
  }
}

/**
 * Failure causes that end an attempt before its agent sends a model request, so
 * a session without billing rows spent nothing.
 */
const NO_AGENT_RUN_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  'workspace_capacity',
  'workspace_setup_failed',
  'runtime_startup_failed',
  'repository_clone_failed',
  'sandbox_connection',
  'session_import_failed',
  'delivery_failed',
  'model_catalog_unavailable',
  'organization_unavailable',
]);

/**
 * Whether the failed session's measured spend admits one unattended restart.
 * Counts and logs a refusal.
 */
async function isRetrySpendWithinBound(params: {
  reviewId: string;
  reviewCreatedAt: string;
  failedCliSessionId: string | null;
  /** The failure proves the agent never ran, so a missing measurement is no spend. */
  neverRan: boolean;
  summary: RecoverMissedReviewsSummary;
}): Promise<boolean> {
  const { reviewId, reviewCreatedAt, failedCliSessionId, neverRan, summary } = params;
  const usage = failedCliSessionId
    ? await getSessionUsageFromBilling(failedCliSessionId, reviewCreatedAt)
    : null;
  if (usage === null) {
    if (neverRan) return true;
    summary.skippedRetrySpend += 1;
    logExceptInTest('[recoverMissedReviews] Failed review has no measurable retry spend', {
      reviewId,
      reason: 'usage_unavailable',
    });
    return false;
  }
  if (canRetryFailedSessionUsage(usage)) return true;
  summary.skippedRetrySpend += 1;
  logExceptInTest('[recoverMissedReviews] Failed review retry spend exceeds the bound', {
    reviewId,
    reason: 'expensive_session',
    totalTokensIn: usage.totalTokensIn,
    totalTokensOut: usage.totalTokensOut,
    totalCostMusd: usage.totalCostMusd,
  });
  return false;
}

/**
 * Restarts one failed review at the pull request head, under the shared
 * per-run start budget and the automatic attempt cap. Both the repository
 * slice and the targeted failed-review pass reach the restart sequence through
 * here, so neither can spend past either limit.
 */
async function restartFailedReview(params: {
  review: CloudAgentCodeReview;
  pull: OpenPullRequest;
  owner: Owner;
  scope: ReviewScope;
  fallbackFullName: string;
  run: RecoveryRun;
  /** The caller already admitted this failed session's spend. */
  spendAdmitted: boolean;
}): Promise<void> {
  const { review, pull, owner, scope, fallbackFullName, run, spendAdmitted } = params;
  const { summary } = run;

  // A review row at this head used to end the sweep's interest in it. A row
  // that stopped on a transient failure is not an answer: left alone, it keeps
  // the pull request's gate failed and its head never gets a review, because
  // nothing retries it without a person. Restart it here, under an attempt cap
  // so a persistent fault settles instead of billing a run every sweep.
  if (!isAutomaticallyRetryableFailure(review)) {
    summary.skippedExisting += 1;
    return;
  }
  // A cause this sweep can restart, with no attempts left: the next restart is
  // a person's, so report it once per review per run. The attempt rows are read
  // before the budget so a backlog run that already spent its runs still names
  // the head that needs that person.
  const attempts = await listCodeReviewAttempts(review.id);
  if (!isAutomaticallyRetryableReview(review, attempts.length)) {
    summary.retriesExhausted += 1;
    warnExceptInTest('[recoverMissedReviews] Review needs a manual restart', {
      reviewId: review.id,
      terminalReason: review.terminal_reason,
      attempts: attempts.length,
    });
    return;
  }
  const latestAttempt = attempts[attempts.length - 1];
  if (!spendAdmitted) {
    const failedCliSessionId = latestAttempt?.cli_session_id || review.cli_session_id || null;
    const admitted = await isRetrySpendWithinBound({
      reviewId: review.id,
      reviewCreatedAt: review.created_at,
      failedCliSessionId,
      neverRan:
        failedCliSessionId === null ||
        NO_AGENT_RUN_TERMINAL_REASONS.has(review.terminal_reason ?? ''),
      summary,
    });
    if (!admitted) return;
  }
  // A new review and a restart each cost one agent run, so both draw on the
  // same per-run start budget.
  if (run.startsReserved >= RECOVER_MISSED_REVIEWS_START_LIMIT) {
    summary.skippedStartLimit += 1;
    return;
  }
  // Reserve the slot synchronously, before any await, as the start path does:
  // several repositories sweep at once, and a retry starts a review, so it
  // spends the same per-run budget. The reservation is released below only
  // when no attempt was created.
  run.startsReserved += 1;
  summary.reviewsRetried += 1;
  let retried = false;
  let attemptCreated = false;
  try {
    const admission = await admitRestart({ owner, review, pull, fallbackFullName, run });
    if (!admission.admitted) {
      // No run was spent and nothing is left to count as a provider failure.
      summary.skippedRetryRefused += 1;
      if (admission.reason === 'branch_excluded') {
        logBranchExclusionSkip(scope, admission.exclusionScope);
      } else if (admission.reason !== 'organization_access_blocked') {
        // The access-blocked admission logged its own skip event; every other
        // refusal has only this line.
        logExceptInTest('[recoverMissedReviews] Restart refused by the current configuration', {
          reviewId: review.id,
          reason: admission.reason,
        });
      }
      return;
    }
    const retry = await retryFailedCodeReview({
      review,
      owner,
      retryReason: 'automatic_recovery',
      agentConfig: admission.agentConfig,
      claim: {
        ...(latestAttempt === undefined ? {} : { expectedLatestAttemptId: latestAttempt.id }),
        attemptLimit: AUTOMATIC_RETRY_ATTEMPT_LIMIT,
      },
    });
    if (retry.outcome === 'retried') {
      attemptCreated = true;
      retried = true;
      return;
    }
    if (retry.outcome === 'already_in_flight') {
      // Another caller reset this review or used its last attempt first.
      summary.skippedExisting += 1;
      return;
    }
    if (retry.outcome === 'active_review') {
      // Another review already holds the pull request's active publisher slot.
      summary.skippedActiveReview += 1;
      return;
    }
    if (retry.outcome === 'refused') {
      // The reviewer configuration cannot run this review, so no run was
      // spent and nothing is left to count as a provider failure.
      summary.skippedRetryRefused += 1;
      return;
    }
    // Dispatch refused the retried attempt, so the row is failed again. The
    // attempt row was created, so the shared budget stays charged.
    attemptCreated = true;
    summary.providerFailures += 1;
    warnExceptInTest('[recoverMissedReviews] Retried review failed again', {
      reviewId: review.id,
    });
    return;
  } finally {
    if (!retried) summary.reviewsRetried -= 1;
    if (!attemptCreated) run.startsReserved -= 1;
  }
}

/**
 * Restarts one recently failed review that the rotating repository slice would
 * not reach for months. The candidate query already selected it; this repeats
 * the same spend bound, installation routing, open-PR and head checks, restart
 * admission and shared start budget as the slice path.
 */
async function recoverFailedReviewCandidate(params: {
  candidate: FailedReviewCandidate;
  integration: PlatformIntegration | undefined;
  run: RecoveryRun;
}): Promise<void> {
  const { candidate, integration: storedIntegration, run } = params;
  const { summary } = run;

  if (storedIntegration === undefined) return;
  const workflowIntegration = await resolveWorkflowIntegration(storedIntegration);
  if (workflowIntegration === null) return;
  const entry = failedReviewRepository(candidate, workflowIntegration);
  if (entry === null) return;

  const spendAdmitted = await isRetrySpendWithinBound({
    reviewId: candidate.reviewId,
    reviewCreatedAt: candidate.reviewCreatedAt,
    failedCliSessionId: candidate.failedCliSessionId,
    neverRan: false,
    summary,
  });
  if (!spendAdmitted) return;

  const readiness = await readIntegrationReadiness(workflowIntegration);
  if (readiness.status === 'without_owner') {
    summary.skippedWithoutOwner += 1;
    return;
  }
  if (readiness.status === 'unauthorized' || readiness.status === 'unusable_installation') {
    summary.integrationsUnavailable += 1;
    return;
  }
  if (readiness.status === 'failed') {
    reportRepositoryFailure(entry, readiness.error, summary);
    return;
  }

  if (run.startsReserved >= RECOVER_MISSED_REVIEWS_START_LIMIT) {
    summary.skippedStartLimit += 1;
    return;
  }

  let pull: OpenPullRequest | null;
  try {
    pull = await fetchOpenPullRequestByNumber({
      installationId: String(readiness.installationId),
      owner: entry.ownerLogin,
      repo: entry.repoName,
      number: candidate.prNumber,
      appType: workflowIntegration.github_app_type ?? 'standard',
    });
  } catch (error) {
    if (isGitHubRepositoryAccessBlockedError(error)) {
      summary.blockedRepositories += 1;
      logExceptInTest('[recoverMissedReviews] Repository access blocked by GitHub; skipped', {
        integrationId: workflowIntegration.id,
        repository: entry.fullName,
      });
      return;
    }
    reportRepositoryFailure(entry, error, summary);
    return;
  }

  if (pull === null) {
    summary.skippedStale += 1;
    return;
  }
  if (!isKnownRepositoryName([pull], entry)) {
    warnExceptInTest('[recoverMissedReviews] Installed repository renamed on GitHub', {
      integrationId: workflowIntegration.id,
      repository: entry.fullName,
    });
    return;
  }
  if (pull.baseRepoId !== entry.repositoryId) {
    summary.skippedStale += 1;
    return;
  }
  if (pull.headSha !== candidate.headSha) {
    summary.skippedStale += 1;
    return;
  }
  if (pull.draft) {
    summary.skippedDraft += 1;
    return;
  }
  if (Date.parse(pull.updatedAt) < run.cutoffMs) {
    summary.skippedStale += 1;
    return;
  }

  const target = await resolveReviewTarget({
    entry,
    owner: readiness.owner,
    installationId: readiness.installationId,
    prNumber: pull.number,
  });
  if (target.kind !== 'ready') {
    recordReviewTargetSkip(target, summary);
    return;
  }
  if (target.reviewIntegration.id !== candidate.integrationId) {
    logExceptInTest('[recoverMissedReviews] Failed review assignment changed', {
      reviewId: candidate.reviewId,
      integrationId: candidate.integrationId,
      routedIntegrationId: target.reviewIntegration.id,
    });
    summary.skippedExisting += 1;
    return;
  }

  const existingReview = await findExistingReview(target.scope, pull.headSha);
  if (existingReview === null || existingReview.id !== candidate.reviewId) {
    summary.skippedExisting += 1;
    return;
  }
  await restartFailedReview({
    review: existingReview,
    pull,
    owner: target.reviewOwner,
    scope: target.scope,
    fallbackFullName: entry.fullName,
    run,
    spendAdmitted: true,
  });
}

async function recoverPullRequest(params: {
  pull: OpenPullRequest;
  entry: RecoverableRepository;
  owner: Owner;
  installationId: number;
  run: RecoveryRun;
}): Promise<void> {
  const { pull, entry, owner, installationId, run } = params;
  const { summary } = run;
  summary.pullRequestsConsidered += 1;

  if (pull.draft) {
    summary.skippedDraft += 1;
    return;
  }
  if (Date.parse(pull.updatedAt) < run.cutoffMs) {
    summary.skippedStale += 1;
    return;
  }

  const target = await resolveReviewTarget({
    entry,
    owner,
    installationId,
    prNumber: pull.number,
  });
  if (target.kind !== 'ready') {
    recordReviewTargetSkip(target, summary);
    return;
  }
  const { scope, reviewIntegration, reviewOwner } = target;

  const existingReview = await findExistingReview(scope, pull.headSha);
  if (existingReview !== null) {
    await restartFailedReview({
      review: existingReview,
      pull,
      owner: reviewOwner,
      scope,
      fallbackFullName: entry.fullName,
      run,
      spendAdmitted: false,
    });
    return;
  }
  // A review still in flight at an earlier head must not be superseded by a
  // synthetic synchronize event; the webhook path reaches this handler only
  // through the merge-commit and supersession logic that guards that case.
  const activeReviews = await findActiveReviewsForPR(scope, pull.headSha);
  if (activeReviews.length > 0) {
    summary.skippedActiveReview += 1;
    return;
  }
  // A restart spends the same per-run start budget as a new review.
  if (run.startsReserved >= RECOVER_MISSED_REVIEWS_START_LIMIT) {
    summary.skippedStartLimit += 1;
    return;
  }

  // Reserve the slot synchronously: several repositories sweep at once, and an
  // awaited handler call must not let a sibling start past the run's limit.
  run.startsReserved += 1;
  summary.reviewsStarted += 1;
  let started = false;
  try {
    const response = await handlePullRequestCodeReview(
      toPullRequestPayload(pull, entry, installationId),
      reviewIntegration
    );
    // The handler answers 202 when it queued a review, 200 when one of its
    // skip rules declines, and 500 when it failed. A merge head whose content a
    // finished review already covers is one of the declines: the handler gates
    // that head from the covering review instead of reviewing it again.
    if (response.status === 202) {
      started = true;
      return;
    }
    if (response.status >= 500) {
      summary.providerFailures += 1;
      return;
    }
    summary.refusedByHandler += 1;
  } finally {
    if (!started) {
      summary.reviewsStarted -= 1;
      run.startsReserved -= 1;
    }
  }
}

async function recoverRepository(
  entry: RecoverableRepository,
  owner: Owner,
  installationId: number,
  run: RecoveryRun
): Promise<void> {
  const { integration } = entry;

  const pulls = await fetchOpenPullRequests({
    installationId: String(installationId),
    owner: entry.ownerLogin,
    repo: entry.repoName,
    limit: RECOVER_MISSED_REVIEWS_PR_LIMIT,
    appType: integration.github_app_type ?? 'standard',
  });

  if (!isKnownRepositoryName(pulls, entry)) {
    warnExceptInTest('[recoverMissedReviews] Installed repository renamed on GitHub', {
      integrationId: integration.id,
      repository: entry.fullName,
    });
    return;
  }

  for (const pull of pulls) {
    try {
      await recoverPullRequest({ pull, entry, owner, installationId, run });
    } catch (error) {
      run.summary.providerFailures += 1;
      captureException(error, {
        tags: { operation: 'recoverMissedReviews' },
        extra: {
          integrationId: integration.id,
          repository: entry.fullName,
          pullRequest: pull.number,
        },
      });
      logExceptInTest('[recoverMissedReviews] Pull request sweep failed:', {
        integrationId: integration.id,
        repository: entry.fullName,
        pullRequest: pull.number,
      });
    }
  }
}

/**
 * Recover reviews whose pull request event never reached the webhook, and
 * recent retryable failures outside the rotating repository slice.
 *
 * An unhealthy integration, a missing review owner, or a runtime that has not
 * authorized the installation is skipped, exactly as a webhook delivery is. A
 * failure reading one repository, or on one pull request, is reported to Sentry
 * and does not stop the rest of the sweep.
 */
export async function recoverMissedReviews(
  options: { now?: Date } = {}
): Promise<RecoverMissedReviewsSummary> {
  const summary = summaryWith({});
  const now = options.now ?? new Date();
  const run: RecoveryRun = {
    cutoffMs: now.getTime() - RECOVER_MISSED_REVIEWS_LOOKBACK_HOURS * 60 * 60 * 1000,
    summary,
    startsReserved: 0,
    entitlements: new Map(),
  };
  const limit = pLimit(RECOVER_CONCURRENCY);

  // The targeted pass runs first so the shared start budget reaches recently
  // failed reviews before new reviews, and the slice path keeps its behavior
  // for everything else. A discovery failure is isolated so the repository
  // slice still runs.
  let candidates: FailedReviewCandidate[] = [];
  let candidateIntegrations = new Map<string, PlatformIntegration>();
  try {
    candidates = await readFailedReviewCandidates(now);
    candidateIntegrations = await readCandidateIntegrations(candidates);
  } catch (error) {
    candidates = [];
    candidateIntegrations = new Map();
    captureException(error, {
      tags: { operation: 'recoverMissedReviews', stage: 'failedReviewDiscovery' },
    });
    logExceptInTest(
      JSON.stringify({
        event: 'code_review.recover_failed_reviews_discovery_failed',
      })
    );
  }
  await Promise.all(
    candidates.map(candidate =>
      limit(async () => {
        try {
          await recoverFailedReviewCandidate({
            candidate,
            integration: candidateIntegrations.get(candidate.integrationId),
            run,
          });
        } catch (error) {
          summary.providerFailures += 1;
          captureException(error, {
            tags: { operation: 'recoverMissedReviews' },
            extra: {
              integrationId: candidate.integrationId,
              repository: candidate.repoFullName,
              pullRequest: candidate.prNumber,
            },
          });
          logExceptInTest('[recoverMissedReviews] Failed review candidate sweep failed:', {
            integrationId: candidate.integrationId,
            repository: candidate.repoFullName,
            pullRequest: candidate.prNumber,
          });
        }
      })
    )
  );

  const counts = await countInstalledRepositories();
  summary.unaddressableRepositories = counts.unaddressable;

  // An empty fleet answers an empty slice, so the run always reads exactly
  // once at its bound.
  const slice = await readRepositorySlice(recoverMissedReviewsSliceOffset(counts.addressable, now));
  const integrations =
    slice.length === 0
      ? []
      : await db
          .select()
          .from(platform_integrations)
          .where(
            inArray(
              platform_integrations.id,
              slice.map(row => row.integrationId)
            )
          );
  const repositories = repositoriesFromSlice(slice, integrations);
  summary.repositoriesConsidered = repositories.length;

  const planned = await planRepositories(repositories);
  await Promise.all(
    planned.map(({ entry, readiness }) =>
      limit(async () => {
        if (readiness.status === 'without_owner') {
          summary.skippedWithoutOwner += 1;
          return;
        }
        if (readiness.status === 'unauthorized' || readiness.status === 'unusable_installation') {
          summary.integrationsUnavailable += 1;
          return;
        }
        if (readiness.status === 'failed') {
          reportRepositoryFailure(entry, readiness.error, summary);
          return;
        }
        try {
          await recoverRepository(entry, readiness.owner, readiness.installationId, run);
        } catch (error) {
          if (isGitHubRepositoryAccessBlockedError(error)) {
            summary.blockedRepositories += 1;
            logExceptInTest('[recoverMissedReviews] Repository access blocked by GitHub; skipped', {
              integrationId: entry.integration.id,
              repository: entry.fullName,
            });
            return;
          }
          reportRepositoryFailure(entry, error, summary);
        }
      })
    )
  );

  return summary;
}
