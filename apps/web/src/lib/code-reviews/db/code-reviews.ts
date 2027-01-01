import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
} from '@kilocode/db/schema';
import { admitOperation, type LedgerDatabase } from '@kilocode/db/operation-ledger';
import { workGrantRuntimeKeys } from '@kilocode/db/unattended-work-grants';
import {
  publishWorkGrantRetirements,
  reconcileWorkGrants,
} from '@/lib/agent-config/db/unattended-work-grants';
import {
  clearCodeReviewActionRequiredRuntimeState,
  lockAgentConfigForOwner,
} from '@/lib/agent-config/db/agent-config-lock';
import {
  eq,
  and,
  or,
  asc,
  desc,
  count,
  ne,
  inArray,
  notInArray,
  sql,
  gt,
  gte,
  lt,
  lte,
  isNull,
  getTableColumns,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { captureException, captureMessage } from '@sentry/nextjs';
import type {
  CodeReviewThreadResolutionBinding,
  ReviewGuidelineImport,
} from '@kilocode/db/schema-types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { sanitizePostgresString } from '@kilocode/web-shared/lib/sanitize-jsonb';
import { getUniqueViolationConstraint } from '@/lib/db-errors';
import {
  CreateReviewParamsSchema,
  CodeReviewStatusSchema,
  CodeReviewTerminalReasonSchema,
} from '../core';
import { assertCouncilCreationAllowed } from '../core/council-entitlement';
import { DEFAULT_LIST_LIMIT, DEFAULT_LIST_OFFSET } from '../core/constants';
import {
  codeReviewLedgerIntent,
  settleCodeReviewLedgerRow,
  settleCodeReviewLedgerRows,
} from '../code-review-ledger';
import type {
  CodeReviewPlatform,
  CreateReviewParams,
  CodeReviewStatus,
  ListReviewsParams,
  Owner,
} from '../core';
import type { Owner as CanonicalOwner } from '@/lib/owner';
import type { CloudAgentCodeReview, CloudAgentCodeReviewAttempt } from '@kilocode/db/schema';
import type { CodeReviewCouncilResult, CodeReviewTerminalReason } from '@kilocode/db/schema-types';
import {
  CodeReviewPublicationStatus,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER,
} from '@kilocode/db/schema-types';
import {
  CODE_REVIEW_CANCELLATION_MESSAGES,
  isInFlightReviewStatus,
} from '@kilocode/app-shared/code-review';
import { isCodeReviewActionRequiredReason } from '../action-required-shared';
import {
  gitLabReviewInstanceCondition,
  type GitLabLegacyReviewIdentity,
} from './gitlab-review-identity';
import {
  activeCodeReviewWorkCondition,
  reconsiderableCodeReviewWorkCondition,
  FUNDED_CODE_REVIEW_BALANCE_THRESHOLD_MICRODOLLARS,
  isTerminalCodeReviewStatus,
  NON_TERMINAL_CODE_REVIEW_STATUSES,
  TERMINAL_CODE_REVIEW_STATUSES,
  MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER,
  MAX_CONCURRENT_CODE_REVIEWS_PER_FUNDED_USER,
  MAX_CONCURRENT_CODE_REVIEWS_PER_ORG,
  nonTerminalCodeReviewStatusListSql,
  staleQueuedCodeReviewCutoffSql,
  staleRunningCodeReviewCutoffSql,
  type PendingCodeReviewCreatedAtWindow,
} from '../dispatch/dispatch-constants';

type CodeReviewAttemptStatus = CodeReviewStatus;

export type InfraRetryAttemptResult =
  | {
      outcome: 'created';
      attempt: CloudAgentCodeReviewAttempt;
    }
  | {
      outcome: 'existing-for-attempt';
      attempt: CloudAgentCodeReviewAttempt;
    }
  | {
      outcome: 'existing-for-review';
      attempt: CloudAgentCodeReviewAttempt;
    }
  | {
      outcome: 'skipped-inactive';
      reviewStatus: string;
      terminalReason: string | null;
    };

type AttemptCallbackFields = {
  codeReviewId: string;
  attemptId?: string;
  status: CodeReviewAttemptStatus;
  sessionId?: string;
  cliSessionId?: string;
  executionId?: string;
  errorMessage?: string;
  terminalReason?: CodeReviewTerminalReason;
  startedAt?: Date;
  completedAt?: Date;
};

export type DispatchableCodeReviewOwnerCandidate =
  | { type: 'user'; id: string }
  | { type: 'org'; id: string };

export type DispatchableCodeReviewOwnerCandidatesResult = {
  owners: DispatchableCodeReviewOwnerCandidate[];
  hasMore: boolean;
};

export type ReviewScope = {
  owner: Owner;
  platform: CodeReviewPlatform;
  repoFullName: string;
  prNumber: number;
  platformIntegrationId?: string;
  providerRepositoryId?: string | null;
  gitLabInstanceUrl?: string;
  platformProjectId?: number;
};

/**
 * Review scope that names the platform integration. The previous-review lookup
 * requires it, so a review is matched only against reviews in the same scope.
 */
export type IntegrationReviewScope = ReviewScope & { platformIntegrationId: string };

function reviewOwnerCondition(owner: Owner) {
  return owner.type === 'org'
    ? eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id)
    : eq(cloud_agent_code_reviews.owned_by_user_id, owner.id);
}

function providerRepositoryCondition(id: string | null | undefined) {
  return id === undefined
    ? undefined
    : id === null
      ? isNull(cloud_agent_code_reviews.provider_repository_id)
      : eq(cloud_agent_code_reviews.provider_repository_id, id);
}

export type PreviousReviewLookupOptions = {
  /**
   * Prompt continuation is automatic-only, so the previous-review lookup
   * excludes manual rows by default. The fixed-thread binding can also follow a
   * manual review that published to the provider.
   */
  includeManualReviews?: boolean;
};

function reviewScopeConditions(
  scope: ReviewScope,
  gitLabLegacyReview?: GitLabLegacyReviewIdentity,
  options: PreviousReviewLookupOptions = {}
) {
  const identity = and(
    providerRepositoryCondition(scope.providerRepositoryId),
    scope.gitLabInstanceUrl === undefined
      ? undefined
      : gitLabReviewInstanceCondition(scope.gitLabInstanceUrl)
  );
  return [
    reviewOwnerCondition(scope.owner),
    eq(cloud_agent_code_reviews.platform, scope.platform),
    eq(cloud_agent_code_reviews.repo_full_name, scope.repoFullName),
    eq(cloud_agent_code_reviews.pr_number, scope.prNumber),
    gitLabLegacyReview && scope.platformIntegrationId
      ? or(
          identity,
          and(
            providerRepositoryCondition(null),
            gitLabReviewInstanceCondition(null, gitLabLegacyReview)
          )
        )
      : identity,
    scope.platformProjectId === undefined
      ? undefined
      : eq(cloud_agent_code_reviews.platform_project_id, scope.platformProjectId),
    ...(scope.platformIntegrationId
      ? [
          eq(cloud_agent_code_reviews.platform_integration_id, scope.platformIntegrationId),
          options.includeManualReviews ? undefined : isNull(cloud_agent_code_reviews.manual_config),
        ]
      : []),
  ];
}

export function providerPublishingCondition() {
  const field = sql.raw(`'${MANUAL_CODE_REVIEW_OUTPUT_MODE_FIELD}'`);
  const providerMode = sql.raw(`'${MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER}'`);
  return sql`(${cloud_agent_code_reviews.manual_config} IS NULL OR ${cloud_agent_code_reviews.manual_config}->>${field} = ${providerMode})`;
}

type MirroredStatusFields = {
  status: CodeReviewStatus;
  sessionId?: string;
  cliSessionId?: string;
  errorMessage?: string;
  terminalReason?: CodeReviewTerminalReason;
  startedAt?: Date;
  completedAt?: Date;
};

type MirroredStatusColumns = Pick<
  Partial<typeof cloud_agent_code_review_attempts.$inferInsert>,
  | 'status'
  | 'session_id'
  | 'cli_session_id'
  | 'error_message'
  | 'terminal_reason'
  | 'started_at'
  | 'completed_at'
  | 'updated_at'
>;

/**
 * Single mapping for every field mirrored between a review row and its attempt
 * rows. Both tables share these column names, so one builder keeps the callback
 * update and the parent update from drifting apart.
 */
function buildMirroredStatusColumns(fields: MirroredStatusFields): MirroredStatusColumns {
  const now = new Date().toISOString();
  const updateData: MirroredStatusColumns = {
    status: fields.status,
    updated_at: now,
  };

  if (fields.sessionId !== undefined) updateData.session_id = fields.sessionId;
  if (fields.cliSessionId !== undefined) updateData.cli_session_id = fields.cliSessionId;
  if (fields.errorMessage !== undefined) {
    updateData.error_message = sanitizePostgresString(fields.errorMessage);
  }
  if (fields.terminalReason !== undefined) updateData.terminal_reason = fields.terminalReason;
  if (fields.startedAt !== undefined) updateData.started_at = fields.startedAt.toISOString();
  if (fields.completedAt !== undefined) updateData.completed_at = fields.completedAt.toISOString();

  if (fields.status === 'running' && !fields.startedAt) {
    updateData.started_at = now;
  }
  if (isTerminalCodeReviewStatus(fields.status) && !fields.completedAt) {
    updateData.completed_at = now;
  }

  return updateData;
}

function buildAttemptUpdateData(
  fields: Omit<AttemptCallbackFields, 'codeReviewId'>
): Partial<typeof cloud_agent_code_review_attempts.$inferInsert> {
  return {
    ...buildMirroredStatusColumns(fields),
    ...(fields.executionId !== undefined ? { execution_id: fields.executionId } : {}),
  };
}

export type CancelledReviewRow = {
  id: string;
  prevStatus: 'pending' | 'queued' | 'running';
  sessionId: string | null;
  latestActiveAttemptId: string | null;
  checkRunId: number | null;
  headSha: string;
  headRef: string;
  prNumber: number;
  platform: CodeReviewPlatform;
  platformProjectId: number | null;
  platformIntegrationId: string | null;
  triggerSource: string | null;
};

type CodeReviewDatabase = typeof db | DrizzleTransaction;

function canCreateInfraRetryAttempt(review: { status: string; terminal_reason: string | null }) {
  return (
    review.terminal_reason !== 'superseded' &&
    !isCodeReviewActionRequiredReason(review.terminal_reason) &&
    isInFlightReviewStatus(review.status) &&
    review.status !== 'pending'
  );
}

function createCodeReviewErrorMetadata(params: CreateReviewParams) {
  return {
    owner: params.owner,
    platformIntegrationId: params.platformIntegrationId,
    repoFullName: params.repoFullName,
    prNumber: params.prNumber,
    prUrl: params.prUrl,
    headSha: params.headSha,
    platform: params.platform,
    platformProjectId: params.platformProjectId,
    manualConfig: params.manualConfig
      ? {
          outputMode: params.manualConfig.outputMode,
          hasInstructions: params.manualConfig.instructions !== null,
          modelSlug: params.manualConfig.agentConfig.model_slug,
          thinkingEffort: params.manualConfig.agentConfig.thinking_effort ?? null,
        }
      : null,
  };
}

function codeReviewInsertValues(
  params: CreateReviewParams
): typeof cloud_agent_code_reviews.$inferInsert {
  return {
    owned_by_organization_id: params.owner.type === 'org' ? params.owner.id : null,
    owned_by_user_id: params.owner.type === 'user' ? params.owner.id : null,
    platform_integration_id: params.platformIntegrationId,
    repo_full_name: params.repoFullName,
    pr_number: params.prNumber,
    pr_url: params.prUrl,
    pr_title: params.prTitle,
    pr_author: params.prAuthor,
    pr_author_github_id: params.prAuthorGithubId || null,
    base_ref: params.baseRef,
    head_ref: params.headRef,
    head_sha: params.headSha,
    platform: params.platform ?? 'github',
    platform_project_id: params.platformProjectId ?? null,
    gitlab_instance_url: params.gitLabInstanceUrl ?? null,
    provider_repository_id: params.providerRepositoryId ?? null,
    manual_config: params.manualConfig ?? null,
    manual_operation_key: params.manualOperationKey ?? null,
    review_type: params.reviewType ?? 'standard',
    trigger_source: params.triggerSource ?? null,
    agent_version: 'v2',
    status: 'pending',
  };
}

/**
 * Admits a `code_review`-domain ledger row for a newly created review using
 * `database` (a pool or an open transaction). The terminal settle later joins
 * by the operation key `review:<reviewId>`. A failure throws so the caller can
 * roll back an enclosing transaction; callers whose review row already
 * committed must use the best-effort `admitCodeReviewLedgerRow` wrapper.
 */
async function admitCodeReviewLedgerRowOn(
  database: LedgerDatabase,
  params: {
    reviewId: string;
    userId: string;
    orgId?: string | null;
    triggerSource: string | null;
  }
): Promise<void> {
  await admitOperation(database, {
    userId: params.userId,
    orgId: params.orgId ?? null,
    domain: 'code_review',
    intent: codeReviewLedgerIntent(params.triggerSource),
    operationKey: `review:${params.reviewId}`,
    taxonomy: 'never-replay',
    leaseSeconds: 60,
  });
}

/**
 * Admits a `code_review`-domain ledger row for a newly created review using the
 * pool `db`. Best-effort: the review row already committed, so a ledger write
 * failure must not fail review creation; the terminal settle then skips on the
 * missing row. A ledger write failure is logged and never thrown.
 */
export async function admitCodeReviewLedgerRow(params: {
  reviewId: string;
  userId: string;
  orgId?: string | null;
  triggerSource: string | null;
}): Promise<void> {
  try {
    await admitCodeReviewLedgerRowOn(db, params);
  } catch (error) {
    logExceptInTest('[code-review-ledger] Failed to admit code review ledger row', {
      reviewId: params.reviewId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function createCodeReview(params: CreateReviewParams): Promise<string> {
  try {
    CreateReviewParamsSchema.parse(params);
    await assertCouncilCreationAllowed({
      owner: params.owner,
      reviewType: params.reviewType,
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(codeReviewInsertValues(params))
      .returning({ id: cloud_agent_code_reviews.id });

    // Best-effort ledger admission (P1-A-07c): the review row already committed,
    // so a ledger write failure must not fail review creation.
    await admitCodeReviewLedgerRow({
      reviewId: review.id,
      userId: params.owner.userId,
      orgId: params.owner.type === 'org' ? params.owner.id : null,
      triggerSource: params.triggerSource ?? null,
    });

    return review.id;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'createCodeReview' },
      extra: { params: createCodeReviewErrorMetadata(params) },
    });
    throw error;
  }
}

/**
 * Unique indexes an automatic webhook review insert can conflict with. The
 * identity index is one review per commit; the active-publisher index is one
 * publishing review per pull request, regardless of commit.
 */
const WEBHOOK_REVIEW_IDENTITY_CONSTRAINT =
  'UQ_code_reviews_webhook_integration_repo_pr_sha_identity';
const ACTIVE_PUBLISHER_CONSTRAINT = 'UQ_code_reviews_active_publisher_instance';

export type CodeReviewInsertConflict = 'same-head' | 'active-publisher';

/**
 * Names the unique conflict a review insert raised, or null for any other
 * failure. The constraint name is the only reliable discriminator: the
 * same-head index also covers reviews that finished long ago, and every other
 * error must keep its own diagnosis.
 */
export function codeReviewInsertConflict(error: unknown): CodeReviewInsertConflict | null {
  const constraint = getUniqueViolationConstraint(error);
  if (constraint === WEBHOOK_REVIEW_IDENTITY_CONSTRAINT) return 'same-head';
  if (constraint === ACTIVE_PUBLISHER_CONSTRAINT) return 'active-publisher';
  return null;
}

/**
 * An automatic webhook review could not be inserted because another review is
 * publishing for the same pull request at a different commit. This is an
 * expected delivery race, not a failure: the caller confirms the incoming
 * commit with the provider, then cancels the observed review and retries.
 */
export class CodeReviewActivePublisherConflictError extends Error {
  constructor() {
    super('Another review is publishing for this pull request');
    this.name = 'CodeReviewActivePublisherConflictError';
  }
}

/**
 * Creates a review unless one already exists for the same webhook identity, then
 * returns the review that already exists instead of failing the caller with a
 * unique violation.
 *
 * A webhook delivery can repeat, or race with a parallel delivery at the same
 * head SHA. The insert decides the winner, so two callers that both read no
 * review still resolve to one row. The ledger row is admitted after commit, and
 * only for the caller that created the review.
 *
 * A conflict on the active-publisher index is not a duplicate: another commit is
 * publishing for this pull request. It is raised as
 * {@link CodeReviewActivePublisherConflictError} so the caller can confirm the
 * incoming commit with the provider before it cancels anything.
 */
export async function createCodeReviewIfAbsent(
  scope: ReviewScope,
  params: CreateReviewParams
): Promise<{ reviewId: string; created: boolean }> {
  try {
    CreateReviewParamsSchema.parse(params);
    await assertCouncilCreationAllowed({
      owner: params.owner,
      reviewType: params.reviewType,
    });
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values(codeReviewInsertValues(params))
      .returning({ id: cloud_agent_code_reviews.id });

    // Best-effort ledger admission (P1-A-07c): the review row already committed,
    // so a ledger write failure must not fail review creation.
    await admitCodeReviewLedgerRow({
      reviewId: review.id,
      userId: params.owner.userId,
      orgId: params.owner.type === 'org' ? params.owner.id : null,
      triggerSource: params.triggerSource ?? null,
    });

    return { reviewId: review.id, created: true };
  } catch (error) {
    const conflict = codeReviewInsertConflict(error);
    if (conflict === 'same-head' && params.platformIntegrationId) {
      const existing = await findConflictWinnerWithDatabase(db, scope, {
        platformIntegrationId: params.platformIntegrationId,
        repoFullName: params.repoFullName,
        prNumber: params.prNumber,
        headSha: params.headSha,
      });
      if (existing) return { reviewId: existing.id, created: false };
    }
    if (conflict === 'active-publisher') {
      throw new CodeReviewActivePublisherConflictError();
    }
    logExceptInTest('code_review_create_failed', {
      event: 'code_review_create_failed',
      operation: 'createCodeReviewIfAbsent',
      platform: params.platform,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      headSha: params.headSha,
    });
    captureException(error, {
      tags: { operation: 'createCodeReviewIfAbsent' },
      extra: { params: createCodeReviewErrorMetadata(params) },
    });
    throw error;
  }
}

/**
 * The review at the incoming commit in this scope, including a manual review
 * that publishes through the provider. A manual review at the same commit
 * already covers this delivery, so it must not be cancelled or duplicated.
 */
export async function findSameHeadReviewForWebhook(
  scope: ReviewScope,
  params: Pick<CreateReviewParams, 'repoFullName' | 'prNumber' | 'headSha'> & {
    platformIntegrationId: string;
  }
): Promise<Pick<CloudAgentCodeReview, 'id'> | null> {
  try {
    return await findConflictWinnerWithDatabase(db, scope, params);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findSameHeadReviewForWebhook' },
      extra: { scope, params },
    });
    throw error;
  }
}

export type SupersedeActivePublisherResult =
  | { kind: 'created'; reviewId: string; cancelled: CancelledReviewRow[] }
  | { kind: 'reused'; reviewId: string };

/**
 * Cancels the observed publishing review at another commit and retries the
 * insert, both in one transaction. A retry that conflicts again rolls the
 * cancellation back, so the caller's contention answer leaves the other review
 * untouched. Ledger settlement, worker cancellation and check-run cleanup
 * belong to the caller and run after commit.
 */
export async function supersedeActivePublisherAndCreateReview(input: {
  scope: ReviewScope;
  params: CreateReviewParams;
  blockerId: string;
}): Promise<SupersedeActivePublisherResult> {
  const { scope, params, blockerId } = input;
  try {
    CreateReviewParamsSchema.parse(params);
    await assertCouncilCreationAllowed({
      owner: params.owner,
      reviewType: params.reviewType,
    });
    const result = await db.transaction(async tx => {
      const cancelled = await cancelSupersededReviewByIdInTransaction(
        tx,
        scope,
        blockerId,
        params.headSha
      );
      const [review] = await tx
        .insert(cloud_agent_code_reviews)
        .values(codeReviewInsertValues(params))
        .returning({ id: cloud_agent_code_reviews.id });
      return { reviewId: review.id, cancelled };
    });

    // The review row and the cancellation committed together; a ledger failure
    // must not report the review as failed.
    await admitCodeReviewLedgerRow({
      reviewId: result.reviewId,
      userId: params.owner.userId,
      orgId: params.owner.type === 'org' ? params.owner.id : null,
      triggerSource: params.triggerSource ?? null,
    });

    return { kind: 'created', ...result };
  } catch (error) {
    const conflict = codeReviewInsertConflict(error);
    if (conflict === 'same-head' && params.platformIntegrationId) {
      const existing = await findConflictWinnerWithDatabase(db, scope, {
        platformIntegrationId: params.platformIntegrationId,
        repoFullName: params.repoFullName,
        prNumber: params.prNumber,
        headSha: params.headSha,
      });
      if (existing) return { kind: 'reused', reviewId: existing.id };
    }
    if (conflict === 'active-publisher') {
      throw new CodeReviewActivePublisherConflictError();
    }
    logExceptInTest('code_review_create_failed', {
      event: 'code_review_create_failed',
      operation: 'supersedeActivePublisherAndCreateReview',
      platform: params.platform,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      headSha: params.headSha,
    });
    captureException(error, {
      tags: { operation: 'supersedeActivePublisherAndCreateReview' },
      extra: { params: createCodeReviewErrorMetadata(params) },
    });
    throw error;
  }
}

export async function createVerifiedGitLabWebhookReview(
  params: CreateReviewParams & {
    gitLabInstanceUrl: string;
    platformIntegrationId: string;
    platformProjectId: number;
    providerRepositoryId: string;
  }
): Promise<{ reviewId: string; cancelled: CancelledReviewRow[] }> {
  CreateReviewParamsSchema.parse(params);
  const result = await db.transaction(async tx => {
    const scope: ReviewScope = {
      owner: params.owner,
      platform: 'gitlab',
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      platformIntegrationId: params.platformIntegrationId,
      gitLabInstanceUrl: params.gitLabInstanceUrl,
      providerRepositoryId: null,
      platformProjectId: params.platformProjectId,
    };
    const identity = {
      platformIntegrationId: params.platformIntegrationId,
      platformProjectId: params.platformProjectId,
      prUrl: params.prUrl,
    };
    const cancelled = await cancelCodeReviewsWithDatabase(tx, {
      targetPredicate: sql`${and(...reviewScopeConditions(scope, identity))}`,
      terminalReason: 'superseded',
      errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByVerifiedMergeRequestDelivery,
      clearDispatchReservation: false,
    });
    const [review] = await tx
      .insert(cloud_agent_code_reviews)
      .values(codeReviewInsertValues(params))
      .returning({ id: cloud_agent_code_reviews.id });
    return { reviewId: review.id, cancelled };
  });
  await settleCancelledReviews(result.cancelled, 'superseded');
  await admitCodeReviewLedgerRow({
    reviewId: result.reviewId,
    userId: params.owner.userId,
    orgId: params.owner.type === 'org' ? params.owner.id : null,
    triggerSource: params.triggerSource ?? null,
  });
  return result;
}

export async function getCodeReviewById(reviewId: string): Promise<CloudAgentCodeReview | null> {
  try {
    // Do NOT select the heavy `council_result` or `repository_review_instructions_imports`
    // JSONB: this getter feeds many hot, non-detail callers (status/usage callbacks, CLI,
    // dispatch, cancel/retrigger) that never read them. The columns are kept off the wire and
    // returned as null; the review-detail `get` procedure loads `council_result` explicitly
    // via `getCodeReviewCouncilResult`. Returning the full row type avoids churning every caller.
    const {
      council_result: _councilResult,
      repository_review_instructions_imports: _repositoryReviewInstructionsImports,
      ...columns
    } = getTableColumns(cloud_agent_code_reviews);
    const [review] = await db
      .select(columns)
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    return review
      ? { ...review, council_result: null, repository_review_instructions_imports: null }
      : null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getCodeReviewById' },
      extra: { reviewId },
    });
    throw error;
  }
}

export type CodeReviewForFixSession = Pick<
  CloudAgentCodeReview,
  | 'owned_by_user_id'
  | 'owned_by_organization_id'
  | 'platform_integration_id'
  | 'repo_full_name'
  | 'pr_number'
  | 'pr_url'
  | 'pr_author'
  | 'head_ref'
  | 'head_sha'
  | 'platform'
>;

/**
 * Fetches only the columns needed to authorize and launch a fix-review session,
 * avoiding attempts, billing usage, council results, container cost, and owner
 * agent config lookups performed by the review-detail read.
 */
export async function getCodeReviewForFixSession(
  reviewId: string
): Promise<CodeReviewForFixSession | null> {
  try {
    const [review] = await db
      .select({
        owned_by_user_id: cloud_agent_code_reviews.owned_by_user_id,
        owned_by_organization_id: cloud_agent_code_reviews.owned_by_organization_id,
        platform_integration_id: cloud_agent_code_reviews.platform_integration_id,
        repo_full_name: cloud_agent_code_reviews.repo_full_name,
        pr_number: cloud_agent_code_reviews.pr_number,
        pr_url: cloud_agent_code_reviews.pr_url,
        pr_author: cloud_agent_code_reviews.pr_author,
        head_ref: cloud_agent_code_reviews.head_ref,
        head_sha: cloud_agent_code_reviews.head_sha,
        platform: cloud_agent_code_reviews.platform,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    return review ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getCodeReviewForFixSession' },
      extra: { reviewId },
    });
    throw error;
  }
}

/**
 * Fetches ONLY the persisted `council_result` for a review (council runs). Kept separate
 * from `getCodeReviewById` so the heavy JSONB is loaded solely by the review-detail path
 * that renders it, not by every full-row read.
 */
export async function getCodeReviewCouncilResult(
  reviewId: string
): Promise<CodeReviewCouncilResult | null> {
  const [row] = await db
    .select({ council_result: cloud_agent_code_reviews.council_result })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.id, reviewId))
    .limit(1);

  return row?.council_result ?? null;
}

export async function listDispatchableCodeReviewOwnerCandidates(
  params: {
    limit?: number;
    pendingCreatedAtWindow?: PendingCodeReviewCreatedAtWindow;
    excludeBitbucket?: boolean;
  } = {}
): Promise<DispatchableCodeReviewOwnerCandidatesResult> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 1_000));
  const staleQueuedCutoff = staleQueuedCodeReviewCutoffSql();
  const staleRunningCutoff = staleRunningCodeReviewCutoffSql();
  const { pendingCreatedAtWindow } = params;
  const bitbucketExclusion = params.excludeBitbucket
    ? sql`AND ${cloud_agent_code_reviews.platform} != 'bitbucket'`
    : sql``;

  try {
    const result = await db.execute<{
      owner_type: 'user' | 'org';
      owner_id: string;
    }>(sql`
      WITH reconsiderable_work AS (
        SELECT
          CASE
            WHEN ${cloud_agent_code_reviews.owned_by_organization_id} IS NOT NULL THEN 'org'
            ELSE 'user'
          END AS owner_type,
          COALESCE(
            ${cloud_agent_code_reviews.owned_by_organization_id}::text,
            ${cloud_agent_code_reviews.owned_by_user_id}
          ) AS owner_id,
          MIN(${cloud_agent_code_reviews.created_at}) AS oldest_reconsiderable_at
        FROM ${cloud_agent_code_reviews}
        WHERE ${reconsiderableCodeReviewWorkCondition(staleQueuedCutoff, pendingCreatedAtWindow)}
          ${bitbucketExclusion}
        GROUP BY owner_type, owner_id
      ), active_work AS (
        SELECT
          reconsiderable_work.owner_type,
          reconsiderable_work.owner_id,
          COUNT(*) AS active_count
        FROM ${cloud_agent_code_reviews}
        INNER JOIN reconsiderable_work
          ON reconsiderable_work.owner_type = CASE
            WHEN ${cloud_agent_code_reviews.owned_by_organization_id} IS NOT NULL THEN 'org'
            ELSE 'user'
          END
          AND reconsiderable_work.owner_id = COALESCE(
            ${cloud_agent_code_reviews.owned_by_organization_id}::text,
            ${cloud_agent_code_reviews.owned_by_user_id}
          )
        WHERE ${activeCodeReviewWorkCondition(staleQueuedCutoff, staleRunningCutoff)}
        GROUP BY reconsiderable_work.owner_type, reconsiderable_work.owner_id
      ), capacity_candidates AS (
        SELECT
          reconsiderable_work.owner_type,
          reconsiderable_work.owner_id,
          reconsiderable_work.oldest_reconsiderable_at,
          COALESCE(active_work.active_count, 0) AS active_count,
          CASE
            WHEN reconsiderable_work.owner_type = 'org'
              THEN ${MAX_CONCURRENT_CODE_REVIEWS_PER_ORG}::bigint
            WHEN COALESCE(
              ${kilocode_users.total_microdollars_acquired},
              0
            ) - COALESCE(${kilocode_users.microdollars_used}, 0) > ${FUNDED_CODE_REVIEW_BALANCE_THRESHOLD_MICRODOLLARS}
              -- The stored balance still counts credits whose due expiration is unprocessed.
              AND COALESCE(${kilocode_users.next_credit_expiration_at} > now(), true)
              THEN ${MAX_CONCURRENT_CODE_REVIEWS_PER_FUNDED_USER}::bigint
            ELSE ${MAX_CONCURRENT_CODE_REVIEWS_PER_DEFAULT_USER}::bigint
          END AS capacity_limit
        FROM reconsiderable_work
        LEFT JOIN active_work
          ON active_work.owner_type = reconsiderable_work.owner_type
          AND active_work.owner_id = reconsiderable_work.owner_id
        LEFT JOIN ${kilocode_users}
          ON reconsiderable_work.owner_type = 'user'
          AND ${kilocode_users.id} = reconsiderable_work.owner_id
      )
      SELECT owner_type, owner_id
      FROM capacity_candidates
      WHERE active_count < capacity_limit
      ORDER BY oldest_reconsiderable_at ASC, owner_type ASC, owner_id ASC
      LIMIT ${limit + 1}
    `);

    const hasMore = result.rows.length > limit;
    const owners = result.rows.slice(0, limit).map(row =>
      row.owner_type === 'org'
        ? ({
            type: 'org',
            id: row.owner_id,
          } satisfies DispatchableCodeReviewOwnerCandidate)
        : ({
            type: 'user',
            id: row.owner_id,
          } satisfies DispatchableCodeReviewOwnerCandidate)
    );

    return { owners, hasMore };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'listDispatchableCodeReviewOwnerCandidates' },
      extra: { limit },
    });
    throw error;
  }
}

export async function listCodeReviewAttempts(
  codeReviewId: string
): Promise<CloudAgentCodeReviewAttempt[]> {
  try {
    return await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId))
      .orderBy(asc(cloud_agent_code_review_attempts.attempt_number));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'listCodeReviewAttempts' },
      extra: { codeReviewId },
    });
    throw error;
  }
}

export async function getLatestCodeReviewAttempt(
  codeReviewId: string
): Promise<CloudAgentCodeReviewAttempt | null> {
  try {
    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId))
      .orderBy(desc(cloud_agent_code_review_attempts.attempt_number))
      .limit(1);

    return attempt ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getLatestCodeReviewAttempt' },
      extra: { codeReviewId },
    });
    throw error;
  }
}

const callbackProofAttempt = alias(cloud_agent_code_review_attempts, 'proof_attempt');
const callbackLatestAttempt = alias(cloud_agent_code_review_attempts, 'latest_attempt');

export type CodeReviewCallbackContext = {
  review: CloudAgentCodeReview;
  proofAttempt: CloudAgentCodeReviewAttempt;
  latestAttempt: CloudAgentCodeReviewAttempt;
};

/**
 * Single-query read for STS code-review callback authorization. Anchors on the
 * proof attempt (so a missing or foreign attempt returns null without touching
 * the review), joins the review without its heavy JSONB columns, and left-joins
 * only a strictly newer attempt so a non-stale callback reuses the proof row.
 */
export async function getCodeReviewCallbackContext(
  reviewId: string,
  attemptId: string
): Promise<CodeReviewCallbackContext | null> {
  try {
    // Match `getCodeReviewById`: heavy JSONB columns stay off the wire and are
    // returned as null instead of being fetched and deserialized.
    const {
      council_result: _councilResult,
      repository_review_instructions_imports: _repositoryReviewInstructionsImports,
      ...reviewColumns
    } = getTableColumns(cloud_agent_code_reviews);

    const [row] = await db
      .select({
        review: reviewColumns,
        proofAttempt: getTableColumns(callbackProofAttempt),
        latestAttempt: getTableColumns(callbackLatestAttempt),
      })
      .from(callbackProofAttempt)
      .innerJoin(
        cloud_agent_code_reviews,
        eq(cloud_agent_code_reviews.id, callbackProofAttempt.code_review_id)
      )
      .leftJoin(
        callbackLatestAttempt,
        and(
          eq(callbackLatestAttempt.code_review_id, callbackProofAttempt.code_review_id),
          sql`${callbackLatestAttempt.attempt_number} = (
            SELECT candidate.attempt_number
            FROM cloud_agent_code_review_attempts AS candidate
            WHERE candidate.code_review_id = ${callbackProofAttempt.code_review_id}
              AND candidate.attempt_number > ${callbackProofAttempt.attempt_number}
            ORDER BY candidate.attempt_number DESC
            LIMIT 1
          )`
        )
      )
      .where(
        and(
          eq(callbackProofAttempt.code_review_id, reviewId),
          eq(callbackProofAttempt.id, attemptId)
        )
      )
      .limit(1);

    if (!row) return null;

    const review: CloudAgentCodeReview = {
      ...row.review,
      council_result: null,
      repository_review_instructions_imports: null,
    };
    const proofAttempt = row.proofAttempt as CloudAgentCodeReviewAttempt;
    const latestAttempt = row.latestAttempt?.id
      ? (row.latestAttempt as CloudAgentCodeReviewAttempt)
      : proofAttempt;

    return { review, proofAttempt, latestAttempt };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getCodeReviewCallbackContext' },
      extra: { reviewId, attemptId },
    });
    throw error;
  }
}

export async function getCodeReviewAttemptForReview(
  codeReviewId: string,
  attemptId: string,
  captureOperation?: string
): Promise<CloudAgentCodeReviewAttempt | null> {
  try {
    const [attempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(
        and(
          eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId),
          eq(cloud_agent_code_review_attempts.id, attemptId)
        )
      )
      .limit(1);

    return attempt ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: captureOperation ?? 'getCodeReviewAttemptForReview' },
      extra: { codeReviewId, attemptId },
    });
    throw error;
  }
}

export async function createCodeReviewAttempt(params: {
  codeReviewId: string;
  retryOfAttemptId?: string;
  retryReason?: string;
  status?: CodeReviewAttemptStatus;
  sessionId?: string;
  cliSessionId?: string;
  executionId?: string;
  errorMessage?: string;
  terminalReason?: CodeReviewTerminalReason;
  startedAt?: Date;
  completedAt?: Date;
  analyticsEnabledAtDispatch?: boolean;
}): Promise<CloudAgentCodeReviewAttempt> {
  try {
    return await db.transaction(async tx => {
      await tx
        .select({ id: cloud_agent_code_reviews.id })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
        .for('update')
        .limit(1);

      const [latest] = await tx
        .select({
          attempt_number: cloud_agent_code_review_attempts.attempt_number,
        })
        .from(cloud_agent_code_review_attempts)
        .where(eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId))
        .orderBy(desc(cloud_agent_code_review_attempts.attempt_number))
        .limit(1);

      const attemptNumber = (latest?.attempt_number ?? 0) + 1;
      const status = params.status ?? 'pending';
      const now = new Date();

      const [attempt] = await tx
        .insert(cloud_agent_code_review_attempts)
        .values({
          code_review_id: params.codeReviewId,
          attempt_number: attemptNumber,
          retry_of_attempt_id: params.retryOfAttemptId ?? null,
          retry_reason: params.retryReason ?? null,
          session_id: params.sessionId ?? null,
          cli_session_id: params.cliSessionId ?? null,
          execution_id: params.executionId ?? null,
          analytics_enabled_at_dispatch: params.analyticsEnabledAtDispatch ?? null,
          status,
          error_message:
            params.errorMessage === undefined ? null : sanitizePostgresString(params.errorMessage),
          terminal_reason: params.terminalReason ?? null,
          started_at:
            params.startedAt?.toISOString() ?? (status === 'running' ? now.toISOString() : null),
          completed_at:
            params.completedAt?.toISOString() ??
            (isTerminalCodeReviewStatus(status) ? now.toISOString() : null),
        })
        .returning();

      if (!attempt) {
        throw new Error('Failed to create code review attempt');
      }

      return attempt;
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: 'createCodeReviewAttempt' },
      extra: { params },
    });
    throw error;
  }
}

async function createInfraRetryAttemptIfMissingOn(
  tx: DrizzleTransaction,
  review: { status: string; terminalReason: string | null },
  params: { codeReviewId: string; retryOfAttemptId: string; retryReason: string }
): Promise<InfraRetryAttemptResult> {
  if (
    !canCreateInfraRetryAttempt({
      status: review.status,
      terminal_reason: review.terminalReason,
    })
  ) {
    return {
      outcome: 'skipped-inactive',
      reviewStatus: review.status,
      terminalReason: review.terminalReason,
    };
  }

  const attempts = await tx
    .select()
    .from(cloud_agent_code_review_attempts)
    .where(eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId))
    .orderBy(desc(cloud_agent_code_review_attempts.attempt_number));

  const sourceAttempt = attempts.find(attempt => attempt.id === params.retryOfAttemptId);
  if (!sourceAttempt) {
    throw new Error(
      `Code review attempt ${params.retryOfAttemptId} not found for review ${params.codeReviewId}`
    );
  }

  const existingForAttempt = attempts.find(
    attempt =>
      attempt.retry_reason === params.retryReason &&
      attempt.retry_of_attempt_id === params.retryOfAttemptId
  );
  if (existingForAttempt) {
    return { outcome: 'existing-for-attempt', attempt: existingForAttempt };
  }

  const existingForReview = attempts.find(attempt => attempt.retry_reason === params.retryReason);
  if (existingForReview) {
    return { outcome: 'existing-for-review', attempt: existingForReview };
  }

  const latestAttemptNumber = attempts[0]?.attempt_number ?? 0;

  const [attempt] = await tx
    .insert(cloud_agent_code_review_attempts)
    .values({
      code_review_id: params.codeReviewId,
      attempt_number: latestAttemptNumber + 1,
      retry_of_attempt_id: params.retryOfAttemptId,
      retry_reason: params.retryReason,
      analytics_enabled_at_dispatch: sourceAttempt.analytics_enabled_at_dispatch,
      status: 'pending',
    })
    .returning();

  if (!attempt) {
    throw new Error('Failed to create infra retry attempt');
  }

  return { outcome: 'created', attempt };
}

export async function createInfraRetryAttemptIfMissing(params: {
  codeReviewId: string;
  retryOfAttemptId: string;
  /** Defaults to 'infra_failure'. A caller with its own bound may pass a distinct reason. */
  retryReason?: string;
}): Promise<InfraRetryAttemptResult> {
  const retryReason = params.retryReason ?? 'infra_failure';
  try {
    return await db.transaction(async tx => {
      const [review] = await tx
        .select({
          id: cloud_agent_code_reviews.id,
          status: cloud_agent_code_reviews.status,
          terminalReason: cloud_agent_code_reviews.terminal_reason,
        })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
        .for('update')
        .limit(1);

      if (!review) {
        throw new Error(`Code review ${params.codeReviewId} not found`);
      }

      return createInfraRetryAttemptIfMissingOn(tx, review, {
        codeReviewId: params.codeReviewId,
        retryOfAttemptId: params.retryOfAttemptId,
        retryReason,
      });
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: 'createInfraRetryAttemptIfMissing' },
      extra: { params },
    });
    throw error;
  }
}

type AttemptCallbackParams = AttemptCallbackFields & {
  verifiedAttempt?: Pick<CloudAgentCodeReviewAttempt, 'id' | 'code_review_id'> & {
    session_id?: string | null;
  };
};

type AttemptResolution = {
  attempt: CloudAgentCodeReviewAttempt;
  claimed: boolean;
  retryAttemptDeferred?: boolean;
  sessionMismatch?: boolean;
  /** Session id on the attempt row before this callback's update. */
  previousSessionId: string | null;
  /**
   * Latest attempt observed while resolving implicit callbacks. Present for
   * both implicit branches so callers skip a follow-up latest-attempt read.
   */
  latestAttempt?: CloudAgentCodeReviewAttempt | null;
};

async function getLatestAttemptOn(
  database: CodeReviewDatabase,
  codeReviewId: string
): Promise<CloudAgentCodeReviewAttempt | null> {
  const [attempt] = await database
    .select()
    .from(cloud_agent_code_review_attempts)
    .where(eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId))
    .orderBy(desc(cloud_agent_code_review_attempts.attempt_number))
    .limit(1);
  return attempt ?? null;
}

async function getAttemptForReviewOn(
  database: CodeReviewDatabase,
  codeReviewId: string,
  attemptId: string
): Promise<CloudAgentCodeReviewAttempt | null> {
  const [attempt] = await database
    .select()
    .from(cloud_agent_code_review_attempts)
    .where(
      and(
        eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId),
        eq(cloud_agent_code_review_attempts.id, attemptId)
      )
    )
    .limit(1);
  return attempt ?? null;
}

function isInfraCodeReviewRetryAttempt(attempt: CloudAgentCodeReviewAttempt): boolean {
  return attempt.retry_reason === 'infra_failure' || attempt.retry_of_attempt_id !== null;
}

const CODE_REVIEW_ATTEMPT_COLUMNS = getTableColumns(cloud_agent_code_review_attempts);
const CODE_REVIEW_ATTEMPT_COLUMN_NAMES = Object.values(CODE_REVIEW_ATTEMPT_COLUMNS).map(
  column => column.name
);

/** Maps a raw `execute()` row with the same column decoders as a Drizzle query. */
function mapSqlCodeReviewAttemptRow(row: Record<string, unknown>): CloudAgentCodeReviewAttempt {
  const mapped: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(CODE_REVIEW_ATTEMPT_COLUMNS)) {
    const value = row[key];
    if (value === null || value === undefined) {
      mapped[key] = null;
      continue;
    }
    const decoder = column as { mapFromDriverValue?: (driverValue: unknown) => unknown };
    mapped[key] = decoder.mapFromDriverValue ? decoder.mapFromDriverValue(value) : value;
  }
  return mapped as CloudAgentCodeReviewAttempt;
}

function sessionIdMismatch(
  previousSessionId: string | null,
  sessionId: string | undefined
): boolean {
  return sessionId !== undefined && previousSessionId !== null && previousSessionId !== sessionId;
}

function attemptSessionMismatch(
  attempt: CloudAgentCodeReviewAttempt,
  sessionId: string | undefined
): boolean {
  return sessionIdMismatch(attempt.session_id, sessionId);
}

async function insertAttemptForCallbackOn(
  tx: DrizzleTransaction,
  params: AttemptCallbackFields
): Promise<CloudAgentCodeReviewAttempt> {
  await tx
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
    .for('update')
    .limit(1);

  const [latest] = await tx
    .select({ attempt_number: cloud_agent_code_review_attempts.attempt_number })
    .from(cloud_agent_code_review_attempts)
    .where(eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId))
    .orderBy(desc(cloud_agent_code_review_attempts.attempt_number))
    .limit(1);

  const [attempt] = await tx
    .insert(cloud_agent_code_review_attempts)
    .values({
      code_review_id: params.codeReviewId,
      attempt_number: (latest?.attempt_number ?? 0) + 1,
      ...buildAttemptUpdateData(params),
    })
    .returning();

  if (!attempt) {
    throw new Error('Failed to create code review attempt');
  }
  return attempt;
}

async function claimAttemptForCallbackOn(
  tx: DrizzleTransaction,
  params: AttemptCallbackParams,
  options: { deferInfraRetryAttempt?: boolean } = {}
): Promise<AttemptResolution> {
  if (params.attemptId) {
    const updateData = buildAttemptUpdateData(params);
    const setSql = sql.join(
      Object.entries(updateData).flatMap(([key, value]) => {
        if (value === undefined) return [];
        const column = CODE_REVIEW_ATTEMPT_COLUMNS[key as keyof typeof CODE_REVIEW_ATTEMPT_COLUMNS];
        if (!column) return [];
        const encoder = column as { mapToDriverValue?: (driverValue: unknown) => unknown };
        const encoded =
          value === null
            ? null
            : encoder.mapToDriverValue
              ? encoder.mapToDriverValue(value)
              : value;
        return [sql`${sql.identifier(column.name)} = ${encoded}`];
      }),
      sql`, `
    );
    const lockedColumns = sql.join(
      CODE_REVIEW_ATTEMPT_COLUMN_NAMES.map(
        name => sql`${sql.identifier('locked')}.${sql.identifier(name)}`
      ),
      sql`, `
    );
    const updatedColumns = sql.join(
      CODE_REVIEW_ATTEMPT_COLUMN_NAMES.map(
        name => sql`${sql.identifier('attempt')}.${sql.identifier(name)}`
      ),
      sql`, `
    );
    const resolvedColumns = sql.join(
      CODE_REVIEW_ATTEMPT_COLUMN_NAMES.map(name => sql.identifier(name)),
      sql`, `
    );
    const terminalStatuses = sql.join(
      TERMINAL_CODE_REVIEW_STATUSES.map(status => sql`${status}`),
      sql`, `
    );
    const deferGuard = options.deferInfraRetryAttempt
      ? sql`AND locked.retry_reason IS DISTINCT FROM 'infra_failure' AND locked.retry_of_attempt_id IS NULL`
      : sql``;
    // Lock the explicit attempt, skip terminal/deferred updates, and return
    // either the updated row or the locked row in one round trip.
    const result = await tx.execute(sql`
      WITH locked AS (
        SELECT ${lockedColumns}
        FROM ${cloud_agent_code_review_attempts} AS locked
        WHERE locked.id = ${params.attemptId}
          AND locked.code_review_id = ${params.codeReviewId}
        FOR UPDATE
      ),
      updated AS (
        UPDATE ${cloud_agent_code_review_attempts} AS attempt
        SET ${setSql}
        FROM locked
        WHERE attempt.id = locked.id
          AND attempt.status NOT IN (${terminalStatuses})
          ${deferGuard}
        RETURNING true AS claimed, locked.session_id AS previous_session_id, ${updatedColumns}
      )
      SELECT claimed, previous_session_id, ${resolvedColumns}
      FROM (
        SELECT claimed, previous_session_id, ${resolvedColumns} FROM updated
        UNION ALL
        SELECT false AS claimed, locked.session_id AS previous_session_id, ${lockedColumns}
        FROM locked
        WHERE NOT EXISTS (SELECT 1 FROM updated)
      ) AS resolved
    `);
    const resultRow = result.rows[0] as Record<string, unknown> | undefined;
    if (!resultRow) {
      throw new Error(
        `Code review attempt ${params.attemptId} not found for review ${params.codeReviewId}`
      );
    }
    const attempt = mapSqlCodeReviewAttemptRow(resultRow);
    const claimed = resultRow.claimed === true;
    const previousSessionId = (resultRow.previous_session_id as string | null) ?? null;
    const retryAttemptDeferred =
      !claimed &&
      Boolean(
        options.deferInfraRetryAttempt &&
        isInfraCodeReviewRetryAttempt(attempt) &&
        !isTerminalCodeReviewStatus(attempt.status)
      );
    return {
      attempt,
      claimed,
      ...(retryAttemptDeferred ? { retryAttemptDeferred: true } : {}),
      sessionMismatch: sessionIdMismatch(previousSessionId, params.sessionId),
      previousSessionId,
    };
  }

  if (params.status === 'running') {
    const latestAttempt = await getLatestAttemptOn(tx, params.codeReviewId);
    if (!latestAttempt) {
      const inserted = await insertAttemptForCallbackOn(tx, params);
      return {
        attempt: inserted,
        claimed: true,
        previousSessionId: null,
        latestAttempt: inserted,
      };
    }

    const terminal = isTerminalCodeReviewStatus(latestAttempt.status);
    const sessionMatches =
      (params.sessionId !== undefined && latestAttempt.session_id === params.sessionId) ||
      (params.cliSessionId !== undefined && latestAttempt.cli_session_id === params.cliSessionId);
    const latestAttemptIsRetry = latestAttempt.retry_of_attempt_id !== null;
    const shouldUpdateLatestPending =
      // Cancellation terminalizes the review's non-terminal attempts, so a session match
      // from a redelivered callback must not reopen one of those rows either.
      (!terminal && sessionMatches) ||
      (!latestAttemptIsRetry &&
        !terminal &&
        (latestAttempt.status === 'pending' ||
          (latestAttempt.session_id === null && latestAttempt.cli_session_id === null)));

    const sessionMismatch = attemptSessionMismatch(latestAttempt, params.sessionId);
    if (!shouldUpdateLatestPending) {
      // The stored attempt already represents this running callback (or is
      // terminal / belongs to another session); report it unclaimed so the
      // transition never advances the parent without changing the attempt.
      return {
        attempt: latestAttempt,
        claimed: false,
        sessionMismatch,
        previousSessionId: latestAttempt.session_id,
        latestAttempt,
      };
    }

    const [updated] = await tx
      .update(cloud_agent_code_review_attempts)
      .set(buildAttemptUpdateData(params))
      .where(
        and(
          eq(cloud_agent_code_review_attempts.id, latestAttempt.id),
          eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId),
          notInArray(cloud_agent_code_review_attempts.status, [...TERMINAL_CODE_REVIEW_STATUSES])
        )
      )
      .returning();
    if (updated) {
      return {
        attempt: updated,
        claimed: true,
        sessionMismatch,
        previousSessionId: latestAttempt.session_id,
        latestAttempt: updated,
      };
    }

    const stored =
      (await getAttemptForReviewOn(tx, params.codeReviewId, latestAttempt.id)) ?? latestAttempt;
    return {
      attempt: stored,
      claimed: false,
      sessionMismatch: attemptSessionMismatch(stored, params.sessionId),
      previousSessionId: stored.session_id,
      latestAttempt: stored,
    };
  }

  const attempts = await tx
    .select()
    .from(cloud_agent_code_review_attempts)
    .where(eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId))
    .orderBy(desc(cloud_agent_code_review_attempts.attempt_number));
  const latestAttempt = attempts[0];
  const matchingAttempt =
    (params.sessionId
      ? attempts.find(attempt => attempt.session_id === params.sessionId)
      : undefined) ??
    (params.cliSessionId
      ? attempts.find(attempt => attempt.cli_session_id === params.cliSessionId)
      : undefined);

  if (
    !matchingAttempt &&
    params.sessionId &&
    latestAttempt?.session_id &&
    latestAttempt.session_id !== params.sessionId
  ) {
    return {
      attempt: latestAttempt,
      claimed: false,
      sessionMismatch: true,
      previousSessionId: latestAttempt.session_id,
      latestAttempt,
    };
  }

  const targetAttempt = matchingAttempt ?? latestAttempt;
  if (!targetAttempt) {
    const inserted = await insertAttemptForCallbackOn(tx, params);
    return {
      attempt: inserted,
      claimed: true,
      previousSessionId: null,
      latestAttempt: inserted,
    };
  }
  if (
    options.deferInfraRetryAttempt &&
    isInfraCodeReviewRetryAttempt(targetAttempt) &&
    !isTerminalCodeReviewStatus(targetAttempt.status)
  ) {
    return {
      attempt: targetAttempt,
      claimed: false,
      retryAttemptDeferred: true,
      sessionMismatch: attemptSessionMismatch(targetAttempt, params.sessionId),
      previousSessionId: targetAttempt.session_id,
      latestAttempt,
    };
  }

  const sessionMismatch = attemptSessionMismatch(targetAttempt, params.sessionId);
  const [updated] = await tx
    .update(cloud_agent_code_review_attempts)
    .set(buildAttemptUpdateData(params))
    .where(
      and(
        eq(cloud_agent_code_review_attempts.id, targetAttempt.id),
        eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId),
        notInArray(cloud_agent_code_review_attempts.status, [...TERMINAL_CODE_REVIEW_STATUSES])
      )
    )
    .returning();
  if (updated) {
    return {
      attempt: updated,
      claimed: true,
      sessionMismatch,
      previousSessionId: targetAttempt.session_id,
      latestAttempt: latestAttempt && latestAttempt.id === updated.id ? updated : latestAttempt,
    };
  }

  const stored =
    (await getAttemptForReviewOn(tx, params.codeReviewId, targetAttempt.id)) ?? targetAttempt;
  return {
    attempt: stored,
    claimed: false,
    sessionMismatch: attemptSessionMismatch(stored, params.sessionId),
    previousSessionId: stored.session_id,
    latestAttempt: latestAttempt && latestAttempt.id === targetAttempt.id ? stored : latestAttempt,
  };
}

export async function ensureCodeReviewAttemptForRunningCallback(params: {
  codeReviewId: string;
  sessionId?: string;
  cliSessionId?: string;
  executionId?: string;
}): Promise<CloudAgentCodeReviewAttempt> {
  try {
    return await db.transaction(async tx => {
      const resolution = await claimAttemptForCallbackOn(tx, {
        codeReviewId: params.codeReviewId,
        status: 'running',
        sessionId: params.sessionId,
        cliSessionId: params.cliSessionId,
        executionId: params.executionId,
      });
      return resolution.attempt;
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: 'ensureCodeReviewAttemptForRunningCallback' },
      extra: { params },
    });
    throw error;
  }
}

export async function updateCodeReviewAttemptForCallback(
  params: AttemptCallbackParams,
  captureOperation?: string
): Promise<CloudAgentCodeReviewAttempt> {
  try {
    return await db.transaction(async tx => {
      const resolution = await claimAttemptForCallbackOn(tx, params);
      return resolution.attempt;
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: captureOperation ?? 'updateCodeReviewAttemptForCallback' },
      extra: {
        codeReviewId: params.codeReviewId,
        attemptId: params.attemptId,
        status: params.status,
        terminalReason: params.terminalReason,
      },
    });
    throw error;
  }
}

export type CodeReviewCallbackTransitionOutcome =
  | 'updated'
  | 'attempt-updated'
  | 'attempt-not-claimed'
  | 'stale-attempt'
  | 'stale-session'
  | 'retry-attempt'
  | 'parent-not-claimed';

export type CodeReviewCallbackTransitionResult = {
  outcome: CodeReviewCallbackTransitionOutcome;
  attempt: CloudAgentCodeReviewAttempt;
  latestAttempt: CloudAgentCodeReviewAttempt | null;
  committedUsage: CommittedCodeReviewUsage | null;
  /** Set when the transition atomically created or found the infra retry attempt. */
  retryAttemptResult?: InfraRetryAttemptResult;
};

class CodeReviewParentClaimLostError extends Error {
  constructor(readonly attempt: CloudAgentCodeReviewAttempt) {
    super('Code review parent claim lost');
    this.name = 'CodeReviewParentClaimLostError';
  }
}

class CodeReviewStaleSessionError extends Error {
  constructor(
    readonly attempt: CloudAgentCodeReviewAttempt,
    readonly latestAttempt: CloudAgentCodeReviewAttempt | null
  ) {
    super('Code review callback session is stale');
    this.name = 'CodeReviewStaleSessionError';
  }
}

class CodeReviewTransitionRollbackError extends Error {
  constructor() {
    super('Code review transition rolled back');
    this.name = 'CodeReviewTransitionRollbackError';
  }
}

class CodeReviewDryRunRollbackError extends Error {
  constructor(readonly result: CodeReviewCallbackTransitionResult) {
    super('Code review transition dry run rolled back');
    this.name = 'CodeReviewDryRunRollbackError';
  }
}

/**
 * Applies one callback transition atomically. The review row is locked before
 * the accepted attempt is resolved and compare-and-set, then the mirrored parent
 * fields are compare-and-set in the same transaction. A guarded attempt write
 * that matches no row leaves the parent untouched and reports the attempt was
 * not claimed; a losing parent claim rolls the attempt write back too.
 */
export async function transitionCodeReviewCallback(
  params: AttemptCallbackParams & {
    parent?: {
      updates: CodeReviewStatusUpdates;
      dispatchReservationId?: string;
    };
    /** Leave an infra-retry attempt untouched so the caller can pair it with
     * the parent transition after a scheduled retry cannot start. */
    deferInfraRetryAttempt?: boolean;
    /** Create the infra retry attempt in the same transaction as the accepted
     * source attempt failure, so a crash cannot leave the source terminal
     * without its queued retry. */
    retryAttempt?: { retryReason?: string };
    /** Resolve the transition outcome inside the transaction, then roll it
     * back so callers can reject stale callbacks before side effects. */
    dryRun?: boolean;
    captureOperation?: string;
  }
): Promise<CodeReviewCallbackTransitionResult> {
  try {
    return await db.transaction(async tx => {
      const complete = (
        result: CodeReviewCallbackTransitionResult
      ): CodeReviewCallbackTransitionResult => {
        if (params.dryRun) {
          throw new CodeReviewDryRunRollbackError(result);
        }
        return result;
      };

      const [review] = await tx
        .select({
          id: cloud_agent_code_reviews.id,
          status: cloud_agent_code_reviews.status,
          terminal_reason: cloud_agent_code_reviews.terminal_reason,
          session_id: cloud_agent_code_reviews.session_id,
        })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
        .for('update')
        .limit(1);
      if (!review) {
        throw new Error(`Code review ${params.codeReviewId} not found`);
      }

      const resolution = await claimAttemptForCallbackOn(tx, params, {
        deferInfraRetryAttempt: params.deferInfraRetryAttempt,
      });
      const latestAttempt =
        resolution.latestAttempt !== undefined
          ? resolution.latestAttempt
          : await getLatestAttemptOn(tx, params.codeReviewId);

      // A superseded attempt is stale even when its guarded write matched no
      // row; report that before a deferred retry or not-claimed outcome.
      if (!latestAttempt || latestAttempt.id !== resolution.attempt.id) {
        return complete({
          outcome: 'stale-attempt',
          attempt: resolution.attempt,
          latestAttempt,
          committedUsage: null,
        });
      }

      const parent = params.parent;
      const updatesLatestAttemptSession =
        params.sessionId !== undefined &&
        (resolution.previousSessionId === params.sessionId ||
          (resolution.claimed &&
            (resolution.previousSessionId === null || params.status === 'running')));
      // The orchestrator reuses an attempt id when it retries a retryable
      // sandbox/initiate failure with a fresh session. Its running callback
      // rotates the latest attempt to the new session, so accepting a claimed
      // running update keeps that rotation from being treated as stale. A
      // terminal callback from a superseded session still fails the fence.
      const staleSession =
        params.sessionId !== undefined &&
        review.session_id !== null &&
        params.sessionId !== review.session_id &&
        !updatesLatestAttemptSession;

      if (resolution.retryAttemptDeferred) {
        if (staleSession) {
          return complete({
            outcome: 'stale-session',
            attempt: resolution.attempt,
            latestAttempt,
            committedUsage: null,
          });
        }
        return complete({
          outcome: 'retry-attempt',
          attempt: resolution.attempt,
          latestAttempt,
          committedUsage: null,
        });
      }

      if (!resolution.claimed) {
        if (staleSession) {
          return complete({
            outcome: 'stale-session',
            attempt: resolution.attempt,
            latestAttempt,
            committedUsage: null,
          });
        }
        return complete({
          outcome: 'attempt-not-claimed',
          attempt: resolution.attempt,
          latestAttempt,
          committedUsage: null,
        });
      }

      if (!parent) {
        if (staleSession) {
          throw new CodeReviewStaleSessionError(resolution.attempt, latestAttempt);
        }
        if (params.retryAttempt) {
          const retryAttemptResult = await createInfraRetryAttemptIfMissingOn(
            tx,
            { status: review.status, terminalReason: review.terminal_reason },
            {
              codeReviewId: params.codeReviewId,
              retryOfAttemptId: resolution.attempt.id,
              retryReason: params.retryAttempt.retryReason ?? 'infra_failure',
            }
          );
          return complete({
            outcome: 'attempt-updated',
            attempt: resolution.attempt,
            latestAttempt,
            committedUsage: null,
            retryAttemptResult,
          });
        }
        return complete({
          outcome: 'attempt-updated',
          attempt: resolution.attempt,
          latestAttempt,
          committedUsage: null,
        });
      }

      if (staleSession) {
        throw new CodeReviewStaleSessionError(resolution.attempt, latestAttempt);
      }
      if (isTerminalCodeReviewStatus(review.status)) {
        throw new CodeReviewParentClaimLostError(resolution.attempt);
      }

      const [committed] = await tx
        .update(cloud_agent_code_reviews)
        .set(buildCodeReviewStatusUpdateData(params.status, parent.updates))
        .where(
          and(
            eq(cloud_agent_code_reviews.id, params.codeReviewId),
            inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES]),
            parent.dispatchReservationId
              ? eq(cloud_agent_code_reviews.dispatch_reservation_id, parent.dispatchReservationId)
              : undefined
          )
        )
        .returning({
          cli_session_id: cloud_agent_code_reviews.cli_session_id,
          completed_at: cloud_agent_code_reviews.completed_at,
          model: cloud_agent_code_reviews.model,
          total_tokens_in: cloud_agent_code_reviews.total_tokens_in,
          total_tokens_out: cloud_agent_code_reviews.total_tokens_out,
        });

      if (!committed) {
        throw new CodeReviewParentClaimLostError(resolution.attempt);
      }

      return complete({
        outcome: 'updated',
        attempt: resolution.attempt,
        latestAttempt,
        committedUsage: committed,
      });
    });
  } catch (error) {
    if (error instanceof CodeReviewDryRunRollbackError) {
      return error.result;
    }
    if (error instanceof CodeReviewParentClaimLostError) {
      return {
        outcome: 'parent-not-claimed',
        attempt: error.attempt,
        latestAttempt: null,
        committedUsage: null,
      };
    }
    if (error instanceof CodeReviewStaleSessionError) {
      return {
        outcome: 'stale-session',
        attempt: error.attempt,
        latestAttempt: error.latestAttempt,
        committedUsage: null,
      };
    }
    captureException(error, {
      tags: { operation: params.captureOperation ?? 'transitionCodeReviewCallback' },
      extra: {
        reviewId: params.codeReviewId,
        attemptId: params.attemptId,
        status: params.status,
        terminalReason: params.terminalReason,
      },
    });
    throw error;
  }
}

export async function hasInfraRetryAttempt(codeReviewId: string): Promise<boolean> {
  try {
    const [attempt] = await db
      .select({ id: cloud_agent_code_review_attempts.id })
      .from(cloud_agent_code_review_attempts)
      .where(
        and(
          eq(cloud_agent_code_review_attempts.code_review_id, codeReviewId),
          eq(cloud_agent_code_review_attempts.retry_reason, 'infra_failure')
        )
      )
      .limit(1);

    return !!attempt;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'hasInfraRetryAttempt' },
      extra: { codeReviewId },
    });
    throw error;
  }
}

/**
 * Narrows a persisted review row to the fields its attempt mirrors. `status` and
 * `terminal_reason` are plain text columns, so the shared schemas validate them
 * here; an assertion would let an unexpected value through into attempt rows.
 */
function persistedCodeReviewAttemptFields(
  review: CloudAgentCodeReview
): Omit<AttemptCallbackFields, 'codeReviewId' | 'attemptId'> {
  const status = CodeReviewStatusSchema.safeParse(review.status);
  if (!status.success) {
    throw new Error(
      `Code review ${review.id} has an unexpected persisted status '${review.status}'`
    );
  }
  const terminalReason = CodeReviewTerminalReasonSchema.safeParse(review.terminal_reason);
  if (review.terminal_reason !== null && !terminalReason.success) {
    throw new Error(
      `Code review ${review.id} has an unexpected persisted terminal reason '${review.terminal_reason}'`
    );
  }

  return {
    status: status.data,
    sessionId: review.session_id ?? undefined,
    cliSessionId: review.cli_session_id ?? undefined,
    errorMessage: review.error_message ?? undefined,
    terminalReason: terminalReason.success ? terminalReason.data : undefined,
    startedAt: review.started_at ? new Date(review.started_at) : undefined,
    completedAt: review.completed_at ? new Date(review.completed_at) : undefined,
  };
}

export async function ensureCurrentCodeReviewAttemptFromReview(
  review: CloudAgentCodeReview,
  analyticsEnabledAtDispatch?: boolean
): Promise<CloudAgentCodeReviewAttempt> {
  // The caller's `review` argument may be stale: `retryFailedCodeReview` passes a
  // row it read earlier, so two concurrent retries can interleave and the stale
  // one would rewrite the other's live attempt to terminal. Re-read the review
  // row and decide the repair on that fresh state instead, falling back to the
  // argument only when the row is gone (deleted mid-flight).
  const freshReview = (await getCodeReviewById(review.id)) ?? review;
  let attempt = await getLatestCodeReviewAttempt(review.id);
  if (attempt) {
    if (
      // Two repairs only. (1) Today's: a pending attempt mirrors the review once the
      // review carries session identity or has moved off pending. (2) New: an attempt
      // still in flight must not outlive its review, so when the review row reached a
      // terminal state (cancellation terminalizes attempts, but a review can flip on
      // its own) a non-terminal attempt is reconciled to it. A terminal attempt is
      // history and never rewritten; a running attempt under a running review is not
      // touched.
      !isTerminalCodeReviewStatus(attempt.status) &&
      (attempt.status === 'pending'
        ? freshReview.session_id || freshReview.cli_session_id || freshReview.status !== 'pending'
        : isTerminalCodeReviewStatus(freshReview.status))
    ) {
      const [updated] = await db
        .update(cloud_agent_code_review_attempts)
        .set(buildAttemptUpdateData(persistedCodeReviewAttemptFields(freshReview)))
        .where(
          and(
            eq(cloud_agent_code_review_attempts.id, attempt.id),
            // Compare-and-set on the review state the repair decided from: the
            // stored review row must still be in that state, so a review a
            // concurrent retry reset back to a live state never has its
            // in-flight attempt rewritten under it.
            sql`exists (
              select 1 from ${cloud_agent_code_reviews}
              where ${cloud_agent_code_reviews.id} = ${review.id}
                and ${cloud_agent_code_reviews.status} = ${freshReview.status}
            )`
          )
        )
        .returning();

      attempt = updated ?? attempt;
    }
  } else {
    attempt = await createCodeReviewAttempt({
      codeReviewId: review.id,
      ...persistedCodeReviewAttemptFields(review),
      analyticsEnabledAtDispatch,
    });
  }

  if (analyticsEnabledAtDispatch === undefined || attempt.analytics_enabled_at_dispatch !== null) {
    return attempt;
  }

  const [snapshotted] = await db
    .update(cloud_agent_code_review_attempts)
    .set({
      analytics_enabled_at_dispatch: analyticsEnabledAtDispatch,
      updated_at: new Date().toISOString(),
    })
    .where(
      and(
        eq(cloud_agent_code_review_attempts.id, attempt.id),
        isNull(cloud_agent_code_review_attempts.analytics_enabled_at_dispatch)
      )
    )
    .returning();

  if (snapshotted) return snapshotted;

  return (await getCodeReviewAttemptForReview(review.id, attempt.id)) ?? attempt;
}

/**
 * Persist the dispatch-time fixed-thread resolution binding on one attempt.
 *
 * Compare-and-set on a null column: the first dispatch of an attempt owns the
 * binding, and a redispatch keeps it. The completion callback reads it from the
 * attempt, never from the review row, whose head SHA can be repointed.
 */
export async function bindThreadResolutionToAttempt(params: {
  codeReviewId: string;
  attemptId: string;
  binding: CodeReviewThreadResolutionBinding;
}): Promise<boolean> {
  try {
    const [bound] = await db
      .update(cloud_agent_code_review_attempts)
      .set({
        thread_resolution: params.binding,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_code_review_attempts.id, params.attemptId),
          eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId),
          isNull(cloud_agent_code_review_attempts.thread_resolution)
        )
      )
      .returning({ id: cloud_agent_code_review_attempts.id });
    return !!bound;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'bindThreadResolutionToAttempt' },
      extra: { reviewId: params.codeReviewId, attemptId: params.attemptId },
    });
    throw error;
  }
}

const PUBLICATION_STATUS_VALUES = new Set<string>(Object.values(CodeReviewPublicationStatus));

export async function getCodeReviewAttemptPublicationStatus(
  attemptId: string
): Promise<CodeReviewPublicationStatus | null> {
  const [attempt] = await db
    .select({ publication_status: cloud_agent_code_review_attempts.publication_status })
    .from(cloud_agent_code_review_attempts)
    .where(eq(cloud_agent_code_review_attempts.id, attemptId))
    .limit(1);
  const value = attempt?.publication_status;
  return value !== null && value !== undefined && PUBLICATION_STATUS_VALUES.has(value)
    ? (value as CodeReviewPublicationStatus)
    : null;
}

export type RecordPublicationOutcomeResult = 'recorded' | 'already_recorded' | 'write_failed';

/**
 * Compare-and-set the attempt publication status and the review's sentence in
 * one transaction. The sentence is written to the review's `error_message`
 * (what the card renders), only for a failure status, and coalesced against an
 * existing value so an unrelated stored message is never replaced. A CAS that
 * matched no row is `already_recorded` when the stored value is present, and
 * `write_failed` only when the transaction throws.
 */
export async function claimCodeReviewAttemptPublicationOutcome(params: {
  attemptId: string;
  reviewId: string;
  status: CodeReviewPublicationStatus;
  sentence: string | null;
}): Promise<RecordPublicationOutcomeResult> {
  try {
    return await db.transaction(async tx => {
      const claimed = await tx
        .update(cloud_agent_code_review_attempts)
        .set({
          publication_status: params.status,
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            eq(cloud_agent_code_review_attempts.id, params.attemptId),
            isNull(cloud_agent_code_review_attempts.publication_status)
          )
        )
        .returning({ id: cloud_agent_code_review_attempts.id });

      if (claimed.length === 0) {
        const [stored] = await tx
          .select({ publication_status: cloud_agent_code_review_attempts.publication_status })
          .from(cloud_agent_code_review_attempts)
          .where(eq(cloud_agent_code_review_attempts.id, params.attemptId))
          .limit(1);
        return stored?.publication_status != null
          ? ('already_recorded' as const)
          : ('write_failed' as const);
      }

      if (params.sentence !== null) {
        await tx
          .update(cloud_agent_code_reviews)
          .set({
            error_message: sql`coalesce(${cloud_agent_code_reviews.error_message}, ${params.sentence})`,
            updated_at: new Date().toISOString(),
          })
          .where(eq(cloud_agent_code_reviews.id, params.reviewId));
      }

      return 'recorded' as const;
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: 'claimCodeReviewAttemptPublicationOutcome' },
      extra: { attemptId: params.attemptId, reviewId: params.reviewId, status: params.status },
    });
    return 'write_failed';
  }
}

export type RecordPublicationStatusResult = 'recorded' | 'already_recorded' | 'write_failed';

export async function recordCodeReviewAttemptPublicationStatus(
  attemptId: string,
  status: CodeReviewPublicationStatus
): Promise<RecordPublicationStatusResult> {
  try {
    const recorded = await db
      .update(cloud_agent_code_review_attempts)
      .set({
        publication_status: status,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_code_review_attempts.id, attemptId),
          isNull(cloud_agent_code_review_attempts.publication_status)
        )
      )
      .returning({ id: cloud_agent_code_review_attempts.id });

    if (recorded.length > 0) return 'recorded';

    const stored = await getCodeReviewAttemptPublicationStatus(attemptId);
    return stored !== null ? 'already_recorded' : 'write_failed';
  } catch (error) {
    logExceptInTest('[code-review] Failed to record attempt publication status', {
      attemptId,
      status,
      error: error instanceof Error ? error.message : String(error),
    });
    captureException(error, {
      tags: { operation: 'recordCodeReviewAttemptPublicationStatus' },
      extra: { attemptId, status },
    });
    return 'write_failed';
  }
}

export type MissingPublicationFailureOutcome = 'applied' | 'stale' | 'terminal' | 'write_failed';

/**
 * Terminalize a completed GitLab attempt whose summary was never published, in
 * one transaction: the parent becomes `failed` with
 * `review_summary_not_published` and the accepted attempt carries `failed` plus
 * the write-once `missing` publication status.
 *
 * Parent and attempt commit together because once the parent CAS lands, a
 * redelivered callback short-circuits on the terminal parent and can never
 * repair a missing attempt write. The parent is locked and re-read first, then
 * the latest attempt is re-read while the lock is held — the same order the
 * retry creation and analytics completion use. A stale explicit attempt id, a
 * moved stored session/CLI, or a terminal attempt returns without mutation, and
 * a losing parent CAS returns `terminal` before the attempt is touched. If the
 * guarded attempt write matches no row (its publication status is already set,
 * or another writer terminalized it after the re-read), the throw rolls the
 * parent CAS back and the outcome is `write_failed`.
 */
export async function failCodeReviewAttemptAndParentForMissingPublication(params: {
  codeReviewId: string;
  attemptId: string;
  sessionId?: string;
  cliSessionId?: string;
  errorMessage: string;
}): Promise<MissingPublicationFailureOutcome> {
  const failedReason: CodeReviewTerminalReason = 'review_summary_not_published';

  try {
    return await db.transaction(async tx => {
      const [review] = await tx
        .select({
          id: cloud_agent_code_reviews.id,
          status: cloud_agent_code_reviews.status,
          terminal_reason: cloud_agent_code_reviews.terminal_reason,
        })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
        .for('update')
        .limit(1);

      if (!review) {
        return 'stale' as const;
      }

      if (
        review.status === 'failed' ||
        review.status === 'cancelled' ||
        review.terminal_reason === 'superseded'
      ) {
        return 'terminal' as const;
      }

      const [attempt] = await tx
        .select({
          id: cloud_agent_code_review_attempts.id,
          status: cloud_agent_code_review_attempts.status,
          session_id: cloud_agent_code_review_attempts.session_id,
          cli_session_id: cloud_agent_code_review_attempts.cli_session_id,
        })
        .from(cloud_agent_code_review_attempts)
        .where(eq(cloud_agent_code_review_attempts.code_review_id, review.id))
        .orderBy(desc(cloud_agent_code_review_attempts.attempt_number))
        .limit(1);

      if (!attempt || attempt.id !== params.attemptId) {
        return 'stale' as const;
      }
      if (isTerminalCodeReviewStatus(attempt.status)) {
        return 'terminal' as const;
      }
      if (
        params.sessionId !== undefined &&
        attempt.session_id !== null &&
        attempt.session_id !== params.sessionId
      ) {
        return 'stale' as const;
      }
      if (
        params.cliSessionId !== undefined &&
        attempt.cli_session_id !== null &&
        attempt.cli_session_id !== params.cliSessionId
      ) {
        return 'stale' as const;
      }

      const completedAt = new Date().toISOString();

      const claimedParent = await tx
        .update(cloud_agent_code_reviews)
        .set({
          status: 'failed',
          terminal_reason: failedReason,
          error_message: sanitizePostgresString(params.errorMessage),
          completed_at: completedAt,
          updated_at: completedAt,
        })
        .where(
          and(
            eq(cloud_agent_code_reviews.id, review.id),
            inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES])
          )
        )
        .returning({ id: cloud_agent_code_reviews.id });

      if (claimedParent.length === 0) {
        return 'terminal' as const;
      }

      const claimedAttempt = await tx
        .update(cloud_agent_code_review_attempts)
        .set({
          status: 'failed',
          terminal_reason: failedReason,
          error_message: sanitizePostgresString(params.errorMessage),
          publication_status: CodeReviewPublicationStatus.Missing,
          completed_at: completedAt,
          updated_at: completedAt,
        })
        .where(
          and(
            eq(cloud_agent_code_review_attempts.id, attempt.id),
            isNull(cloud_agent_code_review_attempts.publication_status),
            // Do not overwrite an attempt another writer terminalized after the
            // re-read; a matched-nothing write rolls the parent CAS back below.
            notInArray(cloud_agent_code_review_attempts.status, [...TERMINAL_CODE_REVIEW_STATUSES])
          )
        )
        .returning({ id: cloud_agent_code_review_attempts.id });

      if (claimedAttempt.length === 0) {
        // Roll the parent CAS back rather than leave a failed parent whose
        // accepted attempt carries no publication outcome.
        throw new Error('Guarded missing-publication attempt write matched no row');
      }

      return 'applied' as const;
    });
  } catch (error) {
    logExceptInTest('[code-review] code_review_gitlab_summary_missing_write_failed', {
      reviewId: params.codeReviewId,
      attemptId: params.attemptId,
      error: error instanceof Error ? error.message : String(error),
    });
    captureException(error, {
      tags: { operation: 'failCodeReviewAttemptAndParentForMissingPublication' },
      extra: { reviewId: params.codeReviewId, attemptId: params.attemptId },
    });
    return 'write_failed';
  }
}

/**
 * Persists the captured council outcome (decision + per-specialist votes/findings) on the
 * review so the cloud UI job-runs screen can render it. Council runs only.
 */
export async function setCodeReviewCouncilResult(
  reviewId: string,
  councilResult: CodeReviewCouncilResult
): Promise<void> {
  await db
    .update(cloud_agent_code_reviews)
    .set({
      council_result: councilResult,
      updated_at: new Date().toISOString(),
    })
    .where(eq(cloud_agent_code_reviews.id, reviewId));
}

/**
 * Optional column updates accepted by both status writers. Every field is
 * mapped to its snake_case column and stamped for timestamps in
 * {@link buildCodeReviewStatusUpdateData}, so the two writers cannot drift.
 */
export type CodeReviewStatusUpdates = {
  sessionId?: string;
  cliSessionId?: string;
  errorMessage?: string;
  terminalReason?: CodeReviewTerminalReason;
  startedAt?: Date;
  completedAt?: Date;
  agentVersion?: string;
  model?: string;
  totalTokensIn?: number;
  totalTokensOut?: number;
  totalCostMusd?: number;
};

/**
 * Builds the column values common to every status write: the status itself,
 * `updated_at`, the optional mapped fields, and the status-driven timestamp
 * defaults. A caller-supplied `startedAt`/`completedAt` always wins.
 */
function buildCodeReviewStatusUpdateData(
  status: CodeReviewStatus,
  updates: CodeReviewStatusUpdates
): Partial<typeof cloud_agent_code_reviews.$inferInsert> {
  const updateData: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {
    ...buildMirroredStatusColumns({
      status,
      sessionId: updates.sessionId,
      cliSessionId: updates.cliSessionId,
      errorMessage: updates.errorMessage,
      terminalReason: updates.terminalReason,
      startedAt: updates.startedAt,
      completedAt: updates.completedAt,
    }),
  };

  if (updates.agentVersion !== undefined) updateData.agent_version = updates.agentVersion;
  if (updates.model !== undefined) updateData.model = updates.model;
  if (updates.totalTokensIn !== undefined) updateData.total_tokens_in = updates.totalTokensIn;
  if (updates.totalTokensOut !== undefined) updateData.total_tokens_out = updates.totalTokensOut;
  if (updates.totalCostMusd !== undefined) updateData.total_cost_musd = updates.totalCostMusd;

  return updateData;
}

export async function updateCodeReviewStatus(
  reviewId: string,
  status: CodeReviewStatus,
  updates: CodeReviewStatusUpdates = {}
): Promise<void> {
  try {
    const updateData = buildCodeReviewStatusUpdateData(status, updates);

    await db
      .update(cloud_agent_code_reviews)
      .set(updateData)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updateCodeReviewStatus' },
      extra: { reviewId, status, updates },
    });
    throw error;
  }
}

/**
 * Records the commit whose GitLab `kilo/code-review` status GitLab confirmed
 * `running`, and the attempt that posted it. A repeated running callback skips
 * its post only while the commit matches the review's current head and the
 * attempt is the one handling the callback, so a delayed write from an attempt
 * a retry replaced cannot skip the retry's post. A failed or timed-out post
 * leaves the previous value (or null), so the next callback retries instead of
 * leaving the merge request on a stale status.
 */
export async function recordGitLabRunningStatus(params: {
  codeReviewId: string;
  attemptId: string;
  sha: string;
}): Promise<void> {
  try {
    await db
      .update(cloud_agent_code_reviews)
      .set({
        gitlab_running_status_sha: params.sha,
        gitlab_running_status_attempt_id: params.attemptId,
      })
      .where(eq(cloud_agent_code_reviews.id, params.codeReviewId));
  } catch (error) {
    // The raw Drizzle error and its bound parameters carry the review ID and
    // commit. Keep one stable event with neither.
    captureMessage('Code review GitLab running status confirmation failed', {
      level: 'error',
      tags: { operation: 'recordGitLabRunningStatus' },
    });
    throw error;
  }
}

export type CommittedCodeReviewUsage = Pick<
  CloudAgentCodeReview,
  'cli_session_id' | 'completed_at' | 'model' | 'total_tokens_in' | 'total_tokens_out'
>;

export type CodeReviewCompletionUpdate =
  | { updated: false }
  | { updated: true; committedUsage: CommittedCodeReviewUsage };

async function updateCodeReviewStatusIfNonTerminalReturningUsage(
  reviewId: string,
  status: CodeReviewStatus,
  updates: CodeReviewStatusUpdates,
  dispatchReservationId?: string,
  captureOperation?: string
): Promise<CommittedCodeReviewUsage | null> {
  try {
    const updateData = buildCodeReviewStatusUpdateData(status, updates);

    const [updated] = await db
      .update(cloud_agent_code_reviews)
      .set(updateData)
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES]),
          dispatchReservationId
            ? eq(cloud_agent_code_reviews.dispatch_reservation_id, dispatchReservationId)
            : undefined
        )
      )
      .returning({
        cli_session_id: cloud_agent_code_reviews.cli_session_id,
        completed_at: cloud_agent_code_reviews.completed_at,
        model: cloud_agent_code_reviews.model,
        total_tokens_in: cloud_agent_code_reviews.total_tokens_in,
        total_tokens_out: cloud_agent_code_reviews.total_tokens_out,
      });

    return updated ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: captureOperation ?? 'updateCodeReviewStatusIfNonTerminal' },
      extra: {
        reviewId,
        status,
        terminalReason: updates.terminalReason,
      },
    });
    throw error;
  }
}

export async function updateCodeReviewStatusIfNonTerminal(
  reviewId: string,
  status: CodeReviewStatus,
  updates: CodeReviewStatusUpdates = {},
  dispatchReservationId?: string,
  captureOperation?: string
): Promise<boolean> {
  return (
    (await updateCodeReviewStatusIfNonTerminalReturningUsage(
      reviewId,
      status,
      updates,
      dispatchReservationId,
      captureOperation
    )) !== null
  );
}

/**
 * Completion-specific status claim. Returns the committed usage fields from the
 * same `UPDATE ... RETURNING` so the callback never re-reads the review row to
 * learn the session and completion timestamp it just wrote.
 */
export async function updateCodeReviewStatusIfNonTerminalForCompletion(
  reviewId: string,
  status: CodeReviewStatus,
  updates: CodeReviewStatusUpdates = {},
  dispatchReservationId?: string,
  captureOperation?: string
): Promise<CodeReviewCompletionUpdate> {
  const committedUsage = await updateCodeReviewStatusIfNonTerminalReturningUsage(
    reviewId,
    status,
    updates,
    dispatchReservationId,
    captureOperation
  );
  return committedUsage ? { updated: true, committedUsage } : { updated: false };
}

/**
 * Applies a probed worker status to both the review and one attempt in a single
 * transaction, locking the parent row first. The review CAS requires a
 * non-terminal review still holding the dispatch reservation; when it changes
 * the claim, neither row is touched. Terminal attempts are never overwritten.
 */
export async function updateCodeReviewAttemptAndStatusIfNonTerminal(params: {
  codeReviewId: string;
  attemptId: string;
  status: CodeReviewStatus;
  updates: CodeReviewStatusUpdates;
  dispatchReservationId: string;
  captureOperation?: string;
}): Promise<boolean> {
  try {
    return await db.transaction(async tx => {
      await tx
        .select({ id: cloud_agent_code_reviews.id })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, params.codeReviewId))
        .for('update')
        .limit(1);

      const [attempt] = await tx
        .update(cloud_agent_code_review_attempts)
        .set(
          buildAttemptUpdateData({
            status: params.status,
            sessionId: params.updates.sessionId,
            cliSessionId: params.updates.cliSessionId,
            errorMessage: params.updates.errorMessage,
            terminalReason: params.updates.terminalReason,
            startedAt: params.updates.startedAt,
            completedAt: params.updates.completedAt,
          })
        )
        .where(
          and(
            eq(cloud_agent_code_review_attempts.id, params.attemptId),
            eq(cloud_agent_code_review_attempts.code_review_id, params.codeReviewId),
            notInArray(cloud_agent_code_review_attempts.status, [...TERMINAL_CODE_REVIEW_STATUSES])
          )
        )
        .returning({ id: cloud_agent_code_review_attempts.id });

      if (!attempt) return false;

      const [parent] = await tx
        .update(cloud_agent_code_reviews)
        .set(buildCodeReviewStatusUpdateData(params.status, params.updates))
        .where(
          and(
            eq(cloud_agent_code_reviews.id, params.codeReviewId),
            inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES]),
            eq(cloud_agent_code_reviews.dispatch_reservation_id, params.dispatchReservationId)
          )
        )
        .returning({ id: cloud_agent_code_reviews.id });

      if (!parent) throw new CodeReviewTransitionRollbackError();

      return true;
    });
  } catch (error) {
    if (error instanceof CodeReviewTransitionRollbackError) return false;
    captureException(error, {
      tags: {
        operation: params.captureOperation ?? 'updateCodeReviewAttemptAndStatusIfNonTerminal',
      },
      extra: {
        reviewId: params.codeReviewId,
        attemptId: params.attemptId,
        status: params.status,
        terminalReason: params.updates.terminalReason,
      },
    });
    throw error;
  }
}

export async function releaseQueuedReviewClaim(
  reviewId: string,
  dispatchReservationId: string,
  captureOperation?: string
): Promise<boolean> {
  try {
    const released = await db
      .update(cloud_agent_code_reviews)
      .set({
        status: 'pending',
        dispatch_reservation_id: null,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          eq(cloud_agent_code_reviews.status, 'queued'),
          eq(cloud_agent_code_reviews.dispatch_reservation_id, dispatchReservationId),
          isNull(cloud_agent_code_reviews.session_id)
        )
      )
      .returning({ id: cloud_agent_code_reviews.id });

    return released.length > 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: captureOperation ?? 'releaseQueuedReviewClaim' },
      extra: { reviewId, dispatchReservationId },
    });
    throw error;
  }
}

export async function failReservedQueuedReview(
  reviewId: string,
  dispatchReservationId: string,
  errorMessage: string,
  terminalReason?: CodeReviewTerminalReason,
  options: { createAttemptIfMissing?: boolean } = {}
): Promise<boolean> {
  try {
    return await db.transaction(async tx => {
      await tx
        .select({ id: cloud_agent_code_reviews.id })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, reviewId))
        .for('update')
        .limit(1);

      const now = new Date().toISOString();
      const sanitizedErrorMessage = sanitizePostgresString(errorMessage);
      const updateData: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {
        status: 'failed',
        error_message: sanitizedErrorMessage,
        dispatch_reservation_id: null,
        completed_at: now,
        updated_at: now,
      };
      if (terminalReason !== undefined) {
        updateData.terminal_reason = terminalReason;
      }

      const failed = await tx
        .update(cloud_agent_code_reviews)
        .set(updateData)
        .where(
          and(
            eq(cloud_agent_code_reviews.id, reviewId),
            eq(cloud_agent_code_reviews.status, 'queued'),
            eq(cloud_agent_code_reviews.dispatch_reservation_id, dispatchReservationId)
          )
        )
        .returning({ id: cloud_agent_code_reviews.id });

      if (failed.length === 0) return false;

      const attemptUpdateData: Partial<typeof cloud_agent_code_review_attempts.$inferInsert> = {
        status: 'failed',
        error_message: sanitizedErrorMessage,
        completed_at: now,
        updated_at: now,
      };
      if (terminalReason !== undefined) {
        attemptUpdateData.terminal_reason = terminalReason;
      }
      await tx
        .update(cloud_agent_code_review_attempts)
        .set(attemptUpdateData)
        .where(
          and(
            eq(cloud_agent_code_review_attempts.code_review_id, reviewId),
            notInArray(cloud_agent_code_review_attempts.status, [...TERMINAL_CODE_REVIEW_STATUSES])
          )
        );

      if (options.createAttemptIfMissing) {
        const [existingAttempt] = await tx
          .select({ id: cloud_agent_code_review_attempts.id })
          .from(cloud_agent_code_review_attempts)
          .where(eq(cloud_agent_code_review_attempts.code_review_id, reviewId))
          .limit(1);
        if (!existingAttempt) {
          await tx.insert(cloud_agent_code_review_attempts).values({
            code_review_id: reviewId,
            attempt_number: 1,
            status: 'failed',
            error_message: sanitizedErrorMessage,
            terminal_reason: terminalReason ?? null,
            completed_at: now,
            updated_at: now,
          });
        }
      }

      return true;
    });
  } catch (error) {
    captureException(error, {
      tags: { operation: 'failReservedQueuedReview' },
      extra: { reviewId, dispatchReservationId },
    });
    throw error;
  }
}

export async function reviewIsStillReserved(
  reviewId: string,
  dispatchReservationId: string
): Promise<boolean> {
  try {
    const [review] = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          eq(cloud_agent_code_reviews.status, 'queued'),
          eq(cloud_agent_code_reviews.dispatch_reservation_id, dispatchReservationId)
        )
      )
      .limit(1);

    return !!review;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'reviewIsStillReserved' },
      extra: { reviewId, dispatchReservationId },
    });
    throw error;
  }
}

export async function reviewIsStillQueued(reviewId: string): Promise<boolean> {
  try {
    const [review] = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          eq(cloud_agent_code_reviews.status, 'queued')
        )
      )
      .limit(1);

    return !!review;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'reviewIsStillQueued' },
      extra: { reviewId },
    });
    throw error;
  }
}

export async function reviewIsSuperseded(reviewId: string): Promise<boolean> {
  try {
    const [review] = await db
      .select({ terminalReason: cloud_agent_code_reviews.terminal_reason })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    return review?.terminalReason === 'superseded';
  } catch (error) {
    captureException(error, {
      tags: { operation: 'reviewIsSuperseded' },
      extra: { reviewId },
    });
    throw error;
  }
}

export type CodeReviewUsage = {
  model?: string;
  totalTokensIn?: number;
  totalTokensOut?: number;
  totalCostMusd?: number;
};

function buildCodeReviewUsageUpdateData(
  usage: CodeReviewUsage
): Partial<typeof cloud_agent_code_reviews.$inferInsert> {
  const updateData: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {};

  if (usage.model !== undefined) {
    updateData.model = usage.model;
  }
  if (usage.totalTokensIn !== undefined) {
    updateData.total_tokens_in = usage.totalTokensIn;
  }
  if (usage.totalTokensOut !== undefined) {
    updateData.total_tokens_out = usage.totalTokensOut;
  }
  if (usage.totalCostMusd !== undefined) {
    updateData.total_cost_musd = usage.totalCostMusd;
  }

  return updateData;
}

/**
 * Writes the authoritative billing totals without changing review status.
 * Called after the terminal status callback aggregates the review's billing rows.
 */
export async function backfillCodeReviewUsage(
  reviewId: string,
  usage: CodeReviewUsage
): Promise<void> {
  try {
    const updateData: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {
      ...buildCodeReviewUsageUpdateData(usage),
      updated_at: new Date().toISOString(),
    };

    await db
      .update(cloud_agent_code_reviews)
      .set(updateData)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'backfillCodeReviewUsage' },
      extra: { reviewId, usage },
    });
    throw error;
  }
}

export async function updatePreviousReviewSummary(
  reviewId: string,
  summary: { body: string | null; headSha: string | null; observed: boolean | null }
): Promise<void> {
  try {
    await db
      .update(cloud_agent_code_reviews)
      .set({
        previous_summary_body: summary.body === null ? null : sanitizePostgresString(summary.body),
        previous_summary_head_sha: summary.headSha,
        previous_summary_observed: summary.observed,
        updated_at: new Date().toISOString(),
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updatePreviousReviewSummary' },
      extra: {
        reviewId,
        hasBody: summary.body !== null,
        headSha: summary.headSha,
      },
    });
    throw error;
  }
}

/**
 * Updates REVIEW.md usage metadata for a code review.
 */
export async function updateRepositoryReviewInstructionsMetadata(
  reviewId: string,
  metadata: {
    used: boolean;
    ref: string | null;
    truncated: boolean;
    imports?: ReviewGuidelineImport[];
  }
): Promise<void> {
  try {
    await db
      .update(cloud_agent_code_reviews)
      .set({
        repository_review_instructions_used: metadata.used,
        repository_review_instructions_ref: metadata.ref,
        repository_review_instructions_truncated: metadata.truncated,
        repository_review_instructions_imports:
          metadata.imports?.map(entry => ({
            ...entry,
            source: sanitizePostgresString(entry.source),
          })) ?? [],
        updated_at: new Date().toISOString(),
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updateRepositoryReviewInstructionsMetadata' },
      extra: {
        reviewId,
        used: metadata.used,
        truncated: metadata.truncated,
        importCount: metadata.imports?.length ?? 0,
      },
    });
    throw error;
  }
}

/**
 * Lists code reviews for an owner (org or user)
 * Supports filtering by status and repository
 * Returns reviews sorted by creation date (newest first), with the review id
 * as the tiebreaker so an offset page never repeats or drops a row that shares
 * a `created_at` value with another
 */
export type CodeReviewListRow = Omit<
  CloudAgentCodeReview,
  | 'council_result'
  | 'manual_config'
  | 'previous_summary_body'
  | 'repository_review_instructions_imports'
>;

export async function listCodeReviews(params: ListReviewsParams): Promise<CodeReviewListRow[]> {
  try {
    const {
      owner,
      limit = DEFAULT_LIST_LIMIT,
      offset = DEFAULT_LIST_OFFSET,
      cursor,
      status,
      repoFullName,
      platform,
    } = params;

    const conditions = [];

    if (owner.type === 'org') {
      conditions.push(eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id));
    } else {
      conditions.push(eq(cloud_agent_code_reviews.owned_by_user_id, owner.id));
    }

    if (status) {
      conditions.push(eq(cloud_agent_code_reviews.status, status));
    }
    if (repoFullName) {
      conditions.push(eq(cloud_agent_code_reviews.repo_full_name, repoFullName));
    }
    if (platform) {
      conditions.push(eq(cloud_agent_code_reviews.platform, platform));
    }
    if (cursor) {
      const cursorCondition = or(
        lt(cloud_agent_code_reviews.created_at, cursor.createdAt),
        and(
          eq(cloud_agent_code_reviews.created_at, cursor.createdAt),
          gt(cloud_agent_code_reviews.id, cursor.id)
        )
      );
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    // Select every column except the heavy JSONB/text fields no list UI reads
    // (council_result, manual_config, previous_summary_body,
    // repository_review_instructions_imports). The review-detail path still returns
    // the first three. total_cost_musd stays: the mobile detail renders it.
    const {
      council_result: _councilResult,
      manual_config: _manualConfig,
      previous_summary_body: _previousSummaryBody,
      repository_review_instructions_imports: _repositoryReviewInstructionsImports,
      ...listColumns
    } = getTableColumns(cloud_agent_code_reviews);
    const query = db
      .select(listColumns)
      .from(cloud_agent_code_reviews)
      .where(and(...conditions))
      .orderBy(desc(cloud_agent_code_reviews.created_at), asc(cloud_agent_code_reviews.id))
      .limit(limit);
    const reviews = cursor ? await query : await query.offset(offset);

    return reviews;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'listCodeReviews' },
      extra: {
        ownerType: params.owner.type,
        hasRepositoryFilter: Boolean(params.repoFullName),
        limit: params.limit ?? DEFAULT_LIST_LIMIT,
        offset: params.offset ?? DEFAULT_LIST_OFFSET,
        hasCursor: params.cursor !== undefined,
      },
    });
    throw error;
  }
}

/**
 * Counts total code reviews for an owner
 * Supports same filtering as listCodeReviews
 */
export async function countCodeReviews(params: {
  owner: Owner;
  status?: CodeReviewStatus;
  repoFullName?: string;
  platform?: CodeReviewPlatform;
}): Promise<number> {
  try {
    const { owner, status, repoFullName, platform } = params;

    const conditions = [];

    if (owner.type === 'org') {
      conditions.push(eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id));
    } else {
      conditions.push(eq(cloud_agent_code_reviews.owned_by_user_id, owner.id));
    }

    if (status) {
      conditions.push(eq(cloud_agent_code_reviews.status, status));
    }
    if (repoFullName) {
      conditions.push(eq(cloud_agent_code_reviews.repo_full_name, repoFullName));
    }
    if (platform) {
      conditions.push(eq(cloud_agent_code_reviews.platform, platform));
    }

    const result = await db
      .select({ count: count() })
      .from(cloud_agent_code_reviews)
      .where(and(...conditions));

    return result[0]?.count || 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'countCodeReviews' },
      extra: { params },
    });
    throw error;
  }
}

async function findExistingReviewWithDatabase(
  database: CodeReviewDatabase,
  scope: ReviewScope,
  headSha: string
): Promise<CloudAgentCodeReview | null> {
  const {
    council_result: _councilResult,
    previous_summary_body: _previousSummaryBody,
    repository_review_instructions_imports: _repositoryReviewInstructionsImports,
    ...columns
  } = getTableColumns(cloud_agent_code_reviews);
  const [review] = await database
    .select(columns)
    .from(cloud_agent_code_reviews)
    .where(and(...reviewScopeConditions(scope), eq(cloud_agent_code_reviews.head_sha, headSha)))
    .limit(1);

  return review
    ? {
        ...review,
        council_result: null,
        previous_summary_body: null,
        repository_review_instructions_imports: null,
      }
    : null;
}

async function findExistingReviewIdWithDatabase(
  database: CodeReviewDatabase,
  scope: ReviewScope,
  headSha: string
): Promise<Pick<CloudAgentCodeReview, 'id'> | null> {
  const [review] = await database
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(and(...reviewScopeConditions(scope), eq(cloud_agent_code_reviews.head_sha, headSha)))
    .limit(1);

  return review || null;
}

/**
 * Resolves the row that blocked an idempotent insert after the scope-exact lookup missed.
 *
 * Every unique index on `cloud_agent_code_reviews` is keyed by `platform_integration_id`, so the
 * row an insert conflicts with always shares the caller's integration, repo, PR and head SHA.
 * Unlike the scope-exact lookup this ignores `manual_config`: a manual review already publishing
 * through the provider for the same head SHA wins the active publisher index, and returning it
 * keeps the insert idempotent. The owner and platform predicates keep the winner inside the
 * caller's review scope.
 */
async function findConflictWinnerWithDatabase(
  database: CodeReviewDatabase,
  scope: ReviewScope,
  params: Pick<CreateReviewParams, 'repoFullName' | 'prNumber' | 'headSha'> & {
    platformIntegrationId: string;
  }
): Promise<Pick<CloudAgentCodeReview, 'id'> | null> {
  const [review] = await database
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(
      and(
        // Same owner predicate as reviewScopeConditions: the winner must belong to the caller.
        scope.owner.type === 'org'
          ? eq(cloud_agent_code_reviews.owned_by_organization_id, scope.owner.id)
          : eq(cloud_agent_code_reviews.owned_by_user_id, scope.owner.id),
        eq(cloud_agent_code_reviews.platform, scope.platform),
        eq(cloud_agent_code_reviews.platform_integration_id, params.platformIntegrationId),
        providerRepositoryCondition(scope.providerRepositoryId),
        eq(cloud_agent_code_reviews.repo_full_name, params.repoFullName),
        eq(cloud_agent_code_reviews.pr_number, params.prNumber),
        eq(cloud_agent_code_reviews.head_sha, params.headSha)
      )
    )
    .limit(1);

  return review || null;
}

/**
 * Checks if a code review already exists for an exact review scope and commit SHA.
 * Returns the existing review if found, null otherwise.
 */
export async function findExistingReview(
  scope: ReviewScope,
  headSha: string
): Promise<CloudAgentCodeReview | null> {
  try {
    return await findExistingReviewWithDatabase(db, scope, headSha);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findExistingReview' },
      extra: { scope, headSha },
    });
    throw error;
  }
}

export function findExistingReviewInTransaction(
  tx: DrizzleTransaction,
  scope: ReviewScope,
  headSha: string
): Promise<Pick<CloudAgentCodeReview, 'id'> | null> {
  return findExistingReviewIdWithDatabase(tx, scope, headSha);
}

/**
 * A review that covers the content a merge-commit head carries: it sits on one of
 * the heads that content spans and either finished or is still in flight.
 */
export type CoveringReview = Readonly<{
  checkRunId: number | null;
  headSha: string;
  id: string;
  status: CodeReviewStatus;
}>;

/**
 * The newest review in the scope at any of these heads that covers the content:
 * one that finished, or one still in flight. A cancelled or failed review covers
 * nothing, and neither does an empty list.
 */
export async function findReviewCoveringHeads(
  scope: ReviewScope,
  headShas: readonly string[]
): Promise<CoveringReview | null> {
  if (headShas.length === 0) {
    return null;
  }
  try {
    const [review] = await db
      .select({
        checkRunId: cloud_agent_code_reviews.check_run_id,
        headSha: cloud_agent_code_reviews.head_sha,
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          ...reviewScopeConditions(scope),
          inArray(cloud_agent_code_reviews.head_sha, [...headShas]),
          inArray(cloud_agent_code_reviews.status, [
            'completed',
            ...NON_TERMINAL_CODE_REVIEW_STATUSES,
          ])
        )
      )
      .orderBy(desc(cloud_agent_code_reviews.created_at))
      .limit(1);

    return review === undefined ? null : { ...review, status: review.status as CodeReviewStatus };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findReviewCoveringHeads' },
      extra: { scope, headShas },
    });
    throw error;
  }
}

export async function createCodeReviewIfAbsentInTransaction(
  tx: DrizzleTransaction,
  scope: ReviewScope,
  params: CreateReviewParams
): Promise<{ reviewId: string; created: boolean }> {
  CreateReviewParamsSchema.parse(params);
  await assertCouncilCreationAllowed({
    owner: params.owner,
    reviewType: params.reviewType,
  });
  const [created] = await tx
    .insert(cloud_agent_code_reviews)
    .values(codeReviewInsertValues(params))
    .onConflictDoNothing()
    .returning({ id: cloud_agent_code_reviews.id });
  if (created) {
    return { reviewId: created.id, created: true };
  }

  const existing =
    (await findExistingReviewIdWithDatabase(tx, scope, params.headSha)) ??
    (params.platformIntegrationId
      ? await findConflictWinnerWithDatabase(tx, scope, {
          platformIntegrationId: params.platformIntegrationId,
          repoFullName: params.repoFullName,
          prNumber: params.prNumber,
          headSha: params.headSha,
        })
      : null);
  if (!existing) throw new Error('Code review conflict winner not found');
  return { reviewId: existing.id, created: false };
}

/**
 * Cancels one review on request, and only while it is still cancellable: the
 * update is a compare-and-set from a non-terminal status, so a review that
 * reached a terminal state in the meantime is left untouched.
 *
 * Cancelling runs through {@link cancelCodeReviewsWithDatabase} so the review's
 * non-terminal attempts are cancelled in the same statement, the diagnostic
 * phrase matches the attempt rows, and a dangling dispatch reservation is
 * cleared. Ledger settling belongs to the caller, which only has a settle to
 * make when this reports that a row changed.
 */
export async function cancelCodeReview(reviewId: string): Promise<boolean> {
  try {
    const cancelled = await cancelCodeReviewsWithDatabase(db, {
      targetPredicate: eq(cloud_agent_code_reviews.id, reviewId),
      terminalReason: 'user_cancelled',
      errorMessage: 'Cancelled by user',
      clearDispatchReservation: true,
    });

    return cancelled.length > 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cancelCodeReview' },
      extra: { reviewId },
    });
    throw error;
  }
}

/**
 * What a retry reset did: the compare-and-set row count, or a refusal because
 * another provider-publishing review already holds the pull request's one
 * active slot (`UQ_code_reviews_active_publisher_instance`).
 */
export type ResetCodeReviewForRetryResult =
  | { outcome: 'reset'; count: number }
  | { outcome: 'active_publisher_conflict' };

const ACTIVE_PUBLISHER_UNIQUE_CONSTRAINT = 'UQ_code_reviews_active_publisher_instance';

/**
 * Resets a failed code review for retry
 * Clears status back to 'pending' and removes error/session data.
 * Refuses reviews whose terminal reason is 'superseded': a superseded review was
 * replaced by a newer push, so re-running it would resurrect stale work.
 *
 * A reset moves the row into the partial unique index that admits one active
 * provider-publishing review per pull request. When another review already
 * holds that slot, the write is refused instead of raising the database error:
 * the caller reports the pull request as already in progress.
 */
export async function resetCodeReviewForRetry(
  reviewId: string,
  claim?: {
    /** Latest attempt the caller checked; a newer attempt refuses the reset. */
    expectedLatestAttemptId?: string;
    /** The attempt count must be below this before the restart creates another. */
    attemptLimit: number;
  }
): Promise<ResetCodeReviewForRetryResult> {
  try {
    // Status CAS: only reset reviews still in a retriggable terminal state. A concurrent
    // retrigger that already flipped the row to 'pending' (or any other state) matches zero
    // rows, so the caller can reject the duplicate without dispatching twice.
    const claimConditions = claim
      ? [
          sql`(
            SELECT count(*)
            FROM ${cloud_agent_code_review_attempts}
            WHERE ${cloud_agent_code_review_attempts.code_review_id} = ${cloud_agent_code_reviews.id}
          ) < ${claim.attemptLimit}`,
          ...(claim.expectedLatestAttemptId === undefined
            ? []
            : [
                sql`(
                  SELECT ${cloud_agent_code_review_attempts.id}
                  FROM ${cloud_agent_code_review_attempts}
                  WHERE ${cloud_agent_code_review_attempts.code_review_id} = ${cloud_agent_code_reviews.id}
                  ORDER BY ${cloud_agent_code_review_attempts.attempt_number} DESC
                  LIMIT 1
                ) = ${claim.expectedLatestAttemptId}`,
              ]),
        ]
      : [];
    const reset = await db
      .update(cloud_agent_code_reviews)
      .set({
        status: 'pending',
        dispatch_reservation_id: null,
        session_id: null,
        cli_session_id: null,
        error_message: null,
        terminal_reason: null,
        check_run_id: null,
        gitlab_running_status_sha: null,
        gitlab_running_status_attempt_id: null,
        started_at: null,
        completed_at: null,
        // Clear the prior attempt's council outcome so a retry doesn't show stale
        // specialist votes/findings as current (the finalizer re-populates it on completion).
        council_result: null,
        model: null,
        total_tokens_in: null,
        total_tokens_out: null,
        total_cost_musd: null,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          inArray(cloud_agent_code_reviews.status, ['failed', 'cancelled', 'interrupted']),
          sql`NOT (${cloud_agent_code_reviews.platform} = 'gitlab' AND ${cloud_agent_code_reviews.gitlab_instance_url} IS NULL AND ${providerPublishingCondition()})`,
          // Null-safe: 'superseded' reviews stay retired even though 'cancelled' is in
          // the retriggable status list.
          sql`${cloud_agent_code_reviews.terminal_reason} IS DISTINCT FROM 'superseded'`,
          ...claimConditions
        )
      )
      .returning({ id: cloud_agent_code_reviews.id });

    return { outcome: 'reset', count: reset.length };
  } catch (error) {
    if (getUniqueViolationConstraint(error) === ACTIVE_PUBLISHER_UNIQUE_CONSTRAINT) {
      return { outcome: 'active_publisher_conflict' };
    }
    captureException(error, {
      tags: { operation: 'resetCodeReviewForRetry' },
      extra: { reviewId },
    });
    throw error;
  }
}

/**
 * Finds all active reviews in an exact review scope except the given SHA.
 * Returns review IDs that should be cancelled when a new push comes in.
 */
export async function findActiveReviewsForPR(
  scope: ReviewScope,
  excludeSha: string,
  gitLabLegacyReview?: GitLabLegacyReviewIdentity
): Promise<string[]> {
  try {
    const reviews = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          ...reviewScopeConditions(scope, gitLabLegacyReview),
          ne(cloud_agent_code_reviews.head_sha, excludeSha),
          inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES])
        )
      )
      .orderBy(
        ...(gitLabLegacyReview ? [asc(isNull(cloud_agent_code_reviews.gitlab_instance_url))] : []),
        sql`CASE ${cloud_agent_code_reviews.status} WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END`,
        desc(cloud_agent_code_reviews.created_at),
        asc(cloud_agent_code_reviews.id)
      );

    return reviews.map(review => review.id);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findActiveReviewsForPR' },
      extra: { scope, excludeSha },
    });
    throw error;
  }
}

export async function findActiveProviderPublishingReview(input: {
  platformIntegrationId: string;
  repoFullName: string;
  prNumber: number;
  gitLabInstanceUrl?: string;
  gitLabLegacyReview?: GitLabLegacyReviewIdentity;
  retiringGitLabWebhookOwner?: Owner;
}): Promise<{ id: string } | null> {
  try {
    const retiringOwner = input.retiringGitLabWebhookOwner;
    const publisherInstance = retiringOwner
      ? and(
          gitLabReviewInstanceCondition(null, input.gitLabLegacyReview),
          sql`(${and(
            reviewOwnerCondition(retiringOwner),
            isNull(cloud_agent_code_reviews.manual_config),
            providerRepositoryCondition(null)
          )}) IS NOT TRUE`
        )
      : input.gitLabInstanceUrl === undefined
        ? undefined
        : gitLabReviewInstanceCondition(input.gitLabInstanceUrl, input.gitLabLegacyReview);
    const [review] = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.platform_integration_id, input.platformIntegrationId),
          eq(cloud_agent_code_reviews.repo_full_name, input.repoFullName),
          eq(cloud_agent_code_reviews.pr_number, input.prNumber),
          publisherInstance,
          providerPublishingCondition(),
          inArray(cloud_agent_code_reviews.status, [...NON_TERMINAL_CODE_REVIEW_STATUSES])
        )
      )
      .limit(1);

    return review ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findActiveProviderPublishingReview' },
      extra: { input },
    });
    throw error;
  }
}

/**
 * Resolves the review a manual-start operation key already produced. The
 * client sends the same key with a retry of the same draft, so a lookup hit
 * means the first attempt was accepted even if its response never reached the
 * client. Owner-scoped, matching the partial unique indexes on
 * `manual_operation_key`.
 */
export async function findManualReviewByOperationKey(input: {
  owner: CreateReviewParams['owner'];
  manualOperationKey: string;
}): Promise<{
  id: string;
  platform: CodeReviewPlatform;
  repoFullName: string;
  prNumber: number;
} | null> {
  const ownerCondition =
    input.owner.type === 'org'
      ? eq(cloud_agent_code_reviews.owned_by_organization_id, input.owner.id)
      : eq(cloud_agent_code_reviews.owned_by_user_id, input.owner.id);

  try {
    const [review] = await db
      .select({
        id: cloud_agent_code_reviews.id,
        platform: cloud_agent_code_reviews.platform,
        repoFullName: cloud_agent_code_reviews.repo_full_name,
        prNumber: cloud_agent_code_reviews.pr_number,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          ownerCondition,
          eq(cloud_agent_code_reviews.manual_operation_key, input.manualOperationKey)
        )
      )
      .limit(1);

    return review ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findManualReviewByOperationKey' },
      extra: {
        ownerType: input.owner.type,
        ownerId: input.owner.id,
        manualOperationKey: input.manualOperationKey,
      },
    });
    throw error;
  }
}

export function bitbucketCodeReviewerLifecycleLockKey(integrationId: string): string {
  return `bitbucket-code-review-lifecycle:${integrationId}`;
}

type CancelledReviewDatabaseRow = {
  id: string;
  prev_status: 'pending' | 'queued' | 'running';
  session_id: string | null;
  latest_active_attempt_id: string | null;
  check_run_id: string | null;
  head_sha: string;
  head_ref: string;
  pr_number: number;
  platform: CodeReviewPlatform;
  platform_project_id: number | null;
  platform_integration_id: string | null;
  trigger_source: string | null;
};

function mapCancelledReviewRow(row: CancelledReviewDatabaseRow): CancelledReviewRow {
  return {
    id: row.id,
    prevStatus: row.prev_status,
    sessionId: row.session_id,
    latestActiveAttemptId: row.latest_active_attempt_id,
    checkRunId: row.check_run_id === null ? null : Number(row.check_run_id),
    headSha: row.head_sha,
    headRef: row.head_ref,
    prNumber: row.pr_number,
    platform: row.platform,
    platformProjectId: row.platform_project_id,
    platformIntegrationId: row.platform_integration_id,
    triggerSource: row.trigger_source,
  };
}

/**
 * Cancels the non-terminal reviews matched by `targetPredicate`, plus their
 * non-terminal attempts, in one statement. The cancellation policy differs per
 * caller and is explicit here: a new push or a duplicate continuation is
 * `superseded` and keeps any dispatch reservation, while an integration
 * disconnect is `user_cancelled` and clears the dangling reservation.
 *
 * `outerPredicate` repeats caller guards on the outer UPDATE. The `targets` CTE
 * reads one snapshot, and under READ COMMITTED a concurrent write can commit
 * before the outer UPDATE rechecks the row; repeating the guards makes the
 * cancellation a compare-and-set on the row the caller observed. Attempts are
 * cancelled from the rows the outer UPDATE actually claimed.
 */
async function cancelCodeReviewsWithDatabase(
  database: CodeReviewDatabase,
  {
    targetPredicate,
    outerPredicate,
    terminalReason,
    errorMessage,
    clearDispatchReservation,
  }: {
    targetPredicate: SQL;
    outerPredicate?: SQL;
    terminalReason: 'superseded' | 'user_cancelled' | 'pull_request_closed';
    errorMessage: string;
    clearDispatchReservation: boolean;
  }
): Promise<CancelledReviewRow[]> {
  const result = await database.execute<CancelledReviewDatabaseRow>(sql`
    WITH targets AS (
      SELECT
        id,
        status AS prev_status,
        session_id,
        (
          SELECT attempts.id
          FROM ${cloud_agent_code_review_attempts} AS attempts
          WHERE attempts.code_review_id = ${cloud_agent_code_reviews}.id
            AND attempts.status IN (${nonTerminalCodeReviewStatusListSql()})
          ORDER BY attempts.attempt_number DESC
          LIMIT 1
        ) AS latest_active_attempt_id,
        check_run_id,
        head_sha,
        head_ref,
        pr_number,
        platform,
        platform_project_id,
        platform_integration_id,
        trigger_source
      FROM ${cloud_agent_code_reviews}
      WHERE ${targetPredicate}
        AND ${cloud_agent_code_reviews.status} IN (${nonTerminalCodeReviewStatusListSql()})
    ), cancelled_review AS (
      UPDATE ${cloud_agent_code_reviews} AS reviews
      SET
        status = 'cancelled',
        terminal_reason = ${terminalReason},
        error_message = ${errorMessage},
        ${clearDispatchReservation ? sql`dispatch_reservation_id = NULL,` : sql``}
        completed_at = now(),
        updated_at = now()
      FROM targets
      WHERE reviews.id = targets.id
        ${outerPredicate ? sql`AND ${outerPredicate}` : sql``}
      RETURNING
        reviews.id,
        targets.prev_status,
        targets.session_id,
        targets.latest_active_attempt_id,
        targets.check_run_id,
        targets.head_sha,
        targets.head_ref,
        targets.pr_number,
        targets.platform,
        targets.platform_project_id,
        targets.platform_integration_id,
        targets.trigger_source
    ), cancelled_attempts AS (
      UPDATE ${cloud_agent_code_review_attempts} AS attempts
      SET
        status = 'cancelled',
        terminal_reason = ${terminalReason},
        error_message = ${errorMessage},
        completed_at = now(),
        updated_at = now()
      FROM cancelled_review
      WHERE attempts.code_review_id = cancelled_review.id
        AND attempts.status IN (${nonTerminalCodeReviewStatusListSql()})
    )
    SELECT * FROM cancelled_review
  `);

  return result.rows.map(mapCancelledReviewRow);
}

async function cancelReviewsForPR(
  database: CodeReviewDatabase,
  scope: ReviewScope,
  excludeSha?: string,
  gitLabLegacyReview?: GitLabLegacyReviewIdentity
): Promise<CancelledReviewRow[]> {
  const targetPredicate = and(
    ...reviewScopeConditions(scope, gitLabLegacyReview),
    excludeSha === undefined ? undefined : ne(cloud_agent_code_reviews.head_sha, excludeSha)
  );
  return cancelCodeReviewsWithDatabase(database, {
    targetPredicate: sql`${targetPredicate}`,
    terminalReason: 'superseded',
    errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
    clearDispatchReservation: false,
  });
}

/**
 * Cancels one observed active review at another commit, inside the caller's
 * transaction. The scope predicates keep the cancellation inside the same
 * owner, integration, repository and pull request, and the non-terminal status
 * filter makes it a compare-and-set: a review that settled in the meantime is
 * left untouched.
 */
function cancelSupersededReviewByIdInTransaction(
  transaction: DrizzleTransaction,
  scope: ReviewScope,
  reviewId: string,
  excludeSha: string
): Promise<CancelledReviewRow[]> {
  return cancelCodeReviewsWithDatabase(transaction, {
    targetPredicate: sql`${and(
      ...reviewScopeConditions(scope),
      eq(cloud_agent_code_reviews.id, reviewId),
      ne(cloud_agent_code_reviews.head_sha, excludeSha)
    )}`,
    terminalReason: 'superseded',
    errorMessage: CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
    clearDispatchReservation: false,
  });
}

async function cancelActiveCodeReviewsByIdWithDatabase(
  database: CodeReviewDatabase,
  reviewIds: string[],
  errorMessage: string
): Promise<CancelledReviewRow[]> {
  if (reviewIds.length === 0) return [];

  return cancelCodeReviewsWithDatabase(database, {
    targetPredicate: inArray(cloud_agent_code_reviews.id, reviewIds),
    terminalReason: 'superseded',
    errorMessage,
    clearDispatchReservation: false,
  });
}

/**
 * Deliberately narrower than this module's own `Owner` type (which also
 * requires an acting `userId` for review-creation purposes): this is a
 * system/background cancellation with no acting user, and only the
 * owner's type/id is ever used, to build the ownership WHERE clause below.
 * Named (rather than left inline) so it's distinct at a glance from both
 * this module's `Owner` and the unrelated `Owner` in
 * `@/lib/integrations/core/types`.
 */
type ReviewOwnerRef = CanonicalOwner;

type IntegrationReviewCancellationInput = {
  owner: ReviewOwnerRef;
  platform: CodeReviewPlatform;
  integrationId: string;
};

async function cancelActiveCodeReviewsForIntegrationWithDatabase(
  database: CodeReviewDatabase,
  input: IntegrationReviewCancellationInput,
  errorMessage: string
): Promise<CancelledReviewRow[]> {
  const ownerCondition =
    input.owner.type === 'org'
      ? sql`${cloud_agent_code_reviews.owned_by_organization_id} = ${input.owner.id}`
      : sql`${cloud_agent_code_reviews.owned_by_user_id} = ${input.owner.id}`;
  return cancelCodeReviewsWithDatabase(database, {
    targetPredicate: sql`${ownerCondition}
      AND ${cloud_agent_code_reviews.platform} = ${input.platform}
      AND ${cloud_agent_code_reviews.platform_integration_id} = ${input.integrationId}`,
    terminalReason: 'user_cancelled',
    errorMessage,
    clearDispatchReservation: true,
  });
}

/**
 * Best-effort settles the admitted ledger rows for already-committed
 * cancellations. A settle failure is logged by `settleCodeReviewLedgerRow` and
 * never fails the cancel.
 *
 * Callers that composed their cancellation into a caller-owned transaction
 * (via `cancelActiveCodeReviewsForIntegration`'s `transaction` parameter)
 * MUST call this themselves only after that transaction has committed.
 * Settling here writes through the default `db` connection, independent of
 * any caller transaction, so calling it before commit would let the ledger
 * go terminal even if the caller's transaction later rolls back the
 * cancellation itself.
 */
export async function settleCancelledReviews(
  cancelled: CancelledReviewRow[],
  terminalReason: 'superseded' | 'user_cancelled' | 'pull_request_closed'
): Promise<void> {
  if (cancelled.length === 0) return;
  if (cancelled.length === 1) {
    const [row] = cancelled;
    if (!row) return;
    await settleCodeReviewLedgerRow({
      reviewId: row.id,
      status: 'cancelled',
      terminalReason,
      triggerSource: row.triggerSource,
    });
    return;
  }
  await settleCodeReviewLedgerRows(
    cancelled.map(row => ({
      reviewId: row.id,
      status: 'cancelled',
      terminalReason,
      triggerSource: row.triggerSource,
    }))
  );
}

export async function cancelActiveCodeReviewsForIntegration(
  input: IntegrationReviewCancellationInput,
  /** Run the cancellation query inside a caller-owned transaction (for
   *  example, alongside a disconnect/uninstall update under the same
   *  advisory-lock ordering) instead of the default connection. When a
   *  transaction is supplied, ledger settling is skipped here — see the
   *  `settleCancelledReviews` doc comment above for why, and for what the
   *  caller must do instead. Without a transaction, settling runs
   *  immediately, best-effort, matching prior standalone-call semantics. */
  transaction?: DrizzleTransaction
): Promise<CancelledReviewRow[]> {
  try {
    const cancelled = await cancelActiveCodeReviewsForIntegrationWithDatabase(
      transaction ?? db,
      input,
      CODE_REVIEW_CANCELLATION_MESSAGES.integrationDisconnected
    );
    if (!transaction) {
      await settleCancelledReviews(cancelled, 'user_cancelled');
    }
    return cancelled;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cancelActiveCodeReviewsForIntegration' },
      extra: input,
    });
    throw error;
  }
}

export async function cancelActiveCodeReviewsById(
  reviewIds: string[],
  errorMessage: string
): Promise<CancelledReviewRow[]> {
  try {
    const cancelled = await cancelActiveCodeReviewsByIdWithDatabase(db, reviewIds, errorMessage);
    await settleCancelledReviews(cancelled, 'superseded');
    return cancelled;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cancelActiveCodeReviewsById' },
      extra: { reviewIds, errorMessage },
    });
    throw error;
  }
}

/**
 * Cancels one queued review that a dispatch reserved, only while the row still
 * holds that reservation and the head commit the caller checked.
 *
 * A merge-head webhook can move a queued review to a new head while a provider
 * read of the old head is in flight. The moved row is the review that covers the
 * current head, so a cancellation keyed on the row alone would cancel valid
 * work. The reservation and head guards make this a compare-and-set on the row
 * the caller observed; no match means the row changed and the caller decides
 * what happens to its claim.
 */
export async function cancelReservedQueuedReview(params: {
  reviewId: string;
  dispatchReservationId: string;
  headSha: string;
  errorMessage: string;
  terminalReason: 'superseded' | 'pull_request_closed';
}): Promise<CancelledReviewRow | null> {
  try {
    const cancelled = await cancelCodeReviewsWithDatabase(db, {
      targetPredicate: sql`${and(
        eq(cloud_agent_code_reviews.id, params.reviewId),
        eq(cloud_agent_code_reviews.status, 'queued'),
        eq(cloud_agent_code_reviews.dispatch_reservation_id, params.dispatchReservationId),
        eq(cloud_agent_code_reviews.head_sha, params.headSha)
      )}`,
      // The outer UPDATE re-checks the same guards on the current row version,
      // so a head repoint that commits after the snapshot cannot be cancelled.
      outerPredicate: sql`reviews.status = 'queued'
        AND reviews.dispatch_reservation_id = ${params.dispatchReservationId}
        AND reviews.head_sha = ${params.headSha}`,
      terminalReason: params.terminalReason,
      errorMessage: params.errorMessage,
      clearDispatchReservation: false,
    });
    await settleCancelledReviews(cancelled, params.terminalReason);
    return cancelled[0] ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cancelReservedQueuedReview' },
      extra: { reviewId: params.reviewId },
    });
    throw error;
  }
}

export async function disableBitbucketCodeReviewerForIntegration(input: {
  organizationId: string;
  integrationId: string;
}): Promise<CancelledReviewRow[]> {
  try {
    const { cancelled, retirements } = await db.transaction(async tx => {
      const lockKey = bitbucketCodeReviewerLifecycleLockKey(input.integrationId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      await lockAgentConfigForOwner(
        tx,
        { type: 'org', id: input.organizationId },
        'code_review',
        'bitbucket'
      );
      const [config] = await tx
        .update(agent_configs)
        .set({
          is_enabled: false,
          runtime_state: clearCodeReviewActionRequiredRuntimeState(),
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            eq(agent_configs.owned_by_organization_id, input.organizationId),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.platform, 'bitbucket')
          )
        )
        .returning({ id: agent_configs.id, state: agent_configs.runtime_state });
      const retirements = config?.state?.[workGrantRuntimeKeys.active]
        ? await reconcileWorkGrants(tx, config.id, 'review-installation:', [])
        : [];
      const cancelled = await cancelActiveCodeReviewsForIntegrationWithDatabase(
        tx,
        {
          owner: { type: 'org', id: input.organizationId },
          integrationId: input.integrationId,
          platform: 'bitbucket',
        },
        CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled
      );
      return { cancelled, retirements };
    });
    // Settle best-effort after commit: a settle failure must not roll back the
    // disable or the cancel.
    await settleCancelledReviews(cancelled, 'user_cancelled');
    await publishWorkGrantRetirements(retirements);
    return cancelled;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'disableBitbucketCodeReviewerForIntegration' },
      extra: input,
    });
    throw error;
  }
}

export async function cancelSupersededReviewsForPR(
  scope: ReviewScope,
  excludeSha: string,
  gitLabLegacyReview?: GitLabLegacyReviewIdentity
): Promise<CancelledReviewRow[]> {
  try {
    const cancelled = await cancelReviewsForPR(db, scope, excludeSha, gitLabLegacyReview);
    await settleCancelledReviews(cancelled, 'superseded');
    return cancelled;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'cancelSupersededReviewsForPR' },
      extra: { scope, excludeSha },
    });
    throw error;
  }
}

export function cancelSupersededReviewsForPRInTransaction(
  tx: DrizzleTransaction,
  scope: ReviewScope,
  excludeSha: string
): Promise<CancelledReviewRow[]> {
  return cancelReviewsForPR(tx, scope, excludeSha);
}

export function cancelActiveReviewsForPRInTransaction(
  tx: DrizzleTransaction,
  scope: ReviewScope
): Promise<CancelledReviewRow[]> {
  return cancelReviewsForPR(tx, scope);
}

/**
 * Finds the most recent completed review in an exact, integration-scoped review
 * scope with a different SHA. Returns the previous HEAD SHA and session ID from
 * the same row.
 *
 * Prompt continuation is automatic-only (the default). The fixed-thread binding
 * passes `includeManualReviews` because a manual review that publishes to GitHub
 * can follow an earlier manual review.
 */
export async function findPreviousCompletedReview(
  scope: IntegrationReviewScope & { gitLabLegacyReview?: GitLabLegacyReviewIdentity },
  excludeSha: string,
  options: PreviousReviewLookupOptions = {}
): Promise<{ head_sha: string; session_id: string | null } | null> {
  try {
    const [review] = await db
      .select({
        head_sha: cloud_agent_code_reviews.head_sha,
        session_id: cloud_agent_code_reviews.session_id,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          ...reviewScopeConditions(scope, scope.gitLabLegacyReview, options),
          ne(cloud_agent_code_reviews.head_sha, excludeSha),
          eq(cloud_agent_code_reviews.status, 'completed')
        )
      )
      .orderBy(desc(cloud_agent_code_reviews.created_at))
      .limit(1);

    return review || null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'findPreviousCompletedReview' },
      extra: { scope, excludeSha },
    });
    throw error;
  }
}

/**
 * Stores the GitHub Check Run ID on a code review record.
 * Called after creating the initial check run so we can update it later.
 */
export async function updateCheckRunId(reviewId: string, checkRunId: number): Promise<void> {
  try {
    await db
      .update(cloud_agent_code_reviews)
      .set({
        check_run_id: checkRunId,
        updated_at: new Date().toISOString(),
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updateCheckRunId' },
      extra: { reviewId, checkRunId },
    });
    throw error;
  }
}

/**
 * Repoints an in-flight review at a new head SHA (and optionally a new check
 * run). Used when a merge commit arrives for a PR with a preserved review:
 * the review keeps running on the prior feature-branch content, but its
 * eventual completion needs to update the gate on the new HEAD (which is
 * what branch-protection evaluates) rather than the abandoned prior SHA.
 *
 * Pass `checkRunId = null` for GitLab, whose commit statuses are keyed by
 * (sha, name) rather than by an opaque ID.
 */
export async function updateReviewHeadShaAndCheckRun(
  reviewId: string,
  headSha: string,
  checkRunId: number | null,
  gitLab?: { instanceUrl: string; legacyReview: GitLabLegacyReviewIdentity }
): Promise<boolean> {
  try {
    const { rowCount } = await db
      .update(cloud_agent_code_reviews)
      .set({
        head_sha: headSha,
        check_run_id: checkRunId,
        gitlab_instance_url: gitLab?.instanceUrl,
        updated_at: new Date().toISOString(),
      })
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          gitLab
            ? and(
                eq(
                  cloud_agent_code_reviews.platform_integration_id,
                  gitLab.legacyReview.platformIntegrationId
                ),
                gitLabReviewInstanceCondition(gitLab.instanceUrl, gitLab.legacyReview)
              )
            : undefined
        )
      );
    return (rowCount ?? 0) > 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'updateReviewHeadShaAndCheckRun' },
      extra: { reviewId, headSha, checkRunId },
    });
    throw error;
  }
}

/**
 * Verifies that a user directly owns a code review, i.e. the review's
 * `owned_by_user_id` matches `userId`.
 *
 * Organization-owned reviews return false: membership of the owning
 * organization is deliberately not checked here. tRPC procedures authorize org
 * access, and a caller that needs membership semantics must do that check
 * explicitly rather than rely on this helper.
 */
export async function userDirectlyOwnsReview(reviewId: string, userId: string): Promise<boolean> {
  try {
    const [review] = await db
      .select({
        owned_by_user_id: cloud_agent_code_reviews.owned_by_user_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    if (!review) {
      return false;
    }

    return review.owned_by_user_id === userId;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'userDirectlyOwnsReview' },
      extra: { reviewId, userId },
    });
    throw error;
  }
}

/**
 * Result of aggregating billing usage for a session.
 */
export type SessionUsageSummary = {
  model: string;
  totalTokensIn: number;
  totalTokensOut: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  totalCostMusd: number;
};

/**
 * Aggregates LLM usage from the billing tables for a given kilo session ID.
 *
 * This is the fallback path for v2 (cloud-agent-next) reviews where the
 * orchestrator does not accumulate usage from SSE events.  The billing
 * system (processUsage → microdollar_usage) already records per-request
 * usage keyed by session_id, so we aggregate here.
 *
 * The review time bounds let Postgres use the existing
 * `idx_microdollar_usage_metadata_created_at` index instead of seq-scanning
 * the full table (~469 M rows). The upper bound prevents later reviews that
 * continue the same session from changing a completed review's totals.
 */
export async function getSessionUsageFromBilling(
  cliSessionId: string,
  reviewCreatedAt: string,
  reviewCompletedAt?: string
): Promise<SessionUsageSummary | null> {
  try {
    const joinCondition = eq(microdollar_usage.id, microdollar_usage_metadata.id);
    const sessionFilter = and(
      eq(microdollar_usage_metadata.session_id, cliSessionId),
      gte(microdollar_usage_metadata.created_at, reviewCreatedAt),
      reviewCompletedAt ? lte(microdollar_usage_metadata.created_at, reviewCompletedAt) : undefined
    );

    // Group once per model so the top model and the session totals come from the same
    // scan; the window sums regroup the per-model sums into the session totals.
    const [usage] = await db
      .select({
        model: microdollar_usage.model,
        totalTokensIn: sql<number>`sum(sum(${microdollar_usage.input_tokens})) over ()`.mapWith(
          Number
        ),
        totalTokensOut: sql<number>`sum(sum(${microdollar_usage.output_tokens})) over ()`.mapWith(
          Number
        ),
        totalCacheHitTokens:
          sql<number>`sum(sum(${microdollar_usage.cache_hit_tokens})) over ()`.mapWith(Number),
        totalCacheWriteTokens:
          sql<number>`sum(sum(${microdollar_usage.cache_write_tokens})) over ()`.mapWith(Number),
        totalCostMusd: sql<number>`sum(sum(${microdollar_usage.cost})) over ()`.mapWith(Number),
      })
      .from(microdollar_usage)
      .innerJoin(microdollar_usage_metadata, joinCondition)
      .where(sessionFilter)
      .groupBy(microdollar_usage.model)
      .orderBy(
        sql`sum(${microdollar_usage.input_tokens} + ${microdollar_usage.output_tokens}) desc`,
        asc(microdollar_usage.model)
      )
      .limit(1);

    if (usage?.totalTokensIn == null) return null;
    if (!usage.model) return null;

    const cachedTokens = (usage.totalCacheHitTokens ?? 0) + (usage.totalCacheWriteTokens ?? 0);

    return {
      model: usage.model,
      totalTokensIn: usage.totalTokensIn,
      totalTokensOut: usage.totalTokensOut ?? 0,
      tokensIn: Math.max(0, usage.totalTokensIn - cachedTokens),
      tokensOut: usage.totalTokensOut ?? 0,
      cachedTokens,
      totalCostMusd: usage.totalCostMusd ?? 0,
    };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getSessionUsageFromBilling' },
      extra: { cliSessionId },
    });
    return null;
  }
}
