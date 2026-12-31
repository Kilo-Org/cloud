import 'server-only';
import { KILO_API_UTS_SCOPES, KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { createHash, randomUUID } from 'node:crypto';
import {
  baseProcedure,
  createTRPCRouter,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  eq,
  and,
  or,
  asc,
  desc,
  lt,
  isNull,
  inArray,
  notInArray,
  gte,
  isNotNull,
  sql,
  getTableColumns,
  type SQL,
} from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import { captureException } from '@sentry/nextjs';
import { TRPCClientError } from '@trpc/client';
import {
  isExpectedSessionIngestCredentialFailure,
  type SessionIngestCredentialUnavailableError,
} from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import {
  SESSION_INGEST_UNAVAILABLE_ERROR_NAME,
  SESSION_MESSAGES_PAGE_PROCEDURE,
} from '@kilocode/web-shared/lib/trpc/session-messages-page-retryable';
import {
  cli_session_retirements,
  cli_sessions_v2,
  cloud_agent_session_runs,
  cloud_agent_worktrees,
  github_branch_pull_requests,
  organization_memberships,
  organizations,
  operation_ledgers,
  shared_cloud_agent_sessions,
  type CliSessionV2,
  type CloudAgentSessionRunStatus,
} from '@kilocode/db/schema';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import {
  deleteScopedHostedWorkspaceSession,
  deleteScopedSession,
  hostedWorkspaceSessionDeleteOperationKey,
} from '@/lib/cloud-agent-next/scoped-personal-delete';
import { deleteScopedSoleWorktree } from '@/lib/cloud-agent-next/scoped-sole-worktree-delete';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import { createCloudAgentControlToken } from '@/lib/cloud-agent-next/request-control-token';
import { sessionIngestUserCredential } from '@/lib/auth/interactive-session-ingest';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  ServiceFetchTimeoutError,
  untilAborted,
  withinBudget,
} from '@/lib/bounded-service-fetch';
import {
  readFirstPageStreamState,
  type FirstPageStreamState,
} from '@/lib/cloud-agent-next/first-page-stream-state';
import {
  readPersonalUtsSession,
  readPersonalUtsSessionParent,
  readNativeUtsSession,
  usesNativeUtsRuntimeRead,
  usesPersonalUtsRuntimeRead,
} from '@/lib/cloud-agent-next/personal-session-read';
import {
  fetchSessionSnapshot,
  fetchSessionMessagesPage,
  fetchSessionDiff,
  type FetchedSessionDiff,
  type SessionMessagesPageResult,
  deleteSession as deleteSessionIngest,
  fetchSharedSession,
  shareSession as shareSessionIngest,
  SessionIngestAuthDeniedError,
  SessionIngestUnavailableError,
  SessionShareTooLargeError,
  sessionIngestTrpcError,
  unshareSession as unshareSessionIngest,
} from '@/lib/session-ingest-client';
import {
  DEFAULT_SESSION_SORT,
  cloudAgentWorktreeIdSchema,
  WORKSPACE_REQUIRES_ROOT_SESSION,
  isDefaultSessionTitle,
  latestRunFailureKindSchema,
  latestRunFailureKindSqlCase,
  type LatestRunFailureKind,
  type SessionSortBy,
  sessionShareOptionsSchema,
  sessionSortBySchema,
  projectPrivateWorktreePaths,
  projectKnownCloudAgentPath,
  GET_SESSION_MESSAGES_PAGE_MAX_WAIT_MS,
  getSessionMessagesPageInputSchema,
  type KiloSdkMessageHistory,
  CLI_SESSION_VERSION_BY_RUNTIME_HARNESS,
  isControlPlaneSessionId,
  workspaceAnchorSessionId,
  hostedWorkspacePullRequestRefreshFailureCause as failureCause,
  hostedWorkspacePullRequestRefreshFailureReason as failureReason,
  sessionTitleSchema,
  storedCloudAgentSessionIdSchema,
  STORED_SESSION_ID_MAX_LENGTH,
} from '@kilocode/session-ingest-contracts';
import { baseGetSessionNextOutputSchema } from './cloud-agent-next-schemas';
import { validatedRootManifestEntries } from './worktree-session-manifest';
import { projectSessionGoal } from '@kilocode/cloud-agent-sdk';
import { SESSION_ID_RE } from '@cloud-agent-shared/protocol';
import { encodePercentEncodedSegments } from '@kilocode/app-shared/percent-encoded-segments';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { isLiveOrganization } from '@kilocode/web-shared/lib/admin/support-access-resolver';
import {
  assertOrganizationSso,
  personalUtsBearerSsoContext,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { resolveAccessibleOrganizationIds, tenantCondition } from './accessible-organizations';
import { resolveSidebarPrefetchOrganizationAccess } from './sidebar-prefetch-access';
import {
  MAX_SEARCH_OFFSET,
  PAGE_SIZE,
  RECENT_DAYS_LIMIT,
  SESSION_SEARCH_MAX_LIMIT,
  createdOnPlatformCondition,
  createdOnPlatformFilter,
  createdOnPlatformMatches,
  createGitUrlMatcher,
  gitUrlCondition,
  gitUrlFilter,
  sessionSearchOffsetSchema,
  sessionSearchStringSchema,
} from './session-filters';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  fetchPullRequestByNumber,
  toGitHubRateLimitError,
} from '@/lib/integrations/platforms/github/adapter';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { isGitHubIpAllowListDenial } from '@/lib/integrations/platforms/github/ip-allow-list';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { normalizeGitUrl } from '@/lib/integrations/platforms/github/normalize-git-url';
import { parseGitHubOwnerRepo } from '@/lib/integrations/platforms/github/repository-coordinates';
import {
  pullRequestUrlMatchesRepo,
  verifySessionPullRequestLink,
} from '@/lib/integrations/platforms/github/pr-link-identity';
import { triggerBatchReviewDecisionFetchIfNeeded } from '@/lib/integrations/platforms/github/batch-review-decisions';
import {
  createEmptyPrObservations,
  prObservationsSchema,
} from '@/lib/integrations/platforms/github/pr-observations';
import {
  attachStackObservedAt,
  buildStackCacheConflictSet,
  normalizeStackMetadata,
  normalizeStackObservedAt,
} from '@/lib/integrations/platforms/github/pr-stack-cache';
import { fetchPullRequestObservations } from '@/lib/integrations/platforms/github/pr-status';
import {
  claimPrRefresh,
  deferPrRefresh,
} from '@/lib/integrations/platforms/github/pr-refresh-budget';
import { notifyCliSessionRenamed, queueWorkspaceUpdates } from '@/lib/cloud-agent/session-events';
import {
  WORKSPACE_LIST_SEARCH_MAX_LENGTH,
  workspaceOrderSchema,
} from '@/lib/cloud-agent/workspace-folders';
import {
  listWorkspaceSummaries,
  readWorkspaceSummaries,
  readWorkspaceChatPage,
} from '@/lib/cloud-agent/workspace-read-model';
import { workspaceTabProcedures } from '@/lib/cloud-agent/workspace-tab-state';
import { after } from 'next/server';
import {
  associatedPrSchema,
  formatAssociatedPr,
  parseGitHubPrUrl,
  samePullRequest,
  type AssociatedPrRow,
  type ReviewDecision,
  type SessionPrFields,
} from '@/lib/session-associated-pr';
import {
  createSessionAssociatedPr,
  selectSessionAssociatedPrColumns,
  selectSessionAssociatedPrRefreshColumns,
} from '@kilocode/db';
import {
  HOSTED_DELETE_INTENT,
  OPERATION_STATUS_COMPLETED,
  OPERATION_STATUS_FAILED,
  SESSION_DELETE_CANONICAL_KEYS,
  WORKSPACE_SESSION_DELETE_INTENT,
  canonicalResultKeySql,
  hostedDeleteOperationKey,
} from '@kilocode/db/operation-ledger';

import {
  changeWatchPr,
  enableWatchPr,
  getWatchPr,
  getPrWatchOptions,
  recheckWatchPr,
  watchPrEnableSchema,
  watchPrMutationSchema,
  watchPrQuerySchema,
} from '@/lib/cloud-agent/watch-pr';
import {
  withControlPlaneReadBudget,
  controlPlaneReadBudgetMs,
} from '@/lib/control-plane-read-budget';
import { SESSION_SYNC_LIST_MAX_LIMIT } from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  getHostedSessionSummaries,
  hostedSummariesConfigured,
  logHostedSummaryFallback,
  lookupHostedSessionSummary,
} from '@/lib/cloud-agent/session-sync-summaries';
import {
  readLatestSessionRuns,
  readWorkspacePullRequests,
  readWorkspaceRegistryRows,
  workspacePullRequestKey,
  type WorkspacePullRequest,
} from '@/lib/cloud-agent/worktree-session-manifest';
import {
  readHostedSessionCandidates,
  readHostedSessionRow,
  type HostedSessionCandidate,
  type HostedSessionRow,
} from '@/lib/cloud-agent/hosted-session-rows';
import { mergeOrderedSessionPages } from '@/lib/cloud-agent/session-list-merge';
import {
  isSessionNotFoundError,
  isTransientRuntimeError,
  sessionTrpcErrorCode,
  throwIfCallerAborted,
} from '@/lib/session-trpc-errors';

function isSessionConflictError(err: unknown): boolean {
  return sessionTrpcErrorCode(err) === 'CONFLICT';
}

function isParentLookupUnavailableError(err: unknown): boolean {
  return sessionTrpcErrorCode(err) === 'FORBIDDEN' || isSessionNotFoundError(err);
}

async function prepareRuntimeSessionRead(
  ctx: TRPCContext,
  organizationId: string | null,
  cloudAgentSessionId: string
) {
  const token = await createCloudAgentControlToken(ctx.user, ctx.headersList, {
    organizationId: organizationId ?? undefined,
    tokenSource: 'cloud-agent',
  });
  // A forwarded UTS bearer goes only to the canonical Worker, with no internal key.
  const client =
    ctx.userBearerFamily === 'uts'
      ? createCloudAgentNextClient(token, { forwardedUtsBearer: true })
      : createCloudAgentNextClient(token);
  return () =>
    organizationId === null
      ? client.getSessionIfPresent(cloudAgentSessionId)
      : client.getSessionIfPresent(cloudAgentSessionId, organizationId);
}

async function readRuntimeSessionFromWorker(
  ctx: TRPCContext,
  organizationId: string | null,
  cloudAgentSessionId: string
) {
  const read = await prepareRuntimeSessionRead(ctx, organizationId, cloudAgentSessionId);
  return read();
}

const privateTranscriptPathFields = new Set([
  'directory',
  'cwd',
  'root',
  'path',
  'file',
  'activeFile',
  'pattern',
  'absolutePath',
  'filePath',
  'filepath',
  'file_path',
  'workdir',
  'movePath',
]);
const privateTranscriptPathArrays = new Set(['files', 'visibleFiles', 'openTabs']);

function isPrivateTranscriptPath(value: string, directory: string): boolean {
  return (
    /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value) &&
    (!value.startsWith(`${directory}/`) || value.split(/[\\/]/).includes('..'))
  );
}

function projectGroupedTranscriptPaths(value: unknown, directory: string): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      projectGroupedTranscriptPaths(item, directory);
    }
    return;
  }

  if (typeof value !== 'object' || value === null) {
    return;
  }

  for (const [key, current] of Object.entries(value)) {
    if (typeof current === 'string') {
      if (privateTranscriptPathFields.has(key) && isPrivateTranscriptPath(current, directory)) {
        Reflect.set(value, key, projectKnownCloudAgentPath(current, directory) ?? directory);
      } else if ((key === 'url' || key === 'uri') && /^file:/i.test(current)) {
        Reflect.set(value, key, '');
      }
      continue;
    }

    if (Array.isArray(current) && privateTranscriptPathArrays.has(key)) {
      for (let index = 0; index < current.length; index += 1) {
        const path = current[index];
        if (typeof path === 'string' && isPrivateTranscriptPath(path, directory)) {
          current[index] = projectKnownCloudAgentPath(path, directory) ?? directory;
        } else {
          projectGroupedTranscriptPaths(path, directory);
        }
      }
      continue;
    }

    projectGroupedTranscriptPaths(current, directory);
  }
}

function projectGroupedSessionTranscript<T extends object>(
  value: T,
  kiloSessionId: string,
  metadata: readonly unknown[]
): T {
  const directory = `/cloud-agent/sessions/${kiloSessionId}`;
  const projected = projectPrivateWorktreePaths(value, metadata, directory);
  projectGroupedTranscriptPaths(projected, directory);
  return projected;
}

/** One Session Sync read budget shared by every tenant of a list or search. */
const HOSTED_CANDIDATES_READ_BUDGET_MS = 5_000;
/** Upper bound of PostgreSQL `integer`; a larger needle cannot be a `pr_number`. */
const PG_MAX_INTEGER = 2_147_483_647;

function isValidPostgresPrNumber(value: number | null): value is number {
  return value !== null && Number.isInteger(value) && value > 0 && value <= PG_MAX_INTEGER;
}

function sessionPrNumberMatchesParsed(
  session: Pick<CliSessionV2, 'pr_number'>,
  parsedNumber: number
): boolean {
  return (
    isValidPostgresPrNumber(parsedNumber) &&
    (session.pr_number === null || session.pr_number === parsedNumber)
  );
}

/**
 * If a refresh was performed within this window, the mutation short-circuits
 * and returns the persisted row without hitting the GitHub API. The hover
 * card UI hides its Refresh button below this threshold; the server-side
 * throttle is a defence-in-depth check for any caller that bypasses the UI.
 */
export const REFRESH_THROTTLE_MS = 60_000;

/**
 * Parse a git URL into `{ owner, repo }` when it points at GitHub and both
 * parts stay inside GitHub's name charset. The canonical implementation lives
 * in the GitHub platform module so the batch review-decision path and this
 * router share one rule.
 */
export { parseGitHubOwnerRepo };

/**
 * The associated-PR wire schema and formatters live in
 * `@/lib/session-associated-pr` (which owns the associated-PR query);
 * re-exported here for the router's callers.
 */
export {
  associatedPrSchema,
  formatAssociatedPr,
  parseGitHubPrUrl,
  type AssociatedPrRow,
  type SessionPrFields,
} from '@/lib/session-associated-pr';

/**
 * Flat aliases for the session's own stored PR link, produced by
 * `sessionFieldsWithPr`.
 */
type SessionPrRow = {
  session_pr_platform: string | null;
  session_pr_url: string | null;
  session_pr_number: number | null;
  session_pr_head_ref: string | null;
  session_pr_head_sha: string | null;
  /**
   * `cli_sessions_v2.pr_link_verified_at`. Non-null means the link passed
   * GitHub identity verification, so it may be shown at all (and the cache's
   * live fields may be served for it). Null means the link is a guess and is
   * never surfaced.
   */
  session_pr_verified_at: string | null;
};

export function getPrLinkVerificationKey(
  session: Pick<
    CliSessionV2,
    | 'platform'
    | 'pr_url'
    | 'pr_number'
    | 'pr_link_verified_at'
    | 'git_url'
    | 'pr_head_ref'
    | 'pr_head_sha'
  >
): string | undefined {
  if (
    session.platform !== 'github' ||
    session.pr_link_verified_at !== null ||
    session.pr_url === null ||
    session.pr_number === null ||
    !Number.isInteger(session.pr_number) ||
    session.pr_number <= 0 ||
    session.pr_number > PG_MAX_INTEGER ||
    !pullRequestUrlMatchesRepo(session.pr_url, session.git_url)
  ) {
    return undefined;
  }
  const parsed = parseGitHubPrUrl(session.pr_url);
  if (
    !parsed ||
    parsed.number !== session.pr_number ||
    !parseGitHubOwnerRepo(session.git_url ?? '')
  ) {
    return undefined;
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        session.pr_url,
        session.git_url,
        session.pr_number,
        session.pr_head_ref,
        session.pr_head_sha,
      ])
    )
    .digest('hex');
}

type LatestRunOutcome = {
  latest_run_status: CloudAgentSessionRunStatus | null;
  latest_run_failure_kind: LatestRunFailureKind | null;
  latest_run_terminal_at: string | null;
};

function latestRunField<T>(field: SQL<T>): SQL<T | null> {
  return sql<T | null>`(
    SELECT ${field}
    FROM ${cloud_agent_session_runs}
    WHERE ${eq(cloud_agent_session_runs.cloud_agent_session_id, cli_sessions_v2.cloud_agent_session_id)}
    ORDER BY ${cloud_agent_session_runs.queued_at} DESC NULLS LAST,
      ${cloud_agent_session_runs.message_id} DESC
    LIMIT 1
  )`;
}

const latestRunFailureKindCase = latestRunFailureKindSqlCase(
  'cloud_agent_session_runs.status',
  'cloud_agent_session_runs.failure_code'
);

const latestRunFields = {
  latest_run_status: latestRunField(
    sql<CloudAgentSessionRunStatus>`${cloud_agent_session_runs.status}`
  ),
  latest_run_failure_kind: latestRunField(
    sql<LatestRunOutcome['latest_run_failure_kind']>`${sql.raw(latestRunFailureKindCase)}`
  ),
  latest_run_terminal_at: latestRunField(
    sql<string>`${cloud_agent_session_runs.terminal_at}`
  ).mapWith((value: string | null) => (value === null ? null : new Date(value).toISOString())),
};

/**
 * Fields to select for session list/get operations
 */
const commonSessionFields = {
  session_id: cli_sessions_v2.session_id,
  title: cli_sessions_v2.title,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
  cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
  parent_session_id: cli_sessions_v2.parent_session_id,
  organization_id: cli_sessions_v2.organization_id,
  created_on_platform: cli_sessions_v2.created_on_platform,
  git_url: cli_sessions_v2.git_url,
  git_branch: cli_sessions_v2.git_branch,
  status: cli_sessions_v2.status,
  status_updated_at: cli_sessions_v2.status_updated_at,
  created_at: cli_sessions_v2.created_at,
  updated_at: cli_sessions_v2.updated_at,
  last_activity_at: cli_sessions_v2.last_activity_at,
  version: cli_sessions_v2.version,
  ...latestRunFields,
} as const;

/**
 * Live cloud-agent worktree join matching a session's own worktree. The
 * worktree primary key makes the LEFT JOIN at most one row per session, and
 * `deletion_started_at IS NULL` keeps deleting worktrees from matching a
 * workspace PR. Used by the session PR readers together with a joined,
 * tenant-specialized lateral PR lookup.
 */
const liveWorktreeJoin = and(
  eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
  isNull(cloud_agent_worktrees.deletion_started_at)
);

const joinedUserSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'user',
});
const joinedOrganizationSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'organization',
});
const joinedMixedSessionAssociatedPr = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'mixed',
});
export const joinedMixedSessionAssociatedPrRefresh = createSessionAssociatedPr({
  workspaceMatch: 'joined',
  tenant: 'mixed',
  rawObservations: true,
});

export const associatedPrRefreshRowSelect = {
  session: cli_sessions_v2,
  ...selectSessionAssociatedPrColumns(joinedMixedSessionAssociatedPrRefresh),
  ...selectSessionAssociatedPrRefreshColumns(joinedMixedSessionAssociatedPrRefresh),
} as const;

type SessionAssociatedPrQuery = ReturnType<typeof createSessionAssociatedPr>;

function sessionAssociatedPrForTenants(
  tenants: readonly (string | null)[]
): SessionAssociatedPrQuery {
  if (tenants.length === 1) {
    return tenants[0] === null
      ? joinedUserSessionAssociatedPr
      : joinedOrganizationSessionAssociatedPr;
  }
  return joinedMixedSessionAssociatedPr;
}

/**
 * Common session fields plus the per-tenant PR cache columns joined through
 * `alias`. Each query must LEFT JOIN the same `alias` with `sql\`true\``.
 */
function sessionFieldsWithPr(alias: SessionAssociatedPrQuery) {
  return {
    ...commonSessionFields,
    ...selectSessionAssociatedPrColumns(alias),
    // Session's own stored PR link (distinct names so they never collide with
    // the cache aliases above).
    session_pr_platform: cli_sessions_v2.platform,
    session_pr_url: cli_sessions_v2.pr_url,
    session_pr_number: cli_sessions_v2.pr_number,
    session_pr_head_ref: cli_sessions_v2.pr_head_ref,
    session_pr_head_sha: cli_sessions_v2.pr_head_sha,
    session_pr_verified_at: cli_sessions_v2.pr_link_verified_at,
    total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
  } as const;
}

/**
 * Strip the flat `pr_*` columns produced by `sessionFieldsWithPr` and
 * fold them into a single `associatedPr` field on each row.
 */
export function projectAssociatedPr<
  T extends AssociatedPrRow & SessionPrRow & { updated_at: string | null; git_url: string | null },
>(
  row: T
): Omit<T, keyof AssociatedPrRow | keyof SessionPrRow> & {
  associatedPr: z.infer<typeof associatedPrSchema> | null;
  prLinkVerificationKey?: string;
} {
  const {
    pr_url,
    pr_number,
    pr_state,
    pr_title,
    pr_head_sha,
    pr_observations,
    pr_last_synced_at,
    pr_review_decision,
    review_decision_pending,
    pr_base_ref,
    stack_number,
    stack_position,
    stack_size,
    pr_from_workspace,
    session_pr_platform,
    session_pr_url,
    session_pr_number,
    session_pr_head_ref,
    session_pr_head_sha,
    session_pr_verified_at,
    ...rest
  } = row;
  const prLinkVerificationKey =
    pr_from_workspace === true
      ? undefined
      : getPrLinkVerificationKey({
          platform: session_pr_platform,
          pr_url: session_pr_url,
          pr_number: session_pr_number,
          pr_link_verified_at: session_pr_verified_at,
          git_url: rest.git_url,
          pr_head_ref: session_pr_head_ref,
          pr_head_sha: session_pr_head_sha,
        });
  return {
    ...rest,
    ...(prLinkVerificationKey === undefined ? {} : { prLinkVerificationKey }),
    associatedPr: formatAssociatedPr(
      {
        platform: session_pr_platform,
        pr_url: session_pr_url,
        pr_number: session_pr_number,
        updated_at: rest.updated_at,
        git_url: rest.git_url,
        pr_link_verified_at: session_pr_verified_at,
      },
      {
        pr_url,
        pr_number,
        pr_state,
        pr_title,
        pr_head_sha,
        pr_observations,
        pr_last_synced_at,
        pr_review_decision,
        review_decision_pending,
        pr_base_ref,
        stack_number,
        stack_position,
        stack_size,
        pr_from_workspace,
      },
      { partialReviewDecisionPending: false }
    ),
  };
}

type WorktreeDetail = {
  name: string | null;
  defaultTitle: string | null;
  branch: string | null;
  folderId: string | null;
  sidebarPosition: string | null;
  parentWorktreeId: string | null;
  baseBranch: string | null;
  baseSha: string | null;
  createdAt: string;
  sessions: (LatestRunOutcome & {
    sessionId: string;
    sessionStatus: string | null;
    sessionStatusUpdatedAt: string | null;
    updatedAt: string;
  })[];
  prSession:
    | (Pick<
        CliSessionV2,
        | Exclude<keyof typeof commonSessionFields, keyof LatestRunOutcome>
        | 'total_cost_microdollars'
      > &
        LatestRunOutcome & {
          associatedPr: z.infer<typeof associatedPrSchema> | null;
        })
    | null;
};

const WorktreeInputSchema = z.object({
  worktreeId: cloudAgentWorktreeIdSchema,
  organizationId: z.uuid().nullable(),
});

const WorktreeDetailsInputSchema = z.object({
  worktreeIds: z
    .array(cloudAgentWorktreeIdSchema)
    .max(200)
    .transform(ids => [...new Set(ids)]),
  organizationId: z.uuid().nullable(),
});

function worktreeMembershipCondition(userId: string, organizationId: string | null) {
  return organizationId === null
    ? undefined
    : sql`EXISTS (
        SELECT 1 FROM ${organization_memberships}
        INNER JOIN ${organizations} ON ${organizations.id} = ${organization_memberships.organization_id}
        WHERE ${organization_memberships.kilo_user_id} = ${userId}
          AND ${organization_memberships.organization_id} = ${organizationId}
          AND ${isNull(organizations.deleted_at)}
      )`;
}

const sessionIdField = z.string().min(1);
const cloudAgentSessionIdField = storedCloudAgentSessionIdSchema;

function sessionNotFound() {
  return new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
}

type CliSessionTenantContext = Parameters<typeof ensureOrganizationAccess>[0] &
  Pick<TRPCContext, 'userBearerClientId'>;

/** A UTS history grant without a signed organization. */
function isPersonalUtsBearer(ctx: CliSessionTenantContext): boolean {
  return ctx.userBearerFamily === 'uts' && ctx.signedOrganizationId === undefined;
}

/**
 * A personal UTS grant that never reads a session in any organization: a personal-only MCP grant,
 * or a personal grant of any client but the mobile app. The mobile app's personal grant names the
 * organization it reads, which then answers to membership and the organization's live SSO policy.
 */
function isPersonalOnlyUtsBearer(ctx: CliSessionTenantContext): boolean {
  return (
    ctx.utsPersonalScopeOnly === true ||
    (isPersonalUtsBearer(ctx) && ctx.userBearerClientId !== KILO_MOBILE_CLIENT_ID)
  );
}

async function assertCliSessionTenant(
  ctx: CliSessionTenantContext,
  organizationId: string | null
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId === null) return;
  // A personal UTS grant reaches an organization's session only from the mobile app.
  if (isPersonalOnlyUtsBearer(ctx)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
  }
  await ensureOrganizationAccess(personalUtsBearerSsoContext(ctx), organizationId);
}

async function assertWorktreeScope(ctx: CliSessionTenantContext, organizationId: string | null) {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId !== null) {
    await resolveSidebarPrefetchOrganizationAccess(ctx, organizationId, () =>
      ensureOrganizationAccess(ctx, organizationId)
    );
  }
}

async function assertWorktreeSignedScopeAndSso(
  ctx: CliSessionTenantContext,
  organizationId: string | null
) {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId === null) return;
  try {
    await assertOrganizationSso(ctx, organizationId);
  } catch (error) {
    // A missing or soft-deleted organization is soft-hidden by the worktree queries, which
    // require a live membership; its SSO policy is unresolved, so do not turn the hidden
    // workspace into an organization SSO denial.
    if (
      error instanceof TRPCError &&
      error.code === 'FORBIDDEN' &&
      !(await isLiveOrganization(organizationId))
    ) {
      return;
    }
    throw error;
  }
}

/** Verify the user owns the session and still has access to its organization. */
async function findSessionWithAccessCheck(sessionId: string, ctx: CliSessionTenantContext) {
  const [session] = await db
    .select()
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, ctx.user.id))
    )
    .limit(1);

  // A hosted session that Session Sync owns and the retired row no longer carries. Access is
  // decided by the same tenant check as an owned row, and only a summary in the caller's own
  // tenant index can resolve at all.
  if (!session && hostedSummariesConfigured()) {
    const hosted = await readHostedSessionRow(db, ctx.user.id, { sessionId });
    if (hosted !== null) await assertCliSessionTenant(ctx, hosted.organizationId);
    return hosted?.row;
  }

  if (session) await assertCliSessionTenant(ctx, session.organization_id);

  return session;
}

async function getSessionWithAccessCheck(sessionId: string, ctx: CliSessionTenantContext) {
  const session = await findSessionWithAccessCheck(sessionId, ctx);
  if (!session) throw sessionNotFound();
  return session;
}

type RuntimeSessionState = z.infer<typeof baseGetSessionNextOutputSchema> | null;

const prefetchedCliSessionFields = {
  session_id: cli_sessions_v2.session_id,
  kilo_user_id: cli_sessions_v2.kilo_user_id,
  organization_id: cli_sessions_v2.organization_id,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
  cloud_agent_worktree_id: cli_sessions_v2.cloud_agent_worktree_id,
  parent_session_id: cli_sessions_v2.parent_session_id,
} as const;

export type PrefetchedCliSession = {
  session_id: string;
  kilo_user_id: string;
  organization_id: string | null;
  cloud_agent_session_id: string | null;
  cloud_agent_worktree_id: string | null;
  parent_session_id: string | null;
};

/**
 * Loads the small scalar columns needed both to route a session to its account
 * scope and to seed its chat prefetch, in one primary-key lookup.
 */
export async function loadCliSessionForPrefetch(
  sessionId: string,
  userId: string
): Promise<PrefetchedCliSession | null> {
  const [row] = await db
    .select(prefetchedCliSessionFields)
    .from(cli_sessions_v2)
    .where(and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId)))
    .limit(1);
  return row ?? null;
}

export async function loadCliSessionWithMetadata(sessionId: string, userId: string) {
  const [row] = await db
    .select({
      session: cli_sessions_v2,
      ...latestRunFields,
      ...selectSessionAssociatedPrColumns(joinedMixedSessionAssociatedPr),
    })
    .from(cli_sessions_v2)
    .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
    .leftJoinLateral(joinedMixedSessionAssociatedPr, sql`true`)
    .where(and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId)))
    .limit(1);
  return row;
}

export type AuthorizedCliSessionRow = NonNullable<
  Awaited<ReturnType<typeof loadCliSessionWithMetadata>>
>;

function isReusablePreloadedSession(
  preloadedRow: PrefetchedCliSession | null | undefined,
  sessionId: string,
  userId: string
): preloadedRow is PrefetchedCliSession {
  return (
    preloadedRow !== undefined &&
    preloadedRow !== null &&
    preloadedRow.session_id === sessionId &&
    preloadedRow.kilo_user_id === userId
  );
}

/**
 * Loads a user's session row and verifies access to its tenant once. Returns
 * null when the row belongs to another account scope, before any tenant or
 * upstream read runs.
 */
export async function loadAuthorizedCliSession(
  ctx: TRPCContext,
  sessionId: string,
  organizationId: string | null,
  preloadedRow?: PrefetchedCliSession | null
): Promise<PrefetchedCliSession | null> {
  if (preloadedRow === null) throw sessionNotFound();
  const row = isReusablePreloadedSession(preloadedRow, sessionId, ctx.user.id)
    ? preloadedRow
    : await loadCliSessionForPrefetch(sessionId, ctx.user.id);
  if (!row) throw sessionNotFound();
  if ((row.organization_id ?? null) !== organizationId) return null;
  await assertCliSessionTenant(ctx, row.organization_id);
  return row;
}

type RuntimeStateSessionRow = AssociatedPrRow & {
  session: CliSessionV2;
  latest_run_status: CloudAgentSessionRunStatus | null;
  latest_run_failure_kind: LatestRunFailureKind | null;
  latest_run_terminal_at: string | null;
};

type HostedSessionPrColumns = Pick<
  RuntimeStateSessionRow,
  | 'pr_url'
  | 'pr_number'
  | 'pr_state'
  | 'pr_title'
  | 'pr_head_sha'
  | 'pr_observations'
  | 'pr_last_synced_at'
  | 'pr_review_decision'
  | 'review_decision_pending'
  | 'pr_base_ref'
  | 'stack_number'
  | 'stack_position'
  | 'stack_size'
  | 'pr_from_workspace'
>;

function emptyHostedPrColumns(updatedAt: string): HostedSessionPrColumns {
  return {
    pr_url: null,
    pr_number: null,
    pr_state: null,
    pr_title: null,
    pr_head_sha: null,
    pr_observations: null,
    pr_last_synced_at: updatedAt,
    pr_review_decision: null,
    review_decision_pending: false,
    pr_base_ref: null,
    stack_number: null,
    stack_position: null,
    stack_size: null,
    pr_from_workspace: false,
  };
}

function hostedWorkspacePrColumns(pr: WorkspacePullRequest): HostedSessionPrColumns {
  return {
    pr_url: pr.prUrl,
    pr_number: pr.prNumber,
    pr_state: pr.prState,
    pr_title: pr.prTitle,
    pr_head_sha: pr.prHeadSha,
    pr_observations: pr.prObservations,
    pr_last_synced_at: pr.prLastSyncedAt,
    pr_review_decision: pr.prReviewDecision,
    review_decision_pending: pr.reviewDecisionPending,
    pr_base_ref: pr.prBaseRef,
    stack_number: pr.stackNumber,
    stack_position: pr.stackPosition,
    stack_size: pr.stackSize,
    pr_from_workspace: true,
  };
}

/**
 * Present a Session Sync hosted row in the JOINed row shape the runtime-state builder reads. The
 * Session Sync row owns the identity fields, while the dual-written legacy row keeps its recorded
 * profile and PR link evidence, and the workspace PR cache fills the workspace PR when the joined
 * row did not carry one.
 */
function asRuntimeStateRow(
  row: HostedSessionRow,
  legacy: AuthorizedCliSessionRow | undefined,
  workspacePr: WorkspacePullRequest | null
): RuntimeStateSessionRow {
  const session: CliSessionV2 = {
    ...row,
    profile_id: row.profile_id ?? legacy?.session.profile_id ?? null,
    git_url: row.git_url ?? legacy?.session.git_url ?? null,
    git_branch: row.git_branch ?? legacy?.session.git_branch ?? null,
    cloud_agent_worktree_id:
      row.cloud_agent_worktree_id ?? legacy?.session.cloud_agent_worktree_id ?? null,
    platform: row.platform ?? legacy?.session.platform ?? null,
    pr_url: row.pr_url ?? legacy?.session.pr_url ?? null,
    pr_number: row.pr_number ?? legacy?.session.pr_number ?? null,
    pr_head_ref: row.pr_head_ref ?? legacy?.session.pr_head_ref ?? null,
    pr_head_sha: row.pr_head_sha ?? legacy?.session.pr_head_sha ?? null,
    pr_link_verified_at: row.pr_link_verified_at ?? legacy?.session.pr_link_verified_at ?? null,
  };
  const latestRun = {
    latest_run_status: row.latest_run_status,
    latest_run_failure_kind: row.latest_run_failure_kind,
    latest_run_terminal_at: row.latest_run_terminal_at,
  };
  if (workspacePr !== null) {
    return { session, ...latestRun, ...hostedWorkspacePrColumns(workspacePr) };
  }
  if (legacy !== undefined) {
    return { ...legacy, session, ...latestRun };
  }
  return {
    session,
    ...latestRun,
    ...emptyHostedPrColumns(row.updated_at),
  };
}

export function buildCliSessionWithRuntimeState(
  row: RuntimeStateSessionRow,
  runtimeState: RuntimeSessionState
) {
  const { session } = row;
  return {
    session_id: session.session_id,
    title: session.title,
    cloud_agent_session_id: session.cloud_agent_session_id,
    cloud_agent_worktree_id: session.cloud_agent_worktree_id
      ? cloudAgentWorktreeIdSchema.parse(session.cloud_agent_worktree_id)
      : null,
    organization_id: session.organization_id ?? null,
    profile_id: session.profile_id ?? null,
    git_url: session.git_url ?? null,
    git_branch: session.git_branch ?? runtimeState?.branchName ?? null,
    created_on_platform: session.created_on_platform,
    created_at: session.created_at,
    updated_at: session.updated_at,
    version: session.version,
    total_cost_microdollars: session.total_cost_microdollars,
    latest_run_status: row.latest_run_status,
    latest_run_failure_kind: row.latest_run_failure_kind,
    latest_run_terminal_at: row.latest_run_terminal_at,
    runtimeState,
    prLinkVerificationKey:
      row.pr_from_workspace === true ? undefined : getPrLinkVerificationKey(session),
    associatedPr: formatAssociatedPr(
      {
        platform: session.platform,
        pr_url: session.pr_url,
        pr_number: session.pr_number,
        updated_at: session.updated_at,
        git_url: session.git_url,
        pr_link_verified_at: session.pr_link_verified_at,
      },
      row
    ),
  };
}

type CliSessionRuntimeSource = Pick<
  CliSessionV2,
  'session_id' | 'organization_id' | 'cloud_agent_session_id'
>;

/**
 * Reads the Durable Object runtime state for an already-authorized session.
 * Failures follow the public procedure's error contract: missing runtimes are
 * null, transient failures are SERVICE_UNAVAILABLE, and other failures are
 * INTERNAL_SERVER_ERROR.
 */
export async function readCliSessionRuntimeState(
  ctx: TRPCContext,
  session: CliSessionRuntimeSource,
  signal?: AbortSignal
): Promise<RuntimeSessionState> {
  throwIfCallerAborted(signal);
  let runtimeState: RuntimeSessionState = null;

  if (session.cloud_agent_session_id && SESSION_ID_RE.test(session.cloud_agent_session_id)) {
    const nativeUts = usesNativeUtsRuntimeRead(ctx, session.organization_id);
    const cloudAgentSessionId = session.cloud_agent_session_id;
    const useUts = usesPersonalUtsRuntimeRead(ctx, session.organization_id);
    // Mint the control token before entering the Worker-error catch so local
    // resource-delegation refusals (401/403/503) propagate unchanged instead
    // of being translated to INTERNAL_SERVER_ERROR. A native UTS bearer reading an
    // organization session forwards itself as that control token, which rechecks the
    // organization binding, membership and SSO policy.
    const readRuntime = nativeUts
      ? () => readNativeUtsSession(ctx, cloudAgentSessionId)
      : useUts
        ? () => readPersonalUtsSession(ctx, cloudAgentSessionId, signal)
        : await prepareRuntimeSessionRead(ctx, session.organization_id, cloudAgentSessionId);
    throwIfCallerAborted(signal);
    try {
      const runtimeRead = readRuntime();
      runtimeState =
        signal === undefined || useUts
          ? await runtimeRead
          : await untilAborted(runtimeRead, signal);
    } catch (error) {
      throwIfCallerAborted(signal, error);
      if ((useUts || nativeUts) && error instanceof TRPCError) throw error;
      // Only swallow "not found" errors - these indicate legacy sessions
      // For transient errors (network, timeout, 5xx), re-throw so the client can retry
      if (isSessionNotFoundError(error)) {
        console.log(
          `Session ${session.session_id} not found in cloud-agent DO - treating as legacy session`
        );
        // runtimeState stays null
      } else if (isTransientRuntimeError(error)) {
        console.error(
          `Session runtime state temporarily unavailable for session ${session.session_id}:`,
          error instanceof Error ? error.message : error
        );
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session runtime state is temporarily unavailable',
          cause: error,
        });
      } else {
        console.error(
          `Failed to fetch runtime state for session ${session.session_id}:`,
          error instanceof Error ? error.message : error
        );
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch session runtime state',
          cause: error,
        });
      }
    }
  } else if (session.cloud_agent_session_id) {
    console.debug('Stored runtime identifier is unsupported; returning historical metadata');
  }

  return runtimeState;
}

type CliSessionMessagesPageSource = Pick<
  CliSessionV2,
  'organization_id' | 'cloud_agent_session_id' | 'cloud_agent_worktree_id' | 'parent_session_id'
>;

/** Poll cadence for a bounded server-side wait on an empty first page. */
export const SESSION_MESSAGES_WAIT_POLL_MS = 250;
/**
 * Part of the upstream deadline held back for the poll that follows a wait,
 * so the last check still fits inside the request's budget.
 */
const SESSION_MESSAGES_WAIT_READ_RESERVE_MS = 500;

function isPageWithoutPersistedMessagesForWait(history: KiloSdkMessageHistory | null): boolean {
  if (history === null) return true;
  return 'messages' in history && Array.isArray(history.messages) && history.messages.length === 0;
}

function mergeWaitPageResult(
  previous: SessionMessagesPageResult,
  next: SessionMessagesPageResult | null
): SessionMessagesPageResult | null {
  if (next === null) return null;
  if (next.sessionMetadata != null || previous.sessionMetadata == null) return next;
  return { ...next, sessionMetadata: previous.sessionMetadata };
}

function mergeWaitStreamState(
  previous: FirstPageStreamState,
  next: FirstPageStreamState
): FirstPageStreamState {
  return {
    watermarkEventId: next.watermarkEventId ?? previous.watermarkEventId,
    preparationAttempts:
      next.preparationAttempts.length > 0 ? next.preparationAttempts : previous.preparationAttempts,
  };
}

function waitForPollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Reads one bounded transcript page for an already-authorized session.
 * Parses the input through the procedure schema so continuation inputs keep
 * its defaults.
 */
export async function readCliSessionMessagesPageForSession(
  ctx: TRPCContext,
  session: CliSessionMessagesPageSource,
  rawInput: z.input<typeof getSessionMessagesPageInputSchema>,
  signal?: AbortSignal
) {
  const input = getSessionMessagesPageInputSchema.parse(rawInput);
  throwIfCallerAborted(signal);

  // The first page also carries what the stream would replay first: the
  // event-log watermark, so the transport can use `fromId` on its first
  // WebSocket connect instead of `replay=false`, and the preparation
  // attempts, so the transcript shows those rows before the stream does.
  // Cursor pages skip Cloud Agent. Legacy reads fall back to empty values;
  // opted-in UTS reads fail the request rather than falling back to legacy.
  const cloudAgentSessionId = !input.cursor ? session.cloud_agent_session_id : null;
  const readStreamState = (): Promise<FirstPageStreamState> =>
    cloudAgentSessionId
      ? readFirstPageStreamState(ctx, session.organization_id, cloudAgentSessionId)
      : Promise.resolve({ watermarkEventId: null, preparationAttempts: [] });
  const streamStatePromise = readStreamState();

  // One upstream deadline covers the credential mint and the transcript
  // fetch: a cold UTS mint spends the same budget as the fetch, and the two
  // serialized would each get a fresh one and break the live CLI's 15s
  // replay deadline. The stream-state read above is independent and starts
  // beside them, not after the mint. A mobile caller's procedure window may
  // already be partly spent; the read may not end after it.
  const fetchStartedAt = Date.now();
  const mobileReadBudgetMs = controlPlaneReadBudgetMs(ctx);
  const fetchDeadlineAt = Math.min(
    fetchStartedAt + CONTROL_PLANE_UPSTREAM_BUDGET_MS,
    mobileReadBudgetMs === null ? Number.POSITIVE_INFINITY : Date.now() + mobileReadBudgetMs
  );

  // One credential mint serves the initial read and every poll in an optional
  // server-side wait, so a waiting request never repeats the authorization
  // work it already paid for.
  let credentialPromise:
    | Promise<Awaited<ReturnType<typeof sessionIngestUserCredential>>>
    | undefined;
  const readPageOnce = async () => {
    if (credentialPromise === undefined) {
      credentialPromise = withinBudget(
        sessionIngestUserCredential(ctx, session.organization_id, 'read'),
        fetchDeadlineAt - Date.now(),
        'credential'
      );
    }
    const credentialWork = credentialPromise;
    const credential =
      signal === undefined ? await credentialWork : await untilAborted(credentialWork, signal);
    return await fetchSessionMessagesPage(input.session_id, credential, {
      limit: input.limit,
      ...(input.cursor !== undefined ? { before: input.cursor } : {}),
      ...(ctx.controlPlaneProgress && { progress: ctx.controlPlaneProgress }),
      budgetMs: Math.max(0, fetchDeadlineAt - Date.now()),
      ...(signal === undefined ? {} : { signal }),
    });
  };

  const pagePromise = (async () => {
    try {
      return await readPageOnce();
    } catch (error) {
      // A caller that gave up is not an upstream failure: answer its abort
      // as a filtered client error without logging a timeout or a defect.
      throwIfCallerAborted(signal, error);
      // A refusal from the credential helper already carries its own
      // stable code (UNAUTHORIZED, FORBIDDEN, SERVICE_UNAVAILABLE).
      if (error instanceof TRPCError) throw error;
      // Match the existing `getSessionMessages` error contract: surface a
      // stable code the client can map without inferring retry semantics
      // from the worker's text — a budget expiry or a worker 503 as the
      // retryable `SERVICE_UNAVAILABLE`, a worker 401 as `UNAUTHORIZED`,
      // anything else as `INTERNAL_SERVER_ERROR`.
      if (error instanceof ServiceFetchTimeoutError) {
        console.log(
          JSON.stringify({
            type: 'session_ingest_timeout',
            route: '/api/session/:sessionId/messages',
            stage: error.stage,
            budget: 'control_plane_upstream',
            durationMs: Date.now() - fetchStartedAt,
            outcome: 'timeout',
          })
        );
      } else if (error instanceof SessionIngestUnavailableError) {
        // The worker's 503 on this read is its documented retryable answer:
        // a cold UTS key set names a retry window and the app retries
        // instead of failing. One structured line per occurrence keeps the
        // count, with no user, session or input value. The class and the
        // server `beforeSend` keep the answer out of the error tracker; the
        // generic line below would carry the session id.
        console.log(
          JSON.stringify({
            type: 'session_ingest_unavailable',
            procedure: SESSION_MESSAGES_PAGE_PROCEDURE,
            endpoint: 'messagesPage',
            cause: SESSION_INGEST_UNAVAILABLE_ERROR_NAME,
            ...(error.retryAfterSeconds === null
              ? {}
              : { retryAfterSeconds: error.retryAfterSeconds }),
          })
        );
      } else {
        console.error(
          `Failed to fetch session messages page for session ${input.session_id}:`,
          error instanceof Error ? error.message : error
        );
      }
      throw sessionIngestTrpcError('Failed to fetch session messages page', error);
    } finally {
      if (ctx.controlPlaneProgress) ctx.controlPlaneProgress.pendingPhase = undefined;
    }
  })();

  const [initialResult, initialStreamState] = await Promise.all([pagePromise, streamStatePromise]);
  let result = initialResult;
  let streamState = initialStreamState;

  const requestedWaitMs = input.waitForContentMs ?? 0;
  if (result !== null && input.cursor === undefined && requestedWaitMs > 0) {
    const waitDeadlineAt = Math.min(
      Date.now() + Math.min(requestedWaitMs, GET_SESSION_MESSAGES_PAGE_MAX_WAIT_MS),
      fetchDeadlineAt - SESSION_MESSAGES_WAIT_READ_RESERVE_MS
    );
    const readWaitPage = async () => {
      try {
        return { kind: 'page' as const, result: await readPageOnce() };
      } catch (error) {
        throwIfCallerAborted(signal, error);
        return { kind: 'error' as const };
      } finally {
        if (ctx.controlPlaneProgress) ctx.controlPlaneProgress.pendingPhase = undefined;
      }
    };
    while (
      result !== null &&
      isPageWithoutPersistedMessagesForWait(result.history) &&
      streamState.watermarkEventId === null &&
      Date.now() < waitDeadlineAt
    ) {
      const delayMs = Math.min(SESSION_MESSAGES_WAIT_POLL_MS, waitDeadlineAt - Date.now());
      try {
        await waitForPollDelay(delayMs, signal);
      } catch (error) {
        throwIfCallerAborted(signal, error);
        throw error;
      }
      throwIfCallerAborted(signal);
      if (fetchDeadlineAt - Date.now() <= 0) break;
      const streamReadPromise = readStreamState().catch(() => streamState);
      const [pageRead, nextStreamState] = await Promise.all([readWaitPage(), streamReadPromise]);
      throwIfCallerAborted(signal);
      if (pageRead.kind === 'error') break;
      streamState = mergeWaitStreamState(streamState, nextStreamState);
      result = mergeWaitPageResult(result, pageRead.result);
    }
  }

  // The worker returns `null` only for sessions the user cannot read; the
  // router's own access check above already enforces this, so the only
  // remaining `null` is an unexpected worker state. Surface it as a
  // NOT_FOUND rather than letting the tRPC caller see `null` in the middle
  // of a valid access-checked path.
  if (result === null) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Session not found',
    });
  }

  // Project the session goal from the snapshot metadata so clients can
  // restore the fixed goal section on open and on reconnect. The raw
  // session metadata stays server-side; only the validated goal is
  // returned, so no private CLI metadata leaks to the client.
  const { sessionMetadata, ...pageResult } = result;
  const sessionGoal = projectSessionGoal(sessionMetadata);

  return {
    ...(session.cloud_agent_worktree_id
      ? projectGroupedSessionTranscript(
          pageResult,
          input.session_id,
          pageResult.history && 'messages' in pageResult.history
            ? pageResult.history.messages.map(message => message.info)
            : []
        )
      : pageResult),
    watermarkEventId: streamState.watermarkEventId,
    preparationAttempts: streamState.preparationAttempts,
    // The access check already read the row, so the page can answer the
    // session's parent without a second full-session query. Always
    // present: `null` means a root session, and a client that opens this
    // session has no further read to make.
    parentSessionId: session.parent_session_id,
    ...(sessionGoal === undefined ? {} : { sessionGoal }),
  };
}

const sessionActivityTime = sql<string>`coalesce(${cli_sessions_v2.last_activity_at}, ${cli_sessions_v2.created_at})`;

function sessionOrderColumn(orderBy: SessionSortBy): SQL<string> {
  if (orderBy === 'activity') return sessionActivityTime;
  if (orderBy === 'created_at') return sql<string>`${cli_sessions_v2.created_at}`;
  return sql<string>`${cli_sessions_v2.updated_at}`;
}

const WorkspaceListInputSchema = z.object({
  organizationId: z.uuid().nullable(),
  createdOnPlatform: createdOnPlatformFilter.optional(),
  gitUrl: gitUrlFilter.optional(),
  sortMode: workspaceOrderSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.number().int().min(0).optional(),
  search: z.string().max(WORKSPACE_LIST_SEARCH_MAX_LENGTH).optional(),
});

const WorkspaceSummariesInputSchema = WorktreeDetailsInputSchema.extend({
  includeAncestors: z.boolean().optional(),
  createdOnPlatform: WorkspaceListInputSchema.shape.createdOnPlatform,
  gitUrl: WorkspaceListInputSchema.shape.gitUrl,
  search: WorkspaceListInputSchema.shape.search,
});

const WorkspaceChatsInputSchema = WorktreeInputSchema.extend({
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z
    .object({
      createdAt: z.iso.datetime(),
      sessionId: z.string().min(1),
      tabOrderVersion: z
        .string()
        .regex(/^[a-f0-9]{32}$/)
        .optional(),
    })
    .describe(
      'Pass nextCursor unchanged. With tabState, tabOrderVersion is required. On CONFLICT, restart without a cursor.'
    )
    .optional(),
  tabState: z.enum(['open', 'closed']).optional(),
  sessionId: z.string().min(1).max(STORED_SESSION_ID_MAX_LENGTH).optional(),
  includeSessionId: z.string().min(1).max(STORED_SESSION_ID_MAX_LENGTH).optional(),
}).refine(({ tabState, cursor }) => !tabState || !cursor || cursor.tabOrderVersion !== undefined, {
  path: ['cursor', 'tabOrderVersion'],
  message: 'Tab pagination requires the tabOrderVersion from nextCursor',
});
const ListSessionsInputSchema = z.object({
  cursor: z.iso.datetime().optional(),
  limit: z.number().int().min(1).max(RECENT_DAYS_LIMIT).optional().default(PAGE_SIZE),
  orderBy: sessionSortBySchema.optional().default(DEFAULT_SESSION_SORT),
  includeChildren: z.boolean().optional().default(false),
  standaloneOnly: z.boolean().optional().default(false),
  sharedOnly: z.boolean().optional().default(false),
  createdOnPlatform: createdOnPlatformFilter.optional(),
  organizationId: z.uuid().nullable().optional(),
  worktreeId: cloudAgentWorktreeIdSchema.optional(),
  gitUrl: gitUrlFilter.optional(),
  updatedSince: z.iso.datetime().optional(),
  version: z.number().optional(),
  fetchReviewDecision: z.boolean().optional().default(false),
});

const SearchInputSchema = z.object({
  search_string: sessionSearchStringSchema,
  limit: z.number().int().min(1).max(SESSION_SEARCH_MAX_LIMIT).optional().default(PAGE_SIZE),
  offset: sessionSearchOffsetSchema,
  /**
   * Row offset for `useInfiniteQuery`. The tRPC TanStack integration injects
   * the page param under `cursor` and no other key, so offset paging has to
   * name it that. Takes precedence over `offset` when both arrive.
   */
  cursor: z.number().int().min(0).max(MAX_SEARCH_OFFSET).optional(),
  orderBy: sessionSortBySchema.optional().default(DEFAULT_SESSION_SORT),
  createdOnPlatform: createdOnPlatformFilter.optional(),
  organizationId: z.uuid().nullable().optional(),
  worktreeId: cloudAgentWorktreeIdSchema.optional(),
  includeChildren: z.boolean().optional().default(false),
  sharedOnly: z.boolean().optional().default(false),
  gitUrl: gitUrlFilter.optional(),
});

const GetSessionInputSchema = z.object({
  session_id: sessionIdField,
});

const sessionLookupProcedure = baseProcedure.input(GetSessionInputSchema).use(async ({ next }) => {
  const result = await next();
  if (!result.ok) console.warn({ event: 'cli_session_lookup_failed', code: result.error.code });
  return result;
});

const GetByCloudAgentSessionIdInputSchema = z.object({
  cloud_agent_session_id: cloudAgentSessionIdField,
});

const DeleteSessionInputSchema = z.object({
  session_id: sessionIdField,
  operationKey: z.uuid().optional(),
});

const RenameSessionInputSchema = z.object({
  session_id: sessionIdField,
  title: sessionTitleSchema,
});

const UnshareSessionInputSchema = z.object({
  session_id: sessionIdField,
});
const ShareSessionInputSchema = UnshareSessionInputSchema.extend(sessionShareOptionsSchema.shape);

/**
 * A public share token is an opaque signed capability. It is only ever an
 * input to the worker read; the length bound keeps a garbage segment from
 * reaching the upstream request.
 */
const GetSharedSessionInputSchema = z.object({
  share_token: z.string().min(1).max(4096),
  /**
   * Cursor returned by a previous older-page read. The tRPC TanStack
   * integration supplies the page param under `cursor`, so pagination needs no
   * other key. Omitted keeps the full transcript answer.
   */
  cursor: z.string().min(1).max(4096).optional(),
  /** Page size; clamped by the client to 1..200, default 50 when paginating. */
  limit: z.number().int().optional(),
});

function addCreatedOnPlatformConditions(
  whereConditions: SQL[],
  createdOnPlatform: string | string[] | undefined
): void {
  const condition = createdOnPlatformCondition(
    cli_sessions_v2.created_on_platform,
    createdOnPlatform
  );
  if (condition) whereConditions.push(condition);
}

function addGitUrlConditions(whereConditions: SQL[], gitUrl: string | string[] | undefined): void {
  const condition = gitUrlCondition(cli_sessions_v2.git_url, gitUrl);
  if (condition) whereConditions.push(condition);
}

/**
 * The tenants a list or search reads, where `null` is the personal tenant. The SQL and hosted
 * (Session Sync) arms share this one answer, so neither can read a tenant the other refuses.
 */
async function resolveSessionTenants(
  ctx: CliSessionTenantContext,
  organizationId: string | null | undefined
): Promise<(string | null)[]> {
  const scopedOrganizationId =
    organizationId === undefined ? ctx.signedOrganizationId : organizationId;
  assertSignedOrganizationScope(ctx, scopedOrganizationId ?? undefined);
  // Personal-only UTS history grants never list sessions in any organization.
  if (isPersonalOnlyUtsBearer(ctx)) {
    if (organizationId !== undefined && organizationId !== null) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
    }
    return [null];
  }
  // The mobile app's personal grant lists an organization only when the input names it; an
  // omitted organization stays personal.
  if (isPersonalUtsBearer(ctx) && (organizationId === undefined || organizationId === null)) {
    return [null];
  }

  if (scopedOrganizationId === undefined) {
    // Staff included: a session in an organization the caller does not belong
    // to is listed only through an explicit `organizationId`, which the
    // organization access check admits. An organization whose SSO policy refuses
    // this credential is left out, as an explicit read of it would be.
    return [null, ...(await resolveAccessibleOrganizationIds(ctx))];
  }

  if (scopedOrganizationId === null) {
    return [null];
  }

  await resolveSidebarPrefetchOrganizationAccess(ctx, scopedOrganizationId, () =>
    ensureOrganizationAccess(personalUtsBearerSsoContext(ctx), scopedOrganizationId)
  );
  return [scopedOrganizationId];
}

/** Hosted sessions of every resolved tenant, or a failure when any tenant read fails. */
async function readTenantHostedSessionCandidates(
  userId: string,
  tenants: readonly (string | null)[],
  { search, signal }: { search?: string; signal?: AbortSignal } = {}
): Promise<{ ok: boolean; candidates: HostedSessionCandidate[] }> {
  throwIfCallerAborted(signal);
  const deadlineAt = Date.now() + HOSTED_CANDIDATES_READ_BUDGET_MS;
  const candidates = new Map<string, HostedSessionCandidate>();
  for (const organizationId of tenants) {
    throwIfCallerAborted(signal);
    const read = await readHostedSessionCandidates(db, {
      userId,
      organizationId,
      limit: SESSION_SYNC_LIST_MAX_LIMIT,
      deadlineAt,
      ...(search === undefined ? {} : { search }),
    });
    throwIfCallerAborted(signal);
    if (!read.ok) return read;
    for (const candidate of read.candidates) {
      candidates.set(candidate.summary.sessionID, candidate);
    }
  }
  return { ok: true, candidates: [...candidates.values()] };
}

/**
 * Hide never-ingested placeholder rows from list/search.
 *
 * POST /api/session creates bare placeholders (title/status/cost NULL,
 * created_on_platform default 'unknown') before any user turn. Metadata and
 * cost arrive later via ingest; if the client dies in that window the row
 * stays permanently unwritten.
 *
 * All four columns unwritten proves only that no metadata projection ever
 * succeeded and no metrics emission ever persisted a cost. It does not prove
 * the row has no content — content lives in the DO and R2 and commits
 * independently of the metadata projection.
 *
 * total_cost_microdollars is written by the alarm-driven metrics emission in
 * SessionIngestDO.emitSessionMetrics (best-effort: stays NULL when the metric
 * is non-finite or the UPDATE throws and is swallowed), not per flush — so
 * presence proves the session reached a metrics emission and must be shown;
 * absence proves nothing.
 *
 * Invariant: any row whose four list columns are all unwritten is hidden,
 * regardless of whether the DO holds content. The predicate is the definition
 * of what gets hidden; no Postgres-visible signal can do better on a
 * paginated list query.
 */
function addHideUningestedPlaceholderCondition(whereConditions: SQL[]): void {
  whereConditions.push(
    sql`(
      ${isNotNull(cli_sessions_v2.title)}
      OR ${isNotNull(cli_sessions_v2.status)}
      OR ${cli_sessions_v2.created_on_platform} != 'unknown'
      OR ${isNotNull(cli_sessions_v2.total_cost_microdollars)}
    )`
  );
}

function joinWithAnd(fragments: SQL[]): SQL {
  return sql.join(fragments, sql` AND `);
}

/**
 * The percent-encoded form of a search needle, for the arm that matches a
 * stored branch. A ref is stored percent-encoded while the row paints the
 * decoded branch, so the encoded needle finds the row a person reads.
 *
 * This is the inverse of the decoder that paints those rows
 * (`decodePercentEncodedSegments`), so every escape the decoder can undo is
 * found: a stored branch that escapes `&`, `;`, `+`, `$`, `,`, `=` or `@`
 * (`fix/a%26b` for `fix/a&b`) matches the text a person types, which
 * `encodeURI` misses because it leaves those characters literal. A plain
 * needle is unchanged, because none of those characters has an escape. `/`
 * stays literal, so the encoded needle keeps the segment boundaries the stored
 * ref has.
 */
function encodedBranchNeedle(needle: string): string {
  // Lowercase after encoding: `encodeURIComponent` writes hex digits in upper
  // case while the SQL compares against `lower(git_branch)`, so lowercasing
  // first would break the non-ASCII arm that the stored branch already matched.
  return encodePercentEncodedSegments(needle).toLowerCase();
}

/**
 * What a rename's best-effort CLI notification reports when it fails.
 *
 * A rate-limited credential is the expected answer on the caller path, where the tRPC
 * answer carries `Retry-After` and the Sentry filter drops it. Here the rename has already
 * been committed and the notification is skipped without a retry, so the same error must
 * not take that filter: it reports under its own type, with the credential's stage and
 * reason as tags and the original error as its cause.
 */
function renameNotifyFailure(error: unknown): {
  report: unknown;
  tags: Record<string, string>;
} {
  if (!isExpectedSessionIngestCredentialFailure(error)) return { report: error, tags: {} };
  const failure = error as SessionIngestCredentialUnavailableError;
  const skipped = new Error(
    'CLI rename notification was skipped: the Session Ingest credential was rate-limited',
    { cause: error }
  );
  skipped.name = 'SessionIngestRenameNotifySkippedError';
  return {
    report: skipped,
    tags: { credential_stage: failure.stage, credential_reason: failure.reason },
  };
}

/**
 * A hosted session in the row shape the message list already returns, so `projectAssociatedPr`
 * and every client stay unchanged. Columns the retired session row owned and Session Sync does not
 * carry are null: cost, the verified PR link and the public share id.
 */
function hostedSessionRow(candidate: HostedSessionCandidate) {
  const summary = candidate.summary;
  return {
    session_id: summary.sessionID,
    title: summary.title,
    cloud_agent_session_id: summary.cloudAgentSessionId,
    cloud_agent_worktree_id: candidate.worktreeId,
    parent_session_id: null,
    organization_id: summary.tenant.type === 'organization' ? summary.tenant.id : null,
    created_on_platform: summary.createdOnPlatform ?? 'unknown',
    git_url: candidate.gitUrl,
    git_branch: candidate.gitBranch,
    status: summary.status,
    status_updated_at:
      summary.statusUpdatedAt === null ? null : new Date(summary.statusUpdatedAt).toISOString(),
    created_at: new Date(summary.createdAt).toISOString(),
    updated_at: new Date(summary.updatedAt).toISOString(),
    last_activity_at: new Date(summary.lastActivityAt).toISOString(),
    version: CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2,
    latest_run_status: candidate.run?.latestRunStatus ?? null,
    latest_run_failure_kind: candidate.run?.latestRunFailureKind ?? null,
    latest_run_terminal_at: candidate.run?.latestRunTerminalAt ?? null,
    pr_url: candidate.pr?.prUrl ?? null,
    pr_number: candidate.pr?.prNumber ?? null,
    pr_state: candidate.pr?.prState ?? null,
    pr_title: candidate.pr?.prTitle ?? null,
    pr_head_sha: candidate.pr?.prHeadSha ?? null,
    pr_observations: candidate.pr?.prObservations ?? null,
    pr_last_synced_at: candidate.pr?.prLastSyncedAt ?? null,
    pr_review_decision: candidate.pr?.prReviewDecision ?? null,
    review_decision_pending: candidate.pr?.reviewDecisionPending ?? null,
    pr_base_ref: candidate.pr?.prBaseRef ?? null,
    stack_number: candidate.pr?.stackNumber ?? null,
    stack_position: candidate.pr?.stackPosition ?? null,
    stack_size: candidate.pr?.stackSize ?? null,
    pr_from_workspace: candidate.pr !== null,
    session_pr_platform: null,
    session_pr_url: null,
    session_pr_number: null,
    session_pr_head_ref: null,
    session_pr_head_sha: null,
    session_pr_verified_at: null,
    total_cost_microdollars: null as number | null,
  };
}

function hostedOrderValue(candidate: HostedSessionCandidate, orderBy: SessionSortBy): string {
  const summary = candidate.summary;
  if (orderBy === 'created_at') return new Date(summary.createdAt).toISOString();
  if (orderBy === 'updated_at') return new Date(summary.updatedAt).toISOString();
  return new Date(summary.lastActivityAt).toISOString();
}

function rowOrderValue(
  row: { created_at: string; updated_at: string; last_activity_at: string | null },
  orderBy: SessionSortBy
): string {
  const value =
    orderBy === 'created_at'
      ? row.created_at
      : orderBy === 'updated_at'
        ? row.updated_at
        : (row.last_activity_at ?? row.created_at);
  // PostgreSQL hands back its own timestamp text; the procedure contract is ISO 8601.
  return new Date(value).toISOString();
}

type ScopedActivitySession = WorktreeDetail['sessions'][number];

/**
 * The status of one manifest chat. A summary that reports a status is Session Sync's lifecycle
 * and wins, matching the sidebar read model so the two cannot disagree. A chat the manifest names
 * before Session Sync adopts it (a PostgreSQL-only backfill, or a pending precreate) has a summary
 * without a status, or no summary at all; its scoped legacy row still carries the dual-written
 * pair, so that row stands in.
 */
function manifestChatStatus(
  summary:
    | { status: string | null; statusUpdatedAt: number | null; cloudAgentSessionId: string | null }
    | undefined,
  legacy: ScopedActivitySession | undefined
): Pick<ScopedActivitySession, 'sessionStatus' | 'sessionStatusUpdatedAt'> {
  if (summary !== undefined && summary.status !== null) {
    return {
      sessionStatus: summary.status,
      sessionStatusUpdatedAt:
        summary.statusUpdatedAt === null ? null : new Date(summary.statusUpdatedAt).toISOString(),
    };
  }
  return {
    sessionStatus: legacy?.sessionStatus ?? null,
    sessionStatusUpdatedAt: legacy?.sessionStatusUpdatedAt ?? null,
  };
}

const REFRESH_ASSOCIATED_PR_BATCH_LIMIT = 20;
const REFRESH_ASSOCIATED_PR_BATCH_CONCURRENCY = 4;

export type AssociatedPrRefreshRow = AssociatedPrRow & {
  session: CliSessionV2;
  cache_updated_at: string | null;
  cache_git_url?: string | null;
  cache_git_branch?: string | null;
};

type AssociatedPrCacheRow = AssociatedPrRow & {
  updated_at: string;
  owned_by_organization_id?: string | null;
  owned_by_user_id?: string | null;
};

type RefreshAssociatedPullRequestDeps = {
  getIntegration: (
    session: Pick<CliSessionV2, 'organization_id'>
  ) => Promise<Awaited<ReturnType<typeof getIntegrationForOwner>>>;
  loadFallbackCache: (
    cacheIdentity: SQL,
    identityKey: string
  ) => Promise<AssociatedPrCacheRow | null>;
};

export type RefreshAssociatedPullRequestResult = {
  associatedPr: ReturnType<typeof formatAssociatedPr> | null;
};

function associatedPrCacheIdentityKey(
  gitUrl: string,
  prNumber: number,
  organizationId: string | null | undefined,
  userId: string
): string {
  return `${normalizeGitUrl(gitUrl)}\u0000${prNumber}\u0000${
    organizationId ? `org:${organizationId}` : `user:${userId}`
  }`;
}

function associatedPrCacheIdentity(
  session: Pick<CliSessionV2, 'organization_id'>,
  userId: string,
  gitUrl: string,
  prNumber: number
): SQL {
  return and(
    eq(github_branch_pull_requests.git_url, normalizeGitUrl(gitUrl)),
    eq(github_branch_pull_requests.pr_number, prNumber),
    session.organization_id
      ? and(
          eq(github_branch_pull_requests.owned_by_organization_id, session.organization_id),
          isNull(github_branch_pull_requests.owned_by_user_id)
        )
      : and(
          eq(github_branch_pull_requests.owned_by_user_id, userId),
          isNull(github_branch_pull_requests.owned_by_organization_id)
        )
  ) as SQL;
}

function batchRefreshError(error: unknown): { code: string; message: string } {
  if (error instanceof TRPCError) return { code: error.code, message: error.message };
  return { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to refresh associated pull request' };
}

async function revokeSessionPrLinkVerification(sessionId: string, userId: string) {
  await db
    .update(cli_sessions_v2)
    .set({ pr_link_verified_at: null })
    .where(
      and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId))
    );
}

export async function refreshAssociatedPullRequestForSession(
  ownerUserId: string,
  row: AssociatedPrRefreshRow,
  sessionId: string,
  deps: RefreshAssociatedPullRequestDeps = {
    getIntegration: session =>
      session.organization_id
        ? getIntegrationForOwner({ type: 'org', id: session.organization_id }, PLATFORM.GITHUB)
        : getIntegrationForOwner({ type: 'user', id: ownerUserId }, PLATFORM.GITHUB),
    loadFallbackCache: async cacheIdentity => {
      const [existingCache] = await db
        .select()
        .from(github_branch_pull_requests)
        .where(cacheIdentity)
        .limit(1);
      return existingCache ?? null;
    },
  }
): Promise<RefreshAssociatedPullRequestResult> {
  const { session } = row;

  const sessionPr: SessionPrFields = {
    platform: session.platform,
    pr_url: session.pr_url,
    pr_number: session.pr_number,
    updated_at: session.updated_at,
    git_url: session.git_url,
    pr_link_verified_at: session.pr_link_verified_at,
  };

  let cacheRow: AssociatedPrRow = {
    pr_url: row.pr_url,
    pr_number: row.pr_number,
    pr_state: row.pr_state,
    pr_title: row.pr_title,
    pr_head_sha: row.pr_head_sha,
    pr_observations: row.pr_observations,
    pr_last_synced_at: row.pr_last_synced_at,
    pr_review_decision: row.pr_review_decision,
    review_decision_pending: row.review_decision_pending,
    pr_base_ref: row.pr_base_ref,
    stack_number: row.stack_number,
    stack_position: row.stack_position,
    stack_size: row.stack_size,
    pr_from_workspace: row.pr_from_workspace,
  };
  let cacheUpdatedAt = row.cache_updated_at;

  // The PR of the session's Cloud Agent workspace (a PR on the branch the
  // workspace has checked out) is refreshed by number. It needs no link of
  // the session's own, so the session link is neither verified nor revoked.
  const fromWorkspace = row.pr_from_workspace === true && row.pr_url !== null;

  // Non-GitHub sessions never call GitHub. A verified link (if any) comes
  // from the cache; an unverified one shows nothing.
  if (session.platform !== 'github' && !fromWorkspace) {
    return { associatedPr: formatAssociatedPr(sessionPr, cacheRow) };
  }

  const sessionPrUrl = fromWorkspace ? row.pr_url : session.pr_url;
  const parsed = sessionPrUrl ? parseGitHubPrUrl(sessionPrUrl) : null;
  const gitUrl = fromWorkspace ? row.cache_git_url : session.git_url;
  const branch = fromWorkspace ? row.cache_git_branch : session.git_branch;

  // No candidate without a stored link, a parseable PR URL, and the repo +
  // branch identity the evidence contract requires.
  if (!sessionPrUrl || !parsed || gitUrl == null || branch == null) {
    return { associatedPr: formatAssociatedPr(sessionPr, cacheRow) };
  }

  // The stored link itself must name the session's repository. A link that
  // names another repo is rejected without a GitHub call and its stale
  // verification is revoked.
  if (!fromWorkspace && !pullRequestUrlMatchesRepo(sessionPrUrl, gitUrl)) {
    if (session.pr_link_verified_at !== null) {
      await revokeSessionPrLinkVerification(sessionId, ownerUserId);
    }
    return { associatedPr: null };
  }

  // A number outside PostgreSQL `integer` or disagreeing with the stored
  // session link cannot be queried against `pr_number`. A non-workspace
  // session link that cannot be trusted is revoked and hidden.
  if (
    !isValidPostgresPrNumber(parsed.number) ||
    (!fromWorkspace && !sessionPrNumberMatchesParsed(session, parsed.number))
  ) {
    if (fromWorkspace) return { associatedPr: formatAssociatedPr(sessionPr, cacheRow) };
    if (session.pr_link_verified_at !== null) {
      await revokeSessionPrLinkVerification(sessionId, ownerUserId);
    }
    return { associatedPr: null };
  }

  const cacheIdentity = associatedPrCacheIdentity(session, ownerUserId, gitUrl, parsed.number);
  // An unverified session is excluded from the join even if another session cached this PR.
  if (cacheUpdatedAt === null) {
    const existingCache = await deps.loadFallbackCache(
      cacheIdentity,
      associatedPrCacheIdentityKey(gitUrl, parsed.number, session.organization_id, ownerUserId)
    );
    if (existingCache) {
      cacheRow = existingCache;
      cacheUpdatedAt = existingCache.updated_at;
    }
  }

  // Throttle: skip the fetch only when the session's link is already
  // verified and the matching cache row was synced recently.
  if (
    (fromWorkspace || session.pr_link_verified_at !== null) &&
    cacheRow.pr_url !== null &&
    samePullRequest(sessionPrUrl, cacheRow.pr_url) &&
    cacheRow.pr_last_synced_at !== null
  ) {
    const lastSyncedMs = Date.parse(cacheRow.pr_last_synced_at);
    if (Number.isFinite(lastSyncedMs) && Date.now() - lastSyncedMs < REFRESH_THROTTLE_MS) {
      return { associatedPr: formatAssociatedPr(sessionPr, cacheRow) };
    }
  }

  // Resolve the GitHub installation for this session's owner.
  const integration = await deps.getIntegration(session);

  if (!integration?.platform_installation_id) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'No GitHub integration configured for this session',
      cause: failureCause(failureReason.no_integration),
    });
  }

  const installationId = Number(integration.platform_installation_id);
  if (!Number.isFinite(installationId)) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'GitHub installation ID is malformed',
      cause: failureCause(failureReason.malformed_installation),
    });
  }
  const appType = integration.github_app_type ?? 'standard';
  const refreshBudget = await claimPrRefresh({
    appType,
    installationId: String(installationId),
    owner: session.organization_id
      ? { type: 'org', id: session.organization_id }
      : { type: 'user', id: ownerUserId },
    repo: `${parsed.owner}/${parsed.repo}`,
    number: parsed.number,
  });
  if (!refreshBudget.allowed) {
    throw new TRPCError({
      code: refreshBudget.reason === 'unavailable' ? 'SERVICE_UNAVAILABLE' : 'TOO_MANY_REQUESTS',
      message:
        refreshBudget.reason === 'unavailable'
          ? 'PR refresh is temporarily unavailable. Cached PR data is unchanged.'
          : refreshBudget.reason === 'rate_limited'
            ? `GitHub rate limit reached; try again after ${refreshBudget.retryAt.toISOString()}`
            : `PR refresh was already attempted; try again after ${refreshBudget.retryAt.toISOString()}`,
      cause: failureCause(refreshBudget.reason, refreshBudget.retryAt.toISOString()),
    });
  }
  const signal = AbortSignal.timeout(45_000);

  // Fetch the PR by number from the stored link. When the session reported
  // a head SHA that may not be the current PR head, also fetch the PR's
  // commits so the SHA can be matched against them.
  let fetched;
  try {
    fetched = await fetchPullRequestByNumber({
      installationId,
      owner: parsed.owner,
      repo: parsed.repo,
      number: parsed.number,
      appType,
      includeCommits: !fromWorkspace && session.pr_head_sha != null,
      expectedHeadSha: fromWorkspace ? null : session.pr_head_sha,
      signal,
    });
  } catch (error) {
    const rateLimit = toGitHubRateLimitError(error);
    if (rateLimit) {
      await deferPrRefresh({
        appType,
        installationId: String(installationId),
        resetAt: rateLimit.resetAt,
      });
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: `GitHub rate limit reached; try again after ${rateLimit.resetAt.toISOString()}`,
        cause: failureCause(failureReason.rate_limited, rateLimit.resetAt.toISOString()),
      });
    }
    if (isGitHubIpAllowListDenial(error)) {
      logExceptInTest(
        JSON.stringify({
          event: 'github.pr_refresh_denied',
          reason: GITHUB_IP_ALLOW_LIST_ERROR,
        })
      );
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'The GitHub organization IP allow list blocks Kilo from refreshing this pull request. Ask a GitHub organization administrator to review the allow list.',
      });
    }
    captureException(error, {
      tags: {
        source: 'cli-sessions-v2-router',
        endpoint: 'refreshAssociatedPullRequest',
      },
      extra: { sessionId, owner: parsed.owner, repo: parsed.repo, number: parsed.number },
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to fetch pull request from GitHub',
      cause: failureCause(failureReason.fetch_failed),
    });
  }

  // Hard evidence: the link is accepted only when GitHub agrees it is this
  // session's PR. A wrong link is worse than no link.
  const verification = !fetched
    ? ({ verified: false } as const)
    : fromWorkspace
      ? {
          verified:
            fetched.headRef === branch &&
            !!fetched.baseRepoFullName &&
            fetched.baseRepoFullName.toLowerCase() ===
              (fetched.headRepoFullName ?? '').toLowerCase(),
        }
      : verifySessionPullRequestLink({
          sessionRepo: { gitUrl, gitBranch: branch },
          link: {
            prUrl: sessionPrUrl,
            prNumber: session.pr_number,
            headRef: session.pr_head_ref,
            headSha: session.pr_head_sha,
          },
          pullRequest: {
            number: fetched.number,
            baseRepoFullName: fetched.baseRepoFullName,
            headRepoFullName: fetched.headRepoFullName,
            headRef: fetched.headRef,
            headSha: fetched.headSha,
            commitShas: fetched.commitShas,
          },
        });

  if (!verification.verified || !fetched) {
    // Revoke any stale verification; show nothing rather than a guess.
    if (!fromWorkspace && session.pr_link_verified_at !== null) {
      await revokeSessionPrLinkVerification(sessionId, ownerUserId);
    }
    return { associatedPr: null };
  }

  const previousObservations = prObservationsSchema.safeParse(cacheRow.pr_observations);
  let observations = previousObservations.success
    ? previousObservations.data
    : createEmptyPrObservations();
  let reviewDecision: ReviewDecision | null = null;
  let reviewDecisionFetched = false;
  try {
    ({ observations, reviewDecision, reviewDecisionFetched } = await fetchPullRequestObservations({
      installationId: String(installationId),
      integrationId: integration.id,
      owner: parsed.owner,
      repo: parsed.repo,
      number: fetched.number,
      appType,
      pullRequest: fetched,
      existing: cacheRow.pr_observations,
      signal,
    }));
  } catch (error) {
    const rateLimit = toGitHubRateLimitError(error);
    if (rateLimit) {
      await deferPrRefresh({
        appType,
        installationId: String(installationId),
        resetAt: rateLimit.resetAt,
      });
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: `GitHub rate limit reached; try again after ${rateLimit.resetAt.toISOString()}`,
        cause: failureCause(failureReason.rate_limited, rateLimit.resetAt.toISOString()),
      });
    }
    observations = {
      ...observations,
      checksComplete: false,
      threadsComplete: false,
      mergeability: undefined,
      unavailable: ['checks', 'statuses', 'reviews'],
    };
    captureException(error, {
      tags: { source: 'cli-sessions-v2-router', endpoint: 'refreshPullRequestObservations' },
      extra: { sessionId },
    });
  }

  // On conflict: only overwrite pr_review_decision when the fetch
  // succeeded. A transient GraphQL failure must not erase an existing
  // approved/changes_requested badge.
  const prReviewDecisionConflictSet = reviewDecisionFetched
    ? sql`excluded.pr_review_decision`
    : github_branch_pull_requests.pr_review_decision;

  const normalizedGitUrl = normalizeGitUrl(gitUrl);

  const ownerValues = session.organization_id
    ? {
        owned_by_organization_id: session.organization_id,
        owned_by_user_id: null,
      }
    : { owned_by_organization_id: null, owned_by_user_id: ownerUserId };

  // Cache keyed by PR identity (git_url, pr_number, owner), never by branch.
  const conflictTarget = session.organization_id
    ? [
        github_branch_pull_requests.git_url,
        github_branch_pull_requests.pr_number,
        github_branch_pull_requests.owned_by_organization_id,
      ]
    : [
        github_branch_pull_requests.git_url,
        github_branch_pull_requests.pr_number,
        github_branch_pull_requests.owned_by_user_id,
      ];

  const conflictTargetWhere = sql`${github_branch_pull_requests.pr_number} IS NOT NULL`;

  // A fresh refresh observes the live GitHub stack at the PR's GitHub
  // `updated_at`, so its watermark orders against webhook deliveries on the
  // same clock and cannot beat a stack change that happened after the fetch.
  const stackObservedAt = normalizeStackObservedAt(fetched.updatedAt);
  const stack = normalizeStackMetadata(
    {
      number: fetched.stackNumber,
      position: fetched.stackPosition,
      size: fetched.stackSize,
    },
    fetched.number
  );
  const stackConflictSet = buildStackCacheConflictSet({
    stack,
    observedAt: stackObservedAt,
    incoming: {
      number: sql`excluded.stack_number`,
      position: sql`excluded.stack_position`,
      size: sql`excluded.stack_size`,
      baseRef: sql`excluded.pr_base_ref`,
      observations: sql`excluded.pr_observations`,
    },
  });

  const [persisted] = await db
    .insert(github_branch_pull_requests)
    .values({
      git_url: normalizedGitUrl,
      git_branch: branch,
      ...ownerValues,
      pr_url: fetched.htmlUrl,
      pr_number: fetched.number,
      pr_state: fetched.state,
      pr_title: fetched.title,
      pr_head_sha: fetched.headSha,
      pr_observations: attachStackObservedAt(observations, stackObservedAt),
      pr_review_decision: reviewDecision,
      review_decision_pending: !reviewDecisionFetched,
      review_decision_fetching_at: null,
      pr_last_synced_at: sql`now()`,
      pr_base_ref: fetched.baseRef ?? null,
      stack_number: stack.number,
      stack_position: stack.position,
      stack_size: stack.size,
    })
    .onConflictDoUpdate({
      target: conflictTarget,
      targetWhere: conflictTargetWhere,
      // Do not overwrite a webhook or observation accepted during the GitHub reads.
      setWhere:
        cacheUpdatedAt === null
          ? sql`false`
          : eq(github_branch_pull_requests.updated_at, cacheUpdatedAt),
      set: {
        pr_url: sql`excluded.pr_url`,
        pr_number: sql`excluded.pr_number`,
        pr_state: sql`excluded.pr_state`,
        pr_title: sql`excluded.pr_title`,
        pr_head_sha: sql`excluded.pr_head_sha`,
        pr_observations: stackConflictSet.pr_observations,
        pr_review_decision: prReviewDecisionConflictSet,
        review_decision_pending: reviewDecisionFetched
          ? false
          : github_branch_pull_requests.review_decision_pending,
        review_decision_fetching_at: reviewDecisionFetched
          ? null
          : github_branch_pull_requests.review_decision_fetching_at,
        pr_last_synced_at: sql`now()`,
        updated_at: sql`now()`,
        pr_base_ref: stackConflictSet.pr_base_ref,
        stack_number: stackConflictSet.stack_number,
        stack_position: stackConflictSet.stack_position,
        stack_size: stackConflictSet.stack_size,
      },
    })
    .returning({
      pr_url: github_branch_pull_requests.pr_url,
      pr_number: github_branch_pull_requests.pr_number,
      pr_state: github_branch_pull_requests.pr_state,
      pr_title: github_branch_pull_requests.pr_title,
      pr_head_sha: github_branch_pull_requests.pr_head_sha,
      pr_observations: github_branch_pull_requests.pr_observations,
      pr_last_synced_at: github_branch_pull_requests.pr_last_synced_at,
      pr_review_decision: github_branch_pull_requests.pr_review_decision,
      review_decision_pending: github_branch_pull_requests.review_decision_pending,
      pr_base_ref: github_branch_pull_requests.pr_base_ref,
      stack_number: github_branch_pull_requests.stack_number,
      stack_position: github_branch_pull_requests.stack_position,
      stack_size: github_branch_pull_requests.stack_size,
    });

  // The link passed verification; record it so the read path can show it.
  if (!fromWorkspace)
    await db
      .update(cli_sessions_v2)
      .set({ pr_link_verified_at: sql`now()` })
      .where(
        and(
          eq(cli_sessions_v2.session_id, sessionId),
          eq(cli_sessions_v2.kilo_user_id, ownerUserId),
          eq(cli_sessions_v2.pr_url, sessionPrUrl),
          eq(cli_sessions_v2.git_url, gitUrl),
          sql`${cli_sessions_v2.pr_head_sha} IS NOT DISTINCT FROM ${session.pr_head_sha}`,
          sql`${cli_sessions_v2.pr_head_ref} IS NOT DISTINCT FROM ${session.pr_head_ref}`,
          sql`${cli_sessions_v2.git_branch} IS NOT DISTINCT FROM ${session.git_branch}`
        )
      );

  const verifiedSessionPr: SessionPrFields = {
    ...sessionPr,
    pr_link_verified_at: new Date().toISOString(),
  };
  const winningCache =
    persisted ??
    (await db.select().from(github_branch_pull_requests).where(cacheIdentity).limit(1))[0];
  return {
    associatedPr: formatAssociatedPr(verifiedSessionPr, {
      ...(winningCache ?? cacheRow),
      pr_from_workspace: fromWorkspace,
    }),
  };
}

async function loadBatchFallbackCaches(
  ctx: TRPCContext,
  rows: readonly AssociatedPrRefreshRow[]
): Promise<Map<string, AssociatedPrCacheRow>> {
  const identities = new Map<string, SQL>();
  for (const row of rows) {
    if (row.cache_updated_at !== null) continue;
    const session = row.session;
    if (session.platform !== 'github') continue;
    if (!session.pr_url || session.git_url == null || session.git_branch == null) continue;
    const parsed = parseGitHubPrUrl(session.pr_url);
    if (!parsed || !isValidPostgresPrNumber(parsed.number)) continue;
    if (!sessionPrNumberMatchesParsed(session, parsed.number)) continue;
    if (!pullRequestUrlMatchesRepo(session.pr_url, session.git_url)) continue;
    const key = associatedPrCacheIdentityKey(
      session.git_url,
      parsed.number,
      session.organization_id,
      ctx.user.id
    );
    if (!identities.has(key)) {
      identities.set(
        key,
        associatedPrCacheIdentity(session, ctx.user.id, session.git_url, parsed.number)
      );
    }
  }
  if (identities.size === 0) return new Map();
  const predicates = [...identities.values()];
  const cacheRows = await db
    .select()
    .from(github_branch_pull_requests)
    .where(predicates.length === 1 ? predicates[0] : or(...predicates))
    .limit(predicates.length);
  const rowsByKey = new Map<string, AssociatedPrCacheRow>();
  for (const cacheRow of cacheRows) {
    const key = associatedPrCacheIdentityKey(
      cacheRow.git_url,
      cacheRow.pr_number ?? -1,
      cacheRow.owned_by_organization_id ?? null,
      cacheRow.owned_by_user_id ?? ctx.user.id
    );
    rowsByKey.set(key, cacheRow as AssociatedPrCacheRow);
  }
  return rowsByKey;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * The columns the resume redirect needs: session identity, ownership and the
 * tenant scope. Kept narrow so the resume path does not pay for a full session
 * row or the latest-run subqueries.
 */
export const resumeTargetSessionFields = {
  session_id: cli_sessions_v2.session_id,
  kilo_user_id: cli_sessions_v2.kilo_user_id,
  organization_id: cli_sessions_v2.organization_id,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
} as const;

/**
 * The columns the live session-preview poll needs: identity and tenant scope for
 * authorization plus the five fields the preview renders. Kept narrow so the
 * poll never projects the full session row or its latest-run subqueries.
 */
export const previewStatusSessionFields = {
  session_id: cli_sessions_v2.session_id,
  kilo_user_id: cli_sessions_v2.kilo_user_id,
  organization_id: cli_sessions_v2.organization_id,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
  status: cli_sessions_v2.status,
  status_updated_at: cli_sessions_v2.status_updated_at,
  last_activity_at: cli_sessions_v2.last_activity_at,
  updated_at: cli_sessions_v2.updated_at,
  total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
} as const;

export function buildPreviewStatus(session: {
  status: string | null;
  status_updated_at: string | null;
  last_activity_at: string | null;
  updated_at: string;
  total_cost_microdollars: number | null;
}) {
  return {
    status: session.status,
    status_updated_at: session.status_updated_at,
    last_activity_at: session.last_activity_at,
    updated_at: session.updated_at,
    total_cost_microdollars: session.total_cost_microdollars,
  };
}

/**
 * The columns the share-identity read needs: identity and tenant scope for
 * authorization plus the public share id. Kept narrow so the share section
 * never projects the full session row or its latest-run subqueries.
 */
export const shareIdentitySessionFields = {
  session_id: cli_sessions_v2.session_id,
  kilo_user_id: cli_sessions_v2.kilo_user_id,
  organization_id: cli_sessions_v2.organization_id,
  cloud_agent_session_id: cli_sessions_v2.cloud_agent_session_id,
  public_id: cli_sessions_v2.public_id,
} as const;

export function buildShareIdentity(session: { public_id: string | null }) {
  return { public_id: session.public_id };
}

export function buildResumeTarget(session: { session_id: string; organization_id: string | null }) {
  return { session_id: session.session_id, organization_id: session.organization_id };
}

/**
 * Router for cli_sessions_v2 table operations.
 * Used by cloud-agent-next for session storage and retrieval.
 *
 * Note: Records in this table are created by the cloud-agent-next worker.
 * This router only queries the data.
 */
export const cliSessionsV2Router = createTRPCRouter({
  ...workspaceTabProcedures,
  getPrWatchOptions: baseProcedure
    .input(watchPrQuerySchema)
    .query(({ ctx, input }) => getPrWatchOptions(ctx, input)),
  enableWatchPr: baseProcedure
    .input(watchPrEnableSchema)
    .mutation(({ ctx, input }) => enableWatchPr(ctx, input)),
  getWatchPr: baseProcedure
    .input(watchPrQuerySchema)
    .query(({ ctx, input }) => getWatchPr(ctx, input)),
  pauseWatchPr: baseProcedure
    .input(watchPrMutationSchema)
    .mutation(({ ctx, input }) => changeWatchPr(ctx, input, 'pause')),
  resumeWatchPr: baseProcedure
    .input(watchPrMutationSchema)
    .mutation(({ ctx, input }) => changeWatchPr(ctx, input, 'resume')),
  stopWatchPr: baseProcedure
    .input(watchPrMutationSchema)
    .mutation(({ ctx, input }) => changeWatchPr(ctx, input, 'stop')),
  recheckWatchPr: baseProcedure
    .input(watchPrMutationSchema)
    .mutation(({ ctx, input }) => recheckWatchPr(ctx, input)),
  worktreeDetails: baseProcedure.input(WorktreeDetailsInputSchema).query(async ({ ctx, input }) => {
    await assertWorktreeSignedScopeAndSso(ctx, input.organizationId);
    const worktrees: Record<string, WorktreeDetail> = {};
    if (input.worktreeIds.length === 0) {
      return { worktrees };
    }

    const scopeCondition = and(
      eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
      input.organizationId === null
        ? isNull(cli_sessions_v2.organization_id)
        : eq(cli_sessions_v2.organization_id, input.organizationId),
      worktreeMembershipCondition(ctx.user.id, input.organizationId),
      inArray(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeIds),
      isNull(cli_sessions_v2.parent_session_id),
      or(
        isNull(cloud_agent_worktrees.worktree_id),
        and(
          eq(cloud_agent_worktrees.kilo_user_id, ctx.user.id),
          sql`${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${cli_sessions_v2.organization_id}`
        )
      ),
      isNull(cloud_agent_worktrees.deletion_started_at),
      isNull(cloud_agent_worktrees.deletion_completed_at)
    );
    const metadataJoin = eq(
      cloud_agent_worktrees.worktree_id,
      cli_sessions_v2.cloud_agent_worktree_id
    );
    const sessionAssociatedPr =
      input.organizationId === null
        ? joinedUserSessionAssociatedPr
        : joinedOrganizationSessionAssociatedPr;

    const [firstSessions, prRows, activityRows] = await Promise.all([
      db
        .selectDistinctOn([cli_sessions_v2.cloud_agent_worktree_id], {
          worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
          title: cli_sessions_v2.title,
          gitBranch: cli_sessions_v2.git_branch,
          sessionCreatedAt: cli_sessions_v2.created_at,
          name: cloud_agent_worktrees.name,
          folderId: cloud_agent_worktrees.folder_id,
          sidebarPosition: cloud_agent_worktrees.sidebar_position,
          parentWorktreeId: cloud_agent_worktrees.parent_worktree_id,
          baseBranch: cloud_agent_worktrees.base_branch,
          baseSha: cloud_agent_worktrees.base_sha,
          worktreeCreatedAt: cloud_agent_worktrees.created_at,
        })
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, metadataJoin)
        .where(scopeCondition)
        .orderBy(
          asc(cli_sessions_v2.cloud_agent_worktree_id),
          asc(cli_sessions_v2.created_at),
          asc(cli_sessions_v2.session_id)
        ),
      db
        .selectDistinctOn(
          [cli_sessions_v2.cloud_agent_worktree_id],
          sessionFieldsWithPr(sessionAssociatedPr)
        )
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
        .leftJoinLateral(sessionAssociatedPr, sql`true`)
        .where(
          and(
            scopeCondition,
            or(
              isNotNull(sessionAssociatedPr.pr_number),
              and(isNotNull(cli_sessions_v2.pr_url), isNotNull(cli_sessions_v2.pr_link_verified_at))
            )
          )
        )
        .orderBy(
          asc(cli_sessions_v2.cloud_agent_worktree_id),
          sql`${sessionAssociatedPr.pr_from_workspace} DESC NULLS LAST`,
          desc(cli_sessions_v2.updated_at),
          asc(cli_sessions_v2.session_id)
        ),
      db
        .select({
          worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
          sessions: sql<WorktreeDetail['sessions']>`json_agg(json_build_object(
            'sessionId', ${cli_sessions_v2.session_id},
            'sessionStatus', ${cli_sessions_v2.status},
            'sessionStatusUpdatedAt', ${cli_sessions_v2.status_updated_at},
            'latest_run_status', ${latestRunFields.latest_run_status},
            'latest_run_failure_kind', ${latestRunFields.latest_run_failure_kind},
            'latest_run_terminal_at', ${latestRunFields.latest_run_terminal_at},
            'updatedAt', ${cli_sessions_v2.updated_at}
          ) ORDER BY ${cli_sessions_v2.session_id})`,
        })
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, metadataJoin)
        .where(scopeCondition)
        .groupBy(cli_sessions_v2.cloud_agent_worktree_id),
    ]);

    const activityByWorktree = new Map(
      activityRows.map(row => [
        row.worktreeId,
        row.sessions.map(session => ({
          ...session,
          updatedAt: new Date(session.updatedAt).toISOString(),
          latest_run_terminal_at: session.latest_run_terminal_at
            ? new Date(session.latest_run_terminal_at).toISOString()
            : null,
          sessionStatusUpdatedAt: session.sessionStatusUpdatedAt
            ? new Date(session.sessionStatusUpdatedAt).toISOString()
            : null,
        })),
      ])
    );
    const prSessions = new Map<string, NonNullable<WorktreeDetail['prSession']>>();
    for (const row of prRows) {
      const session = projectAssociatedPr(row);
      if (session.cloud_agent_worktree_id === null || session.associatedPr === null) {
        continue;
      }
      prSessions.set(session.cloud_agent_worktree_id, {
        ...session,
        created_at: new Date(session.created_at).toISOString(),
        updated_at: new Date(session.updated_at).toISOString(),
        status_updated_at: session.status_updated_at
          ? new Date(session.status_updated_at).toISOString()
          : null,
        associatedPr: {
          ...session.associatedPr,
          lastSyncedAt: new Date(session.associatedPr.lastSyncedAt).toISOString(),
        },
      });
    }

    for (const session of firstSessions) {
      if (session.worktreeId === null) {
        continue;
      }
      worktrees[session.worktreeId] = {
        name: session.name,
        defaultTitle:
          session.title?.trim() && !isDefaultSessionTitle(session.title) ? session.title : null,
        branch: session.gitBranch ?? prSessions.get(session.worktreeId)?.git_branch ?? null,
        folderId: session.folderId,
        sidebarPosition: session.sidebarPosition,
        parentWorktreeId: session.parentWorktreeId,
        baseBranch: session.baseBranch,
        baseSha: session.baseSha,
        createdAt: new Date(session.worktreeCreatedAt ?? session.sessionCreatedAt).toISOString(),
        sessions: activityByWorktree.get(session.worktreeId) ?? [],
        prSession: prSessions.get(session.worktreeId) ?? null,
      };
    }

    // A workspace whose chats exist only in the manifest still returns its detail. The manifest is
    // the membership authority and Session Sync supplies status; the legacy read above remains the
    // transition fallback for a workspace whose manifest is still empty.
    const registry = await readWorkspaceRegistryRows(
      db,
      { userId: ctx.user.id, organizationId: input.organizationId },
      input.worktreeIds
    );
    const manifestRows = registry.filter(row => row.manifest.length > 0);
    if (manifestRows.length > 0) {
      const summaries = await getHostedSessionSummaries(
        { userId: ctx.user.id, organizationId: input.organizationId },
        manifestRows.flatMap(row => row.manifest.map(entry => entry.sessionId))
      );
      if (!summaries.ok) {
        logHostedSummaryFallback('worktree_details', {
          userId: ctx.user.id,
          organizationId: input.organizationId,
        });
      } else {
        const summaryById = new Map(summaries.value.map(summary => [summary.sessionID, summary]));
        const runs = await readLatestSessionRuns(
          db,
          manifestRows.flatMap(row => row.manifest.map(entry => entry.cloudAgentSessionId))
        );
        for (const row of manifestRows) {
          const legacySessions = activityByWorktree.get(row.worktreeId) ?? [];
          const legacyById = new Map(legacySessions.map(session => [session.sessionId, session]));
          // Every manifest entry is a chat, whether or not Session Sync has adopted it yet: a
          // PG-only backfill puts a pre-manifest chat in the manifest with no summary. Its scoped
          // legacy row still carries the dual-written title, status and activity.
          const chats = row.manifest.map(entry => {
            const summary = summaryById.get(entry.sessionId);
            const legacy = legacyById.get(entry.sessionId);
            const run = runs.get(entry.cloudAgentSessionId);
            const status = manifestChatStatus(summary, legacy);
            return {
              sessionId: entry.sessionId,
              sessionStatus: status.sessionStatus,
              sessionStatusUpdatedAt: status.sessionStatusUpdatedAt,
              latest_run_status: run?.latestRunStatus ?? null,
              latest_run_failure_kind: run?.latestRunFailureKind ?? null,
              latest_run_terminal_at: run?.latestRunTerminalAt ?? null,
              updatedAt:
                summary === undefined
                  ? (legacy?.updatedAt ?? entry.createdAt)
                  : new Date(summary.updatedAt).toISOString(),
            };
          });
          // The workspace title is the earliest chat's title, as in the legacy read: a later chat
          // must not title the workspace when the first entry has no summary yet.
          const firstEntry = row.manifest[0];
          const firstSummary =
            firstEntry === undefined ? undefined : summaryById.get(firstEntry.sessionId);
          const manifestFirstTitle =
            firstSummary?.title?.trim() && !isDefaultSessionTitle(firstSummary.title)
              ? firstSummary.title
              : null;
          // A partially backfilled workspace keeps its pre-manifest chats: one new manifest entry
          // must not hide the older chats that still exist only in the retired root rows. The
          // manifest (and Session Sync) entry wins for a chat present in both sources, so only the
          // legacy rows of chats this projection did not emit are added.
          const projectedSessionIds = new Set(chats.map(chat => chat.sessionId));
          const extraLegacySessions = legacySessions.filter(
            session => !projectedSessionIds.has(session.sessionId)
          );
          worktrees[row.worktreeId] = {
            name: row.name,
            defaultTitle: manifestFirstTitle ?? worktrees[row.worktreeId]?.defaultTitle ?? null,
            branch: row.gitBranch ?? prSessions.get(row.worktreeId)?.git_branch ?? null,
            folderId: row.folderId,
            sidebarPosition: row.sidebarPosition,
            parentWorktreeId: row.parentWorktreeId,
            baseBranch: row.baseBranch,
            baseSha: row.baseSha,
            createdAt: row.createdAt,
            sessions: [...chats, ...extraLegacySessions].sort((left, right) =>
              left.sessionId.localeCompare(right.sessionId)
            ),
            prSession: prSessions.get(row.worktreeId) ?? null,
          };
        }
      }
    }
    const hasPendingPrRows = Object.values(worktrees).some(
      worktree => worktree.prSession?.associatedPr?.reviewDecisionPending === true
    );
    if (hasPendingPrRows) {
      after(() =>
        triggerBatchReviewDecisionFetchIfNeeded(hasPendingPrRows, {
          userId: ctx.user.id,
          organizationId: input.organizationId,
        })
      );
    }
    return { worktrees };
  }),

  worktreeParent: baseProcedure.input(WorktreeInputSchema).query(async ({ ctx, input }) => {
    await assertWorktreeScope(ctx, input.organizationId);

    const anchorSessionId = workspaceAnchorSessionId(input.worktreeId);
    if (!anchorSessionId) return null;
    const organizationCondition =
      input.organizationId === null
        ? isNull(cli_sessions_v2.organization_id)
        : eq(cli_sessions_v2.organization_id, input.organizationId);
    const worktreeJoin = eq(
      cloud_agent_worktrees.worktree_id,
      cli_sessions_v2.cloud_agent_worktree_id
    );
    const worktreeScope = or(
      isNull(cloud_agent_worktrees.worktree_id),
      and(
        eq(cloud_agent_worktrees.kilo_user_id, ctx.user.id),
        sql`${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${cli_sessions_v2.organization_id}`
      )
    );

    const [anchor] = await db
      .select({ sessionId: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .leftJoin(cloud_agent_worktrees, worktreeJoin)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
          eq(cli_sessions_v2.cloud_agent_session_id, anchorSessionId),
          eq(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeId),
          worktreeMembershipCondition(ctx.user.id, input.organizationId),
          organizationCondition,
          worktreeScope,
          isNull(cloud_agent_worktrees.deletion_started_at),
          isNull(cloud_agent_worktrees.deletion_completed_at)
        )
      )
      .limit(1);

    if (!anchor) return null;

    const useUts = usesPersonalUtsRuntimeRead(ctx, input.organizationId);

    let parentCloudAgentSessionId: string | undefined;
    try {
      if (useUts) {
        parentCloudAgentSessionId = await readPersonalUtsSessionParent(ctx, anchorSessionId);
      } else {
        const runtime = await readRuntimeSessionFromWorker(
          ctx,
          input.organizationId,
          anchorSessionId
        );
        parentCloudAgentSessionId = runtime?.parentCloudAgentSessionId;
      }
    } catch (error) {
      if (
        (useUts && error instanceof TRPCError && error.code === 'FORBIDDEN') ||
        isParentLookupUnavailableError(error)
      ) {
        return null;
      }
      throw error;
    }

    if (
      !parentCloudAgentSessionId ||
      parentCloudAgentSessionId === anchorSessionId ||
      !isControlPlaneSessionId(parentCloudAgentSessionId)
    ) {
      return null;
    }

    const [parent] = await db
      .select({
        sessionId: cli_sessions_v2.session_id,
        title: cli_sessions_v2.title,
        organizationId: cli_sessions_v2.organization_id,
        worktreeName: cloud_agent_worktrees.name,
      })
      .from(cli_sessions_v2)
      .leftJoin(cloud_agent_worktrees, worktreeJoin)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
          eq(cli_sessions_v2.cloud_agent_session_id, parentCloudAgentSessionId),
          worktreeMembershipCondition(ctx.user.id, input.organizationId),
          organizationCondition,
          worktreeScope,
          isNull(cloud_agent_worktrees.deletion_started_at),
          isNull(cloud_agent_worktrees.deletion_completed_at)
        )
      )
      .limit(1);

    if (!parent) return null;

    const worktreeName = parent.worktreeName?.trim();
    return {
      session_id: parent.sessionId,
      title: worktreeName ? worktreeName : parent.title,
      organization_id: parent.organizationId ?? null,
    };
  }),

  listWorkspaces: baseProcedure
    .input(WorkspaceListInputSchema)
    .query(async ({ ctx, input, signal }) => {
      throwIfCallerAborted(signal);
      await assertWorktreeScope(ctx, input.organizationId);
      throwIfCallerAborted(signal);
      return listWorkspaceSummaries(
        { userId: ctx.user.id, organizationId: input.organizationId },
        input,
        signal
      );
    }),

  workspaceSummaries: baseProcedure
    .input(WorkspaceSummariesInputSchema)
    .query(async ({ ctx, input }) => {
      await assertWorktreeScope(ctx, input.organizationId);
      return readWorkspaceSummaries(
        { userId: ctx.user.id, organizationId: input.organizationId },
        input
      );
    }),

  workspaceChats: baseProcedure
    .input(WorkspaceChatsInputSchema)
    .use(async ({ next }) => {
      const result = await next();
      if (!result.ok && result.error.code !== 'CONFLICT') {
        console.warn({ event: 'workspace_tab_read_failed', code: result.error.code });
      }
      return result;
    })
    .query(async ({ ctx, input }) => {
      await assertWorktreeScope(ctx, input.organizationId);
      return readWorkspaceChatPage(
        { userId: ctx.user.id, organizationId: input.organizationId },
        input
      );
    }),

  renameWorktree: baseProcedure
    .input(WorktreeInputSchema.extend({ name: z.string().trim().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      await assertWorktreeSignedScopeAndSso(ctx, input.organizationId);
      const result = await db.transaction(async tx => {
        const membershipCondition = worktreeMembershipCondition(ctx.user.id, input.organizationId);
        const scopeCondition = and(
          eq(cloud_agent_worktrees.worktree_id, input.worktreeId),
          eq(cloud_agent_worktrees.kilo_user_id, ctx.user.id),
          input.organizationId === null
            ? isNull(cloud_agent_worktrees.organization_id)
            : eq(cloud_agent_worktrees.organization_id, input.organizationId),
          membershipCondition
        );
        const readWorktree = tx
          .select({
            deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
            deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
          })
          .from(cloud_agent_worktrees)
          .where(scopeCondition)
          .for('update');
        let [worktree] = await readWorktree;
        let materialized = false;
        if (!worktree) {
          const inserted = await tx.execute(sql`
            INSERT INTO ${cloud_agent_worktrees} (worktree_id, kilo_user_id, organization_id)
            SELECT ${input.worktreeId}, ${ctx.user.id}, ${input.organizationId}::uuid
            WHERE ${membershipCondition ?? sql`true`}
            ON CONFLICT (worktree_id) DO NOTHING RETURNING worktree_id
          `);
          materialized = inserted.rows.length > 0;
          [worktree] = await readWorktree;
        }
        if (!worktree) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
        }
        if (worktree.deletionStartedAt !== null || worktree.deletionCompletedAt !== null) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Worktree is being deleted' });
        }

        const changes: Pick<
          typeof cloud_agent_worktrees.$inferInsert,
          'created_at' | 'session_manifest'
        > = {};
        if (materialized) {
          const roots = await tx
            .select({
              sessionId: cli_sessions_v2.session_id,
              cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
              createdAt: cli_sessions_v2.created_at,
            })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeId),
                eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
                input.organizationId === null
                  ? isNull(cli_sessions_v2.organization_id)
                  : eq(cli_sessions_v2.organization_id, input.organizationId),
                isNull(cli_sessions_v2.parent_session_id),
                membershipCondition
              )
            )
            .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id))
            .for('share');
          const sessionManifest = validatedRootManifestEntries(roots);
          const oldestRoot = sessionManifest[0];
          if (!oldestRoot) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
          }
          changes.created_at = oldestRoot.createdAt;
          changes.session_manifest = sessionManifest;
        }

        const [updated] = await tx
          .update(cloud_agent_worktrees)
          .set({ ...changes, name: input.name, updated_at: sql`now()` })
          .where(scopeCondition)
          .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
        if (!updated) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
        }
        return { name: input.name };
      });
      queueWorkspaceUpdates({ userId: ctx.user.id, organizationId: input.organizationId }, [
        input.worktreeId,
      ]);
      return result;
    }),

  deleteWorktree: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(WorktreeInputSchema.extend({ onlyIfSoleSessionId: sessionIdField.optional() }))
    .output(
      z.object({
        success: z.literal(true),
        deletedSessionIds: z.array(z.string()),
        cleanup: z.enum(['complete', 'pending']).default('complete'),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const { organizationId, worktreeId, onlyIfSoleSessionId } = input;
      await assertWorktreeScope(ctx, organizationId);
      const utsBearer = ctx.userBearerFamily === 'uts';
      if (utsBearer && (organizationId !== null || onlyIfSoleSessionId === undefined)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
      }
      try {
        if (
          ctx.scopedUtsBrowserSession === true &&
          organizationId === null &&
          onlyIfSoleSessionId !== undefined
        ) {
          return await deleteScopedSoleWorktree(ctx, { worktreeId, onlyIfSoleSessionId });
        }
        const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
          headers: ctx.headersList,
          organizationId: organizationId ?? undefined,
          tokenSource: 'cloud-agent',
        });
        const client = utsBearer
          ? createCloudAgentNextClient(token, { forwardedUtsBearer: true })
          : createCloudAgentNextClient(token);
        return await client.deleteWorktree({
          worktreeId,
          ...(onlyIfSoleSessionId ? { onlyIfSoleSessionId } : {}),
          ...(organizationId === null ? {} : { kilocodeOrganizationId: organizationId }),
        });
      } catch (error) {
        if (error instanceof TRPCClientError) {
          const code: unknown = error.data?.code ?? error.shape?.data?.code;
          if (typeof code === 'string' && Object.hasOwn(TRPC_ERROR_CODES_BY_KEY, code)) {
            throw new TRPCError({
              code: code as keyof typeof TRPC_ERROR_CODES_BY_KEY,
              message: error.message,
              cause: error,
            });
          }
        }
        throw error;
      }
    }),

  /**
   * List sessions for the current user with cursor-based pagination.
   */
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(ListSessionsInputSchema)
    .query(async ({ ctx, input, signal }) => {
      throwIfCallerAborted(signal);
      const {
        cursor,
        limit,
        orderBy,
        includeChildren,
        sharedOnly,
        createdOnPlatform,
        organizationId,
        worktreeId,
        gitUrl,
        updatedSince,
        version,
      } = input;

      const orderColumn = sessionOrderColumn(orderBy);
      const matchesGitUrl = createGitUrlMatcher(gitUrl);

      const tenants = await resolveSessionTenants(ctx, organizationId);
      throwIfCallerAborted(signal);
      const sessionAssociatedPr = sessionAssociatedPrForTenants(tenants);
      const whereConditions: SQL[] = [
        eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
        tenantCondition(cli_sessions_v2.organization_id, tenants),
      ];
      if (worktreeId) {
        whereConditions.push(eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId));
      }
      if (input.standaloneOnly) {
        whereConditions.push(isNull(cli_sessions_v2.cloud_agent_worktree_id));
      }
      addCreatedOnPlatformConditions(whereConditions, createdOnPlatform);
      addGitUrlConditions(whereConditions, gitUrl);
      addHideUningestedPlaceholderCondition(whereConditions);

      if (cursor) {
        whereConditions.push(lt(orderColumn, cursor));
      }

      if (!includeChildren) {
        whereConditions.push(isNull(cli_sessions_v2.parent_session_id));
      }

      if (sharedOnly) {
        whereConditions.push(isNotNull(cli_sessions_v2.public_id));
      }

      if (updatedSince) {
        whereConditions.push(
          gte(
            orderBy === 'activity'
              ? sessionActivityTime
              : sql<string>`${cli_sessions_v2.updated_at}`,
            updatedSince
          )
        );
      }

      if (version !== undefined) {
        whereConditions.push(eq(cli_sessions_v2.version, version));
      }

      const effectiveLimit = updatedSince ? RECENT_DAYS_LIMIT : limit;
      const hostedAvailable =
        hostedSummariesConfigured() &&
        !sharedOnly &&
        (version === undefined || version === CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2);
      // Session Sync is authoritative for hosted sessions whenever it answers; the legacy arm then
      // lists only the local CLI rows, so a hosted session is never counted twice.
      const hosted = hostedAvailable
        ? await readTenantHostedSessionCandidates(ctx.user.id, tenants, { signal })
        : null;
      throwIfCallerAborted(signal);
      if (hostedAvailable && hosted !== null && !hosted.ok) {
        logHostedSummaryFallback('session_list', {
          userId: ctx.user.id,
          organizationId: tenants.length === 1 ? tenants[0] : undefined,
        });
      }
      if (hosted?.ok === true) {
        // Session Sync answers for a chat it knows; a dual-written hosted row whose summary is
        // still missing (a PostgreSQL-only backfill, or a pending index write) would otherwise be
        // excluded from both arms and drop out of the list. Keep those rows in the Postgres arm
        // and exclude only the chats Session Sync answered for.
        const hostedSessionIds = hosted.candidates.map(candidate => candidate.summary.sessionID);
        if (hostedSessionIds.length > 0) {
          whereConditions.push(notInArray(cli_sessions_v2.session_id, hostedSessionIds));
        }
      }

      const pgResults = await db
        .select(sessionFieldsWithPr(sessionAssociatedPr))
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
        .leftJoinLateral(sessionAssociatedPr, sql`true`)
        .where(and(...whereConditions))
        .orderBy(desc(orderColumn))
        .limit(effectiveLimit + 1);
      throwIfCallerAborted(signal);

      const hostedRows =
        hosted?.ok === true
          ? hosted.candidates
              .filter(candidate => {
                const summary = candidate.summary;
                if (input.standaloneOnly && candidate.worktreeId !== null) return false;
                if (worktreeId !== undefined && candidate.worktreeId !== worktreeId) return false;
                if (!createdOnPlatformMatches(summary.createdOnPlatform, createdOnPlatform)) {
                  return false;
                }
                if (!matchesGitUrl(candidate.gitUrl)) return false;
                const orderValue = hostedOrderValue(candidate, orderBy);
                if (cursor !== undefined && orderValue >= cursor) return false;
                if (
                  updatedSince !== undefined &&
                  (orderBy === 'activity'
                    ? new Date(summary.lastActivityAt).toISOString()
                    : orderBy === 'updated_at'
                      ? new Date(summary.updatedAt).toISOString()
                      : new Date(summary.createdAt).toISOString()) < updatedSince
                ) {
                  return false;
                }
                return true;
              })
              .map(hostedSessionRow)
          : [];

      const merged = mergeOrderedSessionPages(
        [...pgResults, ...hostedRows],
        row => rowOrderValue(row, orderBy),
        { offset: 0, limit: effectiveLimit }
      );
      throwIfCallerAborted(signal);

      // A UTS read grant lists only. The caller-controlled refresh claims tenant rows, calls GitHub
      // and writes the results, so it needs its own authorization; it never runs under this scope.
      if (input.fetchReviewDecision && ctx.userBearerFamily !== 'uts') {
        const hasPendingPrRows = merged.page.some(r => r.review_decision_pending === true);
        throwIfCallerAborted(signal);
        after(() =>
          triggerBatchReviewDecisionFetchIfNeeded(hasPendingPrRows, {
            userId: ctx.user.id,
            organizationId: input.organizationId ?? null,
          })
        );
      }

      const resultSessions = merged.page.map(projectAssociatedPr);
      throwIfCallerAborted(signal);
      const lastRow = merged.page.at(-1);
      const nextCursor = lastRow === undefined ? null : rowOrderValue(lastRow, orderBy);

      return {
        cliSessions: resultSessions,
        nextCursor: merged.hasMore ? nextCursor : null,
      };
    }),

  /**
   * Search sessions by title or session_id with ILIKE matching.
   */
  search: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(SearchInputSchema)
    .query(async ({ ctx, input }) => {
      const {
        search_string,
        limit,
        offset,
        cursor,
        orderBy,
        createdOnPlatform,
        organizationId,
        worktreeId,
        includeChildren,
        sharedOnly,
        gitUrl,
      } = input;

      const pageOffset = Math.min(cursor ?? offset, MAX_SEARCH_OFFSET);
      const matchesGitUrl = createGitUrlMatcher(gitUrl);

      const orderColumn = sessionOrderColumn(orderBy);

      const tenants = await resolveSessionTenants(ctx, organizationId);
      const sessionAssociatedPr = sessionAssociatedPrForTenants(tenants);
      const whereConditions: SQL[] = [
        eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
        tenantCondition(cli_sessions_v2.organization_id, tenants),
      ];
      if (worktreeId) {
        whereConditions.push(eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId));
      }
      addCreatedOnPlatformConditions(whereConditions, createdOnPlatform);
      addGitUrlConditions(whereConditions, gitUrl);
      addHideUningestedPlaceholderCondition(whereConditions);

      if (!includeChildren) {
        whereConditions.push(isNull(cli_sessions_v2.parent_session_id));
      }

      if (sharedOnly) {
        whereConditions.push(isNotNull(cli_sessions_v2.public_id));
      }

      // Use position() for a case-insensitive substring match. This avoids LIKE
      // wildcard semantics entirely, so %, _, and \ in user input are matched
      // literally without any escaping dance.
      const trimmed = search_string.trim().toLowerCase();
      const needle = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
      const encodedNeedle = encodedBranchNeedle(needle);
      // `SearchInputSchema` only enforces `min(1)`, so `'#'` and `'  '` reduce
      // to an empty needle after the trim and leading-`#` strip. In PostgreSQL
      // `position('' in …)` is always > 0, so an empty needle would match every
      // stored session. Match zero rows instead.
      if (needle.length === 0) {
        whereConditions.push(sql`false`);
      } else {
        const matchArms: SQL[] = [
          sql`position(${needle} in lower(COALESCE(${cli_sessions_v2.title}, ''))) > 0`,
          sql`position(${needle} in lower(${cli_sessions_v2.session_id}::text)) > 0`,
          sql`position(${needle} in lower(COALESCE(${cli_sessions_v2.git_url}, ''))) > 0`,
          sql`position(${needle} in lower(COALESCE(${cli_sessions_v2.git_branch}, ''))) > 0`,
          // The ref is stored percent-encoded while the row paints the decoded
          // branch, so a person searching the branch they read (`fix/請求書`,
          // `fix/a&b`) must still find the row. This arm is the decoder's
          // inverse: it escapes `&`, `;`, `+`, `$`, `,`, `=`, `@` along with
          // non-ASCII, keeps `/` literal, and leaves a plain needle unchanged;
          // the arm above still matches the stored form.
          sql`position(${encodedNeedle} in lower(COALESCE(${cli_sessions_v2.git_branch}, ''))) > 0`,
          sql`position(${needle} in lower(COALESCE(${sessionAssociatedPr.pr_title}, ''))) > 0`,
          sql`EXISTS (
          SELECT 1 FROM ${cloud_agent_worktrees}
          WHERE ${cloud_agent_worktrees.worktree_id} = ${cli_sessions_v2.cloud_agent_worktree_id}
            AND ${cloud_agent_worktrees.kilo_user_id} = ${cli_sessions_v2.kilo_user_id}
            AND ${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${cli_sessions_v2.organization_id}
            AND ${cloud_agent_worktrees.deletion_started_at} IS NULL
            AND ${cloud_agent_worktrees.deletion_completed_at} IS NULL
            AND position(${needle} in lower(COALESCE(${cloud_agent_worktrees.name}, ''))) > 0
        )`,
        ];
        // `#1234` and a bare `1234` name one pull request; they are not a
        // substring search over every stored number. An equality test on the
        // integer column costs one comparison, while the previous
        // `position(needle in pr_number::text)` cast the joined cache row for
        // every session the user owns.
        const prNumber = Number(needle);
        if (/^\d+$/.test(needle) && prNumber <= PG_MAX_INTEGER) {
          matchArms.push(eq(sessionAssociatedPr.pr_number, prNumber));
        }
        whereConditions.push(sql`(${sql.join(matchArms, sql` OR `)})`);
      }

      // `#` and blank input match nothing: the legacy arm already answers zero rows, so the
      // hosted read must not add recent matches for an empty needle.
      const hostedAvailable = hostedSummariesConfigured() && !sharedOnly && needle.length > 0;
      // Session Sync answers hosted matches, including a title match older than the page; the
      // legacy arm then holds only local CLI rows. A failed read falls back to the full legacy
      // search with a counted fallback event.
      const hosted = hostedAvailable
        ? await readTenantHostedSessionCandidates(ctx.user.id, tenants, { search: needle })
        : null;
      if (hostedAvailable && hosted !== null && !hosted.ok) {
        logHostedSummaryFallback('session_search', {
          userId: ctx.user.id,
          organizationId: tenants.length === 1 ? tenants[0] : undefined,
        });
      }
      if (hosted?.ok === true) {
        // The same union as `list`: a hosted chat Session Sync cannot answer for yet keeps its
        // legacy row in the search arm instead of disappearing from both sources.
        const hostedSessionIds = hosted.candidates.map(candidate => candidate.summary.sessionID);
        if (hostedSessionIds.length > 0) {
          whereConditions.push(notInArray(cli_sessions_v2.session_id, hostedSessionIds));
        }
      }

      const baseWhere = and(...whereConditions);

      // A merged page needs every row from both sources, so the legacy arm reads from the start
      // and the page is sliced after the sort. Without Session Sync it keeps offset paging.
      const rawResults = await db
        .select(sessionFieldsWithPr(sessionAssociatedPr))
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
        .leftJoinLateral(sessionAssociatedPr, sql`true`)
        .where(baseWhere)
        .orderBy(desc(orderColumn))
        .limit(hosted?.ok === true ? pageOffset + limit + 1 : limit + 1)
        .offset(hosted?.ok === true ? 0 : pageOffset);

      const hostedRows =
        hosted?.ok === true
          ? hosted.candidates
              .filter(candidate => {
                const summary = candidate.summary;
                if (worktreeId !== undefined && candidate.worktreeId !== worktreeId) return false;
                if (!createdOnPlatformMatches(summary.createdOnPlatform, createdOnPlatform)) {
                  return false;
                }
                if (!matchesGitUrl(candidate.gitUrl)) return false;
                return true;
              })
              .map(hostedSessionRow)
          : [];

      const merged = mergeOrderedSessionPages(
        [...rawResults, ...hostedRows],
        row => rowOrderValue(row, orderBy),
        { offset: hosted?.ok === true ? pageOffset : 0, limit }
      );

      const results = merged.page.map(projectAssociatedPr);

      return {
        results,
        limit,
        offset: pageOffset,
        nextCursor: merged.hasMore ? pageOffset + results.length : null,
      };
    }),

  recentRepositories: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(
      z.object({
        organizationId: z.uuid().nullable().optional(),
        updatedSince: z.iso.datetime(),
      })
    )
    .query(async ({ ctx, input }) => {
      const tenants = await resolveSessionTenants(ctx, input.organizationId);
      const whereConditions: SQL[] = [
        eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
        tenantCondition(cli_sessions_v2.organization_id, tenants),
        isNull(cli_sessions_v2.parent_session_id),
        isNotNull(cli_sessions_v2.git_url),
        gte(cli_sessions_v2.updated_at, input.updatedSince),
        sql`${cli_sessions_v2.created_on_platform} != 'app-builder'`,
      ];

      const { rows } = await db.execute<{
        git_url: string;
        last_used_at: string;
      }>(sql`
        SELECT ${cli_sessions_v2.git_url} AS git_url, MAX(${cli_sessions_v2.updated_at}) AS last_used_at
        FROM ${cli_sessions_v2}
        WHERE ${joinWithAnd(whereConditions)}
        GROUP BY ${cli_sessions_v2.git_url}
        ORDER BY last_used_at DESC
        LIMIT 10`);

      // A workspace whose chats have no legacy row still names the repository the user used. Its
      // last edit time stands in for the retired session activity, so the lists merge cleanly.
      const workspaceConditions: SQL[] = [
        eq(cloud_agent_worktrees.kilo_user_id, ctx.user.id),
        tenantCondition(cloud_agent_worktrees.organization_id, tenants),
        isNotNull(cloud_agent_worktrees.git_url),
        gte(cloud_agent_worktrees.updated_at, input.updatedSince),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        sql`jsonb_array_length(${cloud_agent_worktrees.session_manifest}) > 0`,
      ];

      const workspaceRepositories = await db
        .select({
          gitUrl: cloud_agent_worktrees.git_url,
          lastUsedAt: sql<string>`MAX(${cloud_agent_worktrees.updated_at})`,
        })
        .from(cloud_agent_worktrees)
        .where(and(...workspaceConditions))
        .groupBy(cloud_agent_worktrees.git_url)
        .orderBy(sql`MAX(${cloud_agent_worktrees.updated_at}) DESC`)
        .limit(10);

      const merged = new Map<string, string>();
      const candidates = [
        ...rows.map(row => ({ gitUrl: row.git_url, lastUsedAt: row.last_used_at })),
        ...workspaceRepositories.flatMap(row =>
          row.gitUrl === null ? [] : [{ gitUrl: row.gitUrl, lastUsedAt: row.lastUsedAt }]
        ),
      ];
      for (const row of candidates) {
        const current = merged.get(row.gitUrl);
        if (current === undefined || row.lastUsedAt > current)
          merged.set(row.gitUrl, row.lastUsedAt);
      }
      return {
        repositories: [...merged.entries()]
          .sort((a, b) => b[1].localeCompare(a[1]))
          .slice(0, 10)
          .map(([gitUrl, lastUsedAt]) => ({ gitUrl, lastUsedAt })),
      };
    }),

  /**
   * Get a single session by session_id.
   */
  get: sessionLookupProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .query(async ({ ctx, input }) => {
      const { session_id } = input;

      // Look the rows up without the owner filter first, so a session that exists
      // but belongs to another account is distinguishable from one that does not
      // exist. The session-resume gate (web) and the mobile session route render
      // the two denials differently ("Not found" vs "Access denied"), which is
      // only possible when the lookup says which one happened. Session ids are
      // high-entropy, so the existence signal is not enumerable; the row itself
      // is never returned to a non-owner.
      //
      // `session_id` alone is not unique — the primary key is
      // `(session_id, kilo_user_id)` — so the lookup cannot take the first row:
      // that could pick another account's row for the same id and deny the owner
      // their own session. Read the rows for the id and prefer the caller's.
      //
      // The read is one primary-key lookup plus the three latest-run subqueries,
      // each of which walks its own `(cloud_agent_session_id, queued_at)` index,
      // so a slow answer is the database, not the plan. It is bounded for the
      // mobile client, whose procedure has a 10s budget the read must not
      // consume.
      const sessions = await withControlPlaneReadBudget({
        clock: ctx,
        message: 'Session details took too long to load. Try again.',
        read: () =>
          db
            .select({ ...getTableColumns(cli_sessions_v2), ...latestRunFields })
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, session_id)),
      });

      const session = sessions.find(row => row.kilo_user_id === ctx.user.id);

      // A hosted session is read from Session Sync first, whether or not the dual-written legacy
      // row still exists: the cutover must not stay hidden behind that row. A local CLI session and
      // a Session Sync outage keep the legacy row.
      if (
        hostedSummariesConfigured() &&
        (session === undefined || session.cloud_agent_session_id !== null)
      ) {
        const hosted = await readHostedSessionRow(db, ctx.user.id, { sessionId: session_id });
        if (hosted !== null) {
          await assertCliSessionTenant(ctx, hosted.organizationId);
          return {
            ...hosted.row,
            prLinkVerificationKey: getPrLinkVerificationKey(hosted.row),
          };
        }
        if (session !== undefined && session.cloud_agent_session_id !== null) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: session.organization_id,
          });
        }
      }

      if (!session) {
        throw new TRPCError(
          sessions.length > 0
            ? {
                code: 'UNAUTHORIZED',
                message: 'You do not have access to this session',
              }
            : {
                code: 'NOT_FOUND',
                message: 'Session not found',
              }
        );
      }

      await assertCliSessionTenant(ctx, session.organization_id);

      return { ...session, prLinkVerificationKey: getPrLinkVerificationKey(session) };
    }),

  /**
   * Get only the fields a live session-preview poll renders: status, activity
   * timestamps and cost. Keeps the same access refusals and hosted resolution as
   * `get` without selecting the full session row, its latest-run subqueries, PR
   * joins, or the hosted manifest/run/share fan-out. Withheld from the MCP
   * catalog: MCP callers read sessions through `get`.
   */
  getPreviewStatus: sessionLookupProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .query(async ({ ctx, input }) => {
      const { session_id } = input;
      const sessions = await withControlPlaneReadBudget({
        clock: ctx,
        message: 'Session details took too long to load. Try again.',
        read: () =>
          db
            .select(previewStatusSessionFields)
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, session_id)),
      });

      const session = sessions.find(row => row.kilo_user_id === ctx.user.id);

      if (
        hostedSummariesConfigured() &&
        (session === undefined || session.cloud_agent_session_id !== null)
      ) {
        const read = await lookupHostedSessionSummary(
          { userId: ctx.user.id, organizationId: null },
          { sessionId: session_id }
        );
        const summary = read.ok ? read.value : null;
        if (summary !== null && summary.cloudAgentSessionId !== null) {
          const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
          await assertCliSessionTenant(ctx, organizationId);
          return buildPreviewStatus({
            status: summary.status,
            status_updated_at:
              summary.statusUpdatedAt === null
                ? null
                : new Date(summary.statusUpdatedAt).toISOString(),
            last_activity_at: new Date(summary.lastActivityAt).toISOString(),
            updated_at: new Date(summary.updatedAt).toISOString(),
            total_cost_microdollars: session?.total_cost_microdollars ?? null,
          });
        }
        if (session !== undefined && session.cloud_agent_session_id !== null) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: session.organization_id,
          });
        }
      }

      if (!session) {
        throw new TRPCError(
          sessions.length > 0
            ? {
                code: 'UNAUTHORIZED',
                message: 'You do not have access to this session',
              }
            : {
                code: 'NOT_FOUND',
                message: 'Session not found',
              }
        );
      }

      await assertCliSessionTenant(ctx, session.organization_id);

      return buildPreviewStatus(session);
    }),

  /**
   * Get only the public share identity a session currently carries. Keeps the
   * same access refusals and hosted resolution as `get` without selecting the
   * full session row, its latest-run subqueries, PR keys, or the hosted
   * manifest/run fan-out. Withheld from the MCP catalog: MCP callers read
   * sessions through `get`.
   */
  getShareIdentity: sessionLookupProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .query(async ({ ctx, input }) => {
      const { session_id } = input;
      const sessions = await withControlPlaneReadBudget({
        clock: ctx,
        message: 'Session details took too long to load. Try again.',
        read: () =>
          db
            .select(shareIdentitySessionFields)
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, session_id)),
      });

      const session = sessions.find(row => row.kilo_user_id === ctx.user.id);

      if (
        hostedSummariesConfigured() &&
        (session === undefined || session.cloud_agent_session_id !== null)
      ) {
        const read = await lookupHostedSessionSummary(
          { userId: ctx.user.id, organizationId: null },
          { sessionId: session_id }
        );
        const summary = read.ok ? read.value : null;
        if (summary !== null && summary.cloudAgentSessionId !== null) {
          const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
          await assertCliSessionTenant(ctx, organizationId);
          const [shared] = await db
            .select({ publicId: shared_cloud_agent_sessions.public_id })
            .from(shared_cloud_agent_sessions)
            .where(
              and(
                eq(shared_cloud_agent_sessions.cloud_agent_session_id, summary.cloudAgentSessionId),
                isNull(shared_cloud_agent_sessions.revoked_at)
              )
            )
            .orderBy(shared_cloud_agent_sessions.created_at)
            .limit(1);
          return buildShareIdentity({ public_id: shared?.publicId ?? null });
        }
        if (session !== undefined && session.cloud_agent_session_id !== null) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: session.organization_id,
          });
        }
      }

      if (!session) {
        throw new TRPCError(
          sessions.length > 0
            ? {
                code: 'UNAUTHORIZED',
                message: 'You do not have access to this session',
              }
            : {
                code: 'NOT_FOUND',
                message: 'Session not found',
              }
        );
      }

      await assertCliSessionTenant(ctx, session.organization_id);

      return buildShareIdentity(session);
    }),

  /**
   * Resolve the identity and tenant scope a universal session resume link needs
   * to build its chat destination. Keeps the same access refusals and hosted
   * resolution as `get` without selecting the full session row or its latest-run
   * subqueries. Withheld from the MCP catalog: this narrow lookup serves the web
   * resume redirect, while MCP callers read sessions through `get`.
   */
  getResumeTarget: sessionLookupProcedure
    .meta({
      uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      utsOrganizationBound: true,
      mcpExcluded: true,
    })
    .query(async ({ ctx, input }) => {
      const { session_id } = input;
      const sessions = await db
        .select(resumeTargetSessionFields)
        .from(cli_sessions_v2)
        .where(eq(cli_sessions_v2.session_id, session_id));

      const session = sessions.find(row => row.kilo_user_id === ctx.user.id);

      if (
        hostedSummariesConfigured() &&
        (session === undefined || session.cloud_agent_session_id !== null)
      ) {
        const read = await lookupHostedSessionSummary(
          { userId: ctx.user.id, organizationId: null },
          { sessionId: session_id }
        );
        const summary = read.ok ? read.value : null;
        if (summary !== null && summary.cloudAgentSessionId !== null) {
          const organizationId = summary.tenant.type === 'organization' ? summary.tenant.id : null;
          await assertCliSessionTenant(ctx, organizationId);
          return buildResumeTarget({
            session_id: summary.sessionID,
            organization_id: organizationId,
          });
        }
        if (session !== undefined && session.cloud_agent_session_id !== null) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: session.organization_id,
          });
        }
      }

      if (!session) {
        throw new TRPCError(
          sessions.length > 0
            ? {
                code: 'UNAUTHORIZED',
                message: 'You do not have access to this session',
              }
            : {
                code: 'NOT_FOUND',
                message: 'Session not found',
              }
        );
      }

      await assertCliSessionTenant(ctx, session.organization_id);

      return buildResumeTarget(session);
    }),

  /**
   * Get a session by its cloud_agent_session_id.
   * Used for reverse lookup from cloud-agent session ID to kilo session.
   */
  getByCloudAgentSessionId: baseProcedure
    .input(GetByCloudAgentSessionIdInputSchema)
    .query(async ({ ctx, input }) => {
      const { cloud_agent_session_id } = input;

      const [session] = await db
        .select(commonSessionFields)
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.cloud_agent_session_id, cloud_agent_session_id),
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id)
          )
        )
        .limit(1);

      // Session Sync is the identity basis for a hosted Cloud Agent session; the legacy row is
      // the fallback a dual-write deployment still provides.
      if (hostedSummariesConfigured()) {
        const hosted = await readHostedSessionRow(db, ctx.user.id, {
          cloudAgentSessionId: cloud_agent_session_id,
        });
        if (hosted !== null) {
          if (hosted.organizationId) {
            await ensureOrganizationAccess(ctx, hosted.organizationId);
          }
          return hosted.row;
        }
        if (session !== undefined) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: session.organization_id,
          });
        }
      }

      if (!session) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No kilo session found for this cloud-agent session',
        });
      }

      assertSignedOrganizationScope(ctx, session.organization_id ?? undefined);
      if (session.organization_id) {
        await ensureOrganizationAccess(ctx, session.organization_id);
      }

      return session;
    }),

  /**
   * Get snapshot metadata and messages for a V2 session from the session ingest worker.
   */
  getSessionMessages: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(z.object({ session_id: sessionIdField }))
    .query(async ({ ctx, input }) => {
      const session = await getSessionWithAccessCheck(input.session_id, ctx);
      const credential = await sessionIngestUserCredential(ctx, session.organization_id, 'read');

      try {
        const snapshot = await fetchSessionSnapshot(input.session_id, credential);
        if (!snapshot) {
          return { info: {}, messages: [] };
        }
        return session.cloud_agent_worktree_id
          ? projectGroupedSessionTranscript(snapshot, input.session_id, [
              snapshot.info,
              ...snapshot.messages.map(message => message.info),
            ])
          : snapshot;
      } catch (error) {
        console.error(
          `Failed to fetch messages for session ${input.session_id}:`,
          error instanceof Error ? error.message : error
        );
        throw sessionIngestTrpcError('Failed to fetch session messages', error);
      }
    }),

  /**
   * Paginated access-checked session-message history for any V2 Kilo session
   * the user owns. Mobile uses the default page size of 50; callers may pass a
   * `cursor` returned by a previous page to walk older history one bounded
   * page at a time. Typed failure outcomes (`retryable_failure`, `too_large`,
   * `invalid_data`) are returned verbatim so the UI can distinguish
   * retryable from non-retryable failures without inferring retry semantics.
   */
  getSessionMessagesPage: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(getSessionMessagesPageInputSchema)
    .query(async ({ ctx, input, signal }) => {
      throwIfCallerAborted(signal);
      const session = await getSessionWithAccessCheck(input.session_id, ctx);
      throwIfCallerAborted(signal);
      return readCliSessionMessagesPageForSession(ctx, session, input, signal);
    }),

  /**
   * The cumulative file diff for a V2 Kilo session, from session start to its
   * latest step, as stored by session ingest. File paths are workspace
   * relative. A permanently missing stored diff surfaces as NOT_FOUND; a budget
   * expiry or retryable read failure as SERVICE_UNAVAILABLE; any other read
   * failure as INTERNAL_SERVER_ERROR; an oversized diff is a typed `too_large`
   * result.
   */
  getSessionDiff: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(z.object({ session_id: sessionIdField }))
    .query(async ({ ctx, input }) => {
      await getSessionWithAccessCheck(input.session_id, ctx);

      let diff: FetchedSessionDiff | null;
      try {
        diff = await fetchSessionDiff(input.session_id, ctx.user.id);
      } catch (error) {
        throw sessionIngestTrpcError('Failed to fetch session diff', error);
      }
      if (diff === null) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
      }
      if (diff.kind === 'value') {
        return { kind: 'files' as const, files: diff.files };
      }
      if (diff.kind === 'too_large') {
        return { kind: 'too_large' as const };
      }
      if (diff.kind === 'missing') {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Session diff not found' });
      }
      if (diff.kind === 'retryable_failure') {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: 'Session diff temporarily unavailable',
        });
      }
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: `Session diff read failed: ${diff.kind}`,
      });
    }),

  /**
   * Get a session by session_id with runtime state from the Durable Object.
   *
   * This combines the DB fetch (ownership check + metadata) with the DO fetch
   * (mode, model, repository, execution state) in a single call.
   *
   * Runtime state is null when no cloud runtime is recorded, its stored ID
   * is unsupported by the current runtime, or the runtime no longer exists.
   * Failures reading a supported runtime ID still propagate to the caller.
   */
  getWithRuntimeState: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead, utsOrganizationBound: true })
    .input(GetSessionInputSchema)
    .output(
      z.object({
        // DB fields
        session_id: z.string(),
        title: z.string().nullable(),
        cloud_agent_session_id: z.string().nullable(),
        cloud_agent_worktree_id: cloudAgentWorktreeIdSchema.nullable(),
        profile_id: z.string().nullable(),
        organization_id: z.string().nullable(),
        git_url: z.string().nullable(),
        git_branch: z.string().nullable(),
        created_on_platform: z.string(),
        created_at: z.coerce.date(),
        updated_at: z.coerce.date(),
        version: z.number(),
        total_cost_microdollars: z.number().nullable(),
        latest_run_status: z
          .enum(['queued', 'accepted', 'completed', 'failed', 'interrupted'])
          .nullable(),
        latest_run_failure_kind: latestRunFailureKindSchema.nullable(),
        latest_run_terminal_at: z.string().datetime().nullable(),
        // Runtime state from DO (null for CLI sessions without cloud_agent_session_id)
        runtimeState: baseGetSessionNextOutputSchema.nullable(),
        // Associated GitHub pull request for this session's branch, if any.
        // Populated by the pull_request webhook handler or a manual refresh.
        associatedPr: associatedPrSchema.nullable(),
        prLinkVerificationKey: z.string().optional(),
      })
    )
    .query(async ({ ctx, input, signal }) => {
      const { session_id } = input;

      // 1. Fetch from DB with ownership check, LEFT JOINing the PR cache by PR
      //    identity through the shared predicate. A session with no verified
      //    stored link joins nothing and shows no PR.
      const row = await loadCliSessionWithMetadata(session_id, ctx.user.id);
      const ownedSession = row?.session;

      // A hosted session is read from Session Sync first, whether or not the dual-written legacy
      // row still exists — matching `get` so the mobile route keeps supported hosted opens. A
      // local CLI session and a Session Sync outage keep the legacy row.
      if (
        hostedSummariesConfigured() &&
        (ownedSession === undefined || ownedSession.cloud_agent_session_id !== null)
      ) {
        const hosted = await readHostedSessionRow(db, ctx.user.id, { sessionId: session_id });
        if (hosted !== null) {
          await assertCliSessionTenant(ctx, hosted.organizationId);
          throwIfCallerAborted(signal);
          // The joined legacy row already carries the workspace PR or the verified session link
          // PR when it exists. Hydrate the workspace PR for a hosted-only row (or one whose legacy
          // query had no PR) so a Session Sync row does not drop a cached workspace PR.
          let workspacePr: WorkspacePullRequest | null = null;
          const gitUrl = hosted.row.git_url ?? row?.session.git_url ?? null;
          const gitBranch = hosted.row.git_branch ?? row?.session.git_branch ?? null;
          if (
            (row === undefined || (row.pr_url === null && row.pr_number === null)) &&
            gitUrl !== null &&
            gitBranch !== null
          ) {
            const prs = await readWorkspacePullRequests(
              db,
              { userId: ctx.user.id, organizationId: hosted.organizationId },
              [{ gitUrl, gitBranch }]
            );
            workspacePr = prs.get(workspacePullRequestKey(gitUrl, gitBranch)) ?? null;
          }
          throwIfCallerAborted(signal);
          const runtimeState = await readCliSessionRuntimeState(ctx, hosted.row, signal);
          return buildCliSessionWithRuntimeState(
            asRuntimeStateRow(hosted.row, row, workspacePr),
            runtimeState
          );
        }
        if (ownedSession !== undefined && ownedSession.cloud_agent_session_id !== null) {
          logHostedSummaryFallback('session_get', {
            userId: ctx.user.id,
            organizationId: ownedSession.organization_id,
          });
        }
      }

      if (!row) {
        // Distinguish another account's session from a missing one, like `get`: the mobile route
        // renders an access denial immediately instead of spending its NOT_FOUND retry budget.
        const [existing] = await db
          .select({ session_id: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, session_id))
          .limit(1);
        throw new TRPCError(
          existing === undefined
            ? { code: 'NOT_FOUND', message: 'Session not found' }
            : { code: 'UNAUTHORIZED', message: 'You do not have access to this session' }
        );
      }

      const { session } = row;

      // Re-verify current authorization before returning cached PR metadata.
      // A `cli_sessions_v2` row with our `kilo_user_id` is not proof of current
      // access — for org-scoped sessions, a removed member must not receive
      // cached PR metadata via the stale session row.
      await assertCliSessionTenant(ctx, session.organization_id);
      throwIfCallerAborted(signal);

      // 2. If session has cloud_agent_session_id, fetch runtime state from DO
      const runtimeState = await readCliSessionRuntimeState(ctx, session, signal);
      return buildCliSessionWithRuntimeState(row, runtimeState);
    }),

  /**
   * Refresh the associated PR for a session by querying GitHub directly.
   *
   * Invoked when the user explicitly asks for a refresh (e.g. "Refresh PR info"
   * action in the UI). The webhook handler keeps the state cache fresh; this
   * mutation exists to recover from missed webhooks.
   *
   * Evidence-only. The session must carry its own stored link
   * (`platform`/`pr_url`/`pr_number` plus `pr_head_ref`/`pr_head_sha`). The
   * fetched PR is accepted only when `verifySessionPullRequestLink` confirms
   * the link names the session's repo, the PR base and head repositories are
   * that same repo, the PR head ref is the branch the session reported pushing
   * (its `pr_head_ref`, or the stored session branch when the link carries no
   * head ref), and (when reported) the session head SHA is the PR head or one
   * of its commits. On failure the link is left unverified and no live PR is
   * returned (the read path still shows the session's own pending partial);
   * there is no branch-name fallback. On success `pr_link_verified_at` is set
   * and the state cache is upserted by PR identity `(git_url, pr_number,
   * tenant)`.
   */
  refreshAssociatedPullRequest: baseProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .output(z.object({ associatedPr: associatedPrSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      const { sessionId } = input;

      // 1. Load session with ownership check, LEFT JOINing the PR cache by PR
      //    identity so the throttle can be evaluated without a second query.
      //    The join only matches when the session already has a verified link.
      const [row] = await db
        .select(associatedPrRefreshRowSelect)
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
        .leftJoinLateral(joinedMixedSessionAssociatedPrRefresh, sql`true`)
        .where(
          and(
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id)
          )
        )
        .limit(1);

      if (!row) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      const { session } = row;

      // Re-verify current authorization BEFORE any short-circuit.
      assertSignedOrganizationScope(ctx, session.organization_id ?? undefined);
      if (session.organization_id) {
        await ensureOrganizationAccess(ctx, session.organization_id);
      }

      return refreshAssociatedPullRequestForSession(ctx.user.id, row, sessionId);
    }),

  /**
   * Batch variant of `refreshAssociatedPullRequest` used by the sidebar to
   * verify several unverified sessions in one mutation round trip. Sessions are
   * loaded in one query, organization access is checked once per unique
   * organization, GitHub integrations are resolved once per unique owner, and
   * fallback PR cache rows are batch-loaded. Each session's failure is isolated
   * so one bad session cannot discard the other results.
   */
  refreshAssociatedPullRequests: baseProcedure
    .input(
      z.object({
        sessionIds: z.array(z.string().min(1)).min(1).max(REFRESH_ASSOCIATED_PR_BATCH_LIMIT),
      })
    )
    .output(
      z.object({
        results: z.array(
          z.object({
            sessionId: z.string(),
            associatedPr: associatedPrSchema.nullable(),
            error: z.object({ code: z.string(), message: z.string() }).nullable(),
          })
        ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const sessionIds = [...new Set(input.sessionIds)];
      const rows = (await db
        .select(associatedPrRefreshRowSelect)
        .from(cli_sessions_v2)
        .leftJoin(cloud_agent_worktrees, liveWorktreeJoin)
        .leftJoinLateral(joinedMixedSessionAssociatedPrRefresh, sql`true`)
        .where(
          and(
            inArray(cli_sessions_v2.session_id, sessionIds),
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id)
          )
        )
        .limit(sessionIds.length)) as AssociatedPrRefreshRow[];
      const rowsById = new Map(rows.map(row => [row.session.session_id, row]));

      const signedScopeErrors = new Map<string, unknown>();
      const organizationIds = new Set<string>();
      for (const row of rows) {
        try {
          assertSignedOrganizationScope(ctx, row.session.organization_id ?? undefined);
        } catch (error) {
          signedScopeErrors.set(row.session.session_id, error);
          continue;
        }
        if (row.session.organization_id) organizationIds.add(row.session.organization_id);
      }

      const organizationAccessErrors = new Map<string, unknown>();
      await Promise.all(
        [...organizationIds].map(async organizationId => {
          try {
            await ensureOrganizationAccess(ctx, organizationId);
          } catch (error) {
            organizationAccessErrors.set(organizationId, error);
          }
        })
      );

      const authorizedRows = rows.filter(row => {
        if (signedScopeErrors.has(row.session.session_id)) return false;
        const organizationId = row.session.organization_id;
        return !(organizationId && organizationAccessErrors.has(organizationId));
      });

      const fallbackCaches = await loadBatchFallbackCaches(ctx, authorizedRows);

      const integrationRequests = new Map<string, ReturnType<typeof getIntegrationForOwner>>();
      const getIntegration = (session: Pick<CliSessionV2, 'organization_id'>) => {
        const owner = session.organization_id
          ? ({ type: 'org', id: session.organization_id } as const)
          : ({ type: 'user', id: ctx.user.id } as const);
        const key = `${owner.type}:${owner.id}`;
        let integration = integrationRequests.get(key);
        if (!integration) {
          integration = getIntegrationForOwner(owner, PLATFORM.GITHUB);
          integrationRequests.set(key, integration);
        }
        return integration;
      };

      const results = await mapWithConcurrency(
        sessionIds,
        REFRESH_ASSOCIATED_PR_BATCH_CONCURRENCY,
        async sessionId => {
          const row = rowsById.get(sessionId);
          if (!row) {
            return {
              sessionId,
              associatedPr: null,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
            };
          }
          const signedError = signedScopeErrors.get(sessionId);
          if (signedError) {
            return { sessionId, associatedPr: null, error: batchRefreshError(signedError) };
          }
          const organizationId = row.session.organization_id;
          const organizationError = organizationId
            ? organizationAccessErrors.get(organizationId)
            : undefined;
          if (organizationError) {
            return { sessionId, associatedPr: null, error: batchRefreshError(organizationError) };
          }
          try {
            const result = await refreshAssociatedPullRequestForSession(
              ctx.user.id,
              row,
              sessionId,
              {
                getIntegration,
                loadFallbackCache: async (_cacheIdentity, identityKey) =>
                  fallbackCaches.get(identityKey) ?? null,
              }
            );
            return { sessionId, associatedPr: result.associatedPr, error: null };
          } catch (error) {
            return { sessionId, associatedPr: null, error: batchRefreshError(error) };
          }
        }
      );

      return { results };
    }),

  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite })
    .input(DeleteSessionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { session_id } = input;
      const session = await findSessionWithAccessCheck(session_id, ctx);
      // Cloud Agent accepts a forwarded UTS bearer only for a personal delete, so a UTS bearer
      // deletes no organization session, the mobile app's included.
      if (ctx.userBearerFamily === 'uts' && session && session.organization_id !== null) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Session access denied' });
      }
      let cleanup: 'complete' | 'pending' = 'complete';
      let scopedManagedCloudId: string | undefined;

      const scopedHostedDelete = ctx.scopedUtsBrowserSession === true;
      const hostedOperationKey =
        scopedHostedDelete || !session
          ? hostedWorkspaceSessionDeleteOperationKey(session_id)
          : undefined;
      if (!session && hostedOperationKey !== undefined) {
        const ledger = operation_ledgers;
        const [operation] = await db
          .select({ status: ledger.status, outcomeCode: ledger.outcome_code })
          .from(ledger)
          .where(
            and(
              eq(ledger.kilo_user_id, ctx.user.id),
              eq(ledger.domain, 'session'),
              eq(ledger.intent, WORKSPACE_SESSION_DELETE_INTENT),
              isNull(ledger.organization_id),
              eq(ledger.operation_key, hostedOperationKey),
              sql`${ledger.canonical_result}->>${canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.kiloSessionId)} = ${session_id}`,
              sql`${ledger.canonical_result} ? ${canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.generation)}`
            )
          )
          .limit(1);
        if (operation?.status === OPERATION_STATUS_FAILED) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: operation.outcomeCode ?? 'session_deletion_failed',
          });
        }
        if (operation !== undefined) {
          return {
            success: true,
            session_id,
            cleanup:
              operation.status === OPERATION_STATUS_COMPLETED
                ? ('complete' as const)
                : ('pending' as const),
          };
        }
      }

      const hostedCloudSessionId =
        session &&
        session.cloud_agent_session_id !== null &&
        SESSION_ID_RE.test(session.cloud_agent_session_id) &&
        session.cloud_agent_worktree_id !== null &&
        session.parent_session_id === null
          ? session.cloud_agent_session_id
          : null;
      if (
        session?.organization_id === null &&
        hostedCloudSessionId !== null &&
        hostedOperationKey !== undefined
      ) {
        const result = await deleteScopedHostedWorkspaceSession(ctx, {
          workspaceId: cloudAgentWorktreeIdSchema.parse(session.cloud_agent_worktree_id),
          sessionId: hostedCloudSessionId,
          kiloSessionId: session_id,
          operationKey: hostedOperationKey,
        });
        return { success: true, session_id, cleanup: result.cleanup };
      }
      if (session && hostedCloudSessionId !== null) {
        const authToken = (
          await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
            headers: ctx.headersList,
            organizationId: session.organization_id ?? undefined,
            tokenSource: 'cloud-agent',
          })
        ).token;
        const client = createCloudAgentNextClient(authToken);
        try {
          const result = await client.deleteHostedWorkspaceSession({
            workspaceId: cloudAgentWorktreeIdSchema.parse(session.cloud_agent_worktree_id),
            sessionId: hostedCloudSessionId,
            kiloSessionId: session_id,
            operationKey:
              ctx.userBearerFamily === 'uts' && session.organization_id === null
                ? hostedWorkspaceSessionDeleteOperationKey(session_id)
                : (input.operationKey ?? randomUUID()),
          });
          return { success: true, session_id, cleanup: result.cleanup ?? 'complete' };
        } catch (err) {
          const code = sessionTrpcErrorCode(err);
          if (
            code === 'CONFLICT' ||
            code === 'FORBIDDEN' ||
            code === 'UNAUTHORIZED' ||
            code === 'PRECONDITION_FAILED' ||
            code === 'BAD_REQUEST'
          ) {
            throw new TRPCError({
              code,
              message:
                err instanceof Error && err.message === WORKSPACE_REQUIRES_ROOT_SESSION
                  ? WORKSPACE_REQUIRES_ROOT_SESSION
                  : err instanceof Error
                    ? err.message
                    : 'session_deletion_conflict',
              cause: err,
            });
          }
          if (!isSessionNotFoundError(err)) {
            captureException(err, {
              tags: {
                source: 'cli-sessions-v2-router',
                endpoint: 'delete-hosted-workspace-session',
              },
              extra: {
                session_id,
                cloud_agent_session_id: session.cloud_agent_session_id,
                cloud_agent_worktree_id: session.cloud_agent_worktree_id,
              },
            });
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to clean up cloud-agent session',
              cause: err,
            });
          }
        }
      } else if (
        ctx.scopedUtsBrowserSession === true &&
        session?.organization_id === null &&
        session.cloud_agent_session_id &&
        SESSION_ID_RE.test(session.cloud_agent_session_id)
      ) {
        await deleteScopedSession(ctx, {
          sessionId: session.cloud_agent_session_id,
          kiloSessionId: session_id,
        });
        scopedManagedCloudId = session.cloud_agent_session_id;
      } else if (
        session?.cloud_agent_session_id &&
        SESSION_ID_RE.test(session.cloud_agent_session_id)
      ) {
        const authToken = (
          await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
            headers: ctx.headersList,
            organizationId: session.organization_id ?? undefined,
            tokenSource: 'cloud-agent',
          })
        ).token;
        const client = createCloudAgentNextClient(authToken);
        try {
          const result = await client.deleteSession(session.cloud_agent_session_id, session_id);
          if (!result.success) {
            throw new Error('Cloud-agent session deletion was not confirmed');
          }
          // A forwarded mobile personal grant leaves the same managed row the browser branch
          // finalizes, so Session Ingest must take the `/managed-personal` path for it too.
          if (ctx.userBearerFamily === 'uts' && session.organization_id === null) {
            scopedManagedCloudId = session.cloud_agent_session_id;
          }
        } catch (err) {
          if (isSessionConflictError(err)) {
            const message =
              err instanceof Error && err.message.includes(WORKSPACE_REQUIRES_ROOT_SESSION)
                ? WORKSPACE_REQUIRES_ROOT_SESSION
                : 'session_deletion_conflict';
            throw new TRPCError({ code: 'CONFLICT', message, cause: err });
          }
          const code = sessionTrpcErrorCode(err);
          if (code === 'SERVICE_UNAVAILABLE') {
            throw new TRPCError({
              code,
              message: err instanceof Error ? err.message : 'Session deletion is retryable',
              cause: err,
            });
          }
          if (
            code === 'FORBIDDEN' ||
            code === 'UNAUTHORIZED' ||
            code === 'PRECONDITION_FAILED' ||
            code === 'BAD_REQUEST'
          ) {
            throw new TRPCError({
              code,
              message: err instanceof Error ? err.message : 'Session access denied',
              cause: err,
            });
          }
          if (code !== 'NOT_FOUND') {
            captureException(err, {
              tags: { source: 'cli-sessions-v2-router', endpoint: 'delete' },
              extra: {
                session_id,
                cloud_agent_session_id: session.cloud_agent_session_id,
              },
            });
            throw new TRPCError({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Cloud Agent could not confirm session deletion',
              cause: err,
            });
          }
          // Session not found in cloud-agent DO — already gone, continue with DB cleanup.
        }
      }

      // Delegate DB deletion (including child sessions) and ingest DO/cache cleanup
      // to the session-ingest worker. The call is mapped like every other
      // session-ingest call: a budget expiry is a retryable upstream answer, not
      // an internal defect.
      try {
        if (!session) {
          // A generic hosted DELETE commits its operation in the shared ledger before the session
          // row disappears. A retry answers from that record; it never forwards another delete.
          const [hostedDelete] = await db
            .select({
              status: operation_ledgers.status,
              outcomeCode: operation_ledgers.outcome_code,
              organizationId: operation_ledgers.organization_id,
            })
            .from(operation_ledgers)
            .where(
              and(
                eq(operation_ledgers.kilo_user_id, ctx.user.id),
                eq(operation_ledgers.domain, 'session'),
                eq(operation_ledgers.intent, HOSTED_DELETE_INTENT),
                eq(operation_ledgers.operation_key, hostedDeleteOperationKey(session_id))
              )
            )
            .limit(1);
          if (hostedDelete !== undefined) {
            // The ledger names the tenant the deletion ran in. A personal-only bearer must not
            // learn an organization deletion's status or failure code.
            if (hostedDelete.organizationId !== null) {
              if (ctx.userBearerFamily === 'uts') throw sessionNotFound();
              await ensureOrganizationAccess(ctx, hostedDelete.organizationId);
            }
            if (hostedDelete.status === OPERATION_STATUS_FAILED) {
              throw new TRPCError({
                code: 'CONFLICT',
                message: hostedDelete.outcomeCode ?? 'session_deletion_failed',
              });
            }
            return {
              success: true,
              session_id,
              cleanup:
                hostedDelete.status === OPERATION_STATUS_COMPLETED
                  ? ('complete' as const)
                  : ('pending' as const),
            };
          }
          const [retirement] = await db
            .select({ id: cli_session_retirements.session_id })
            .from(cli_session_retirements)
            .where(
              and(
                eq(cli_session_retirements.session_id, session_id),
                eq(cli_session_retirements.kilo_user_id, ctx.user.id)
              )
            )
            .limit(1);
          if (!retirement) throw sessionNotFound();
        }
        // Cloud Agent keeps responsibility for its managed sessions, so only a plain
        // personal row is eligible for the scoped browser bearer.
        const credential =
          session &&
          (session.cloud_agent_session_id !== null ||
            session.cloud_agent_session_scope_id !== null ||
            session.cloud_agent_worktree_id !== null)
            ? ctx.user.id
            : await sessionIngestUserCredential(ctx, session?.organization_id ?? null, 'delete');
        const ingestDelete =
          scopedManagedCloudId === undefined
            ? deleteSessionIngest(session_id, credential)
            : deleteSessionIngest(session_id, credential, {
                personalCloudSessionId: scopedManagedCloudId,
              });
        const ingestCleanup = await ingestDelete.catch(async (error: unknown) => {
          if (!session || !(error instanceof TRPCError) || error.code !== 'NOT_FOUND') throw error;
          const [remaining] = await db
            .select({ id: cli_sessions_v2.session_id })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.session_id, session_id),
                eq(cli_sessions_v2.kilo_user_id, ctx.user.id)
              )
            )
            .limit(1);
          if (remaining) throw error;
          return 'pending' as const;
        });
        if (ingestCleanup === 'pending') cleanup = 'pending';
      } catch (err) {
        // `deleteSession` raises its own `TRPCError` for the worker's workspace
        // conflicts (409). The client reads that code and message to cascade into
        // deleting the workspace, so forward it unchanged; only a transport
        // failure is mapped.
        if (err instanceof TRPCError) throw err;
        throw sessionIngestTrpcError('Failed to delete session', err);
      }

      return { success: true, session_id, cleanup };
    }),

  /**
   * Rename a V2 session by updating its title.
   *
   * After a successful DB write, best-effort notify the owning CLI via
   * session-ingest (Next `after` — rename response never fails on notify errors).
   */
  rename: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(RenameSessionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { session_id, title } = input;
      const session = await getSessionWithAccessCheck(session_id, ctx);

      const [updated] = await db
        .update(cli_sessions_v2)
        .set({ title, updated_at: session.updated_at })
        .where(
          and(
            eq(cli_sessions_v2.session_id, session_id),
            eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
            // Constrain the write to the tenant the access check authorized, so a session that
            // moved tenants between the check and this update is not renamed across tenants.
            session.organization_id === null
              ? isNull(cli_sessions_v2.organization_id)
              : eq(cli_sessions_v2.organization_id, session.organization_id)
          )
        )
        .returning({ title: cli_sessions_v2.title });

      if (!updated) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Session not found',
        });
      }

      if (session.cloud_agent_worktree_id)
        queueWorkspaceUpdates({ userId: ctx.user.id, organizationId: session.organization_id }, [
          session.cloud_agent_worktree_id,
        ]);
      // Input title is validated non-empty; DB column is nullable so prefer input for notify.
      // The rename is already committed: a refused or failed notify is reported, never undone.
      after(async () => {
        try {
          await notifyCliSessionRenamed({
            sessionId: session_id,
            title,
            organizationId: session.organization_id,
            credential: await sessionIngestUserCredential(
              ctx,
              session.organization_id,
              'renameNotify'
            ),
          });
        } catch (error) {
          const failure = renameNotifyFailure(error);
          captureException(failure.report, {
            tags: {
              source: 'cli-sessions-v2-router',
              endpoint: 'rename-notify',
              ...failure.tags,
            },
            extra: { sessionId: session_id },
          });
        }
      });

      return { title: updated.title };
    }),

  /**
   * Share a V2 session by issuing an opaque JWT share token.
   *
   * Delegates to the session-ingest worker, which rotates the public
   * capability. Each call issues a fresh share generation and invalidates the
   * previous link.
   */
  share: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(ShareSessionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { session_id, ...shareOptions } = input;
      const session = await getSessionWithAccessCheck(session_id, ctx);
      const credential = await sessionIngestUserCredential(ctx, session.organization_id, 'share');

      try {
        const result = await shareSessionIngest(session_id, credential, shareOptions);
        /* Both the token and the capability: the app compares the capability it
         created with the one a later read reports, so a client can tell its own
         link from one made elsewhere. */
        return { share_token: result.share_token, public_id: result.public_id };
      } catch (error) {
        if (error instanceof SessionShareTooLargeError) {
          throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: error.message, cause: error });
        }
        // The selected UTS arm keeps the worker's meaning: an auth denial is
        // UNAUTHORIZED and a 503 is retryable with its Retry-After.
        if (
          error instanceof SessionIngestAuthDeniedError ||
          error instanceof SessionIngestUnavailableError
        ) {
          throw sessionIngestTrpcError('Failed to share session', error);
        }
        captureException(error, {
          tags: { source: 'cli-sessions-v2-router', endpoint: 'share' },
          extra: { session_id },
        });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to share session',
          cause: error,
        });
      }
    }),

  /**
   * Revoke a V2 session's public share link.
   *
   * Owner-only, matching the session-ingest worker. A missing or inaccessible
   * session is NOT_FOUND. Worker 404 is mapped the same way.
   */
  unshare: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, utsOrganizationBound: true })
    .input(UnshareSessionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { session_id } = input;
      const session = await getSessionWithAccessCheck(session_id, ctx);
      const credential = await sessionIngestUserCredential(ctx, session.organization_id, 'share');

      try {
        await unshareSessionIngest(session_id, credential);
        return { success: true as const };
      } catch (error) {
        if (error instanceof Error && error.message === 'Session not found') {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });
        }
        // The selected UTS arm keeps the worker's meaning: an auth denial is
        // UNAUTHORIZED and a 503 is retryable with its Retry-After.
        if (
          error instanceof SessionIngestAuthDeniedError ||
          error instanceof SessionIngestUnavailableError
        ) {
          throw sessionIngestTrpcError('Failed to unshare session', error);
        }
        captureException(error, {
          tags: { source: 'cli-sessions-v2-router', endpoint: 'unshare' },
          extra: { session_id },
        });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to unshare session',
          cause: error,
        });
      }
    }),

  /**
   * Read a publicly shared session by its share token.
   *
   * The token is the capability: every caller holding it may read the
   * transcript, which is exactly the rule the public `/s/<token>` web page
   * applies. The read is therefore not owner-scoped — an owned session id is
   * never accepted here, only the opaque token issued by `share`.
   *
   * An expired, revoked, rotated-out, or unknown token is NOT_FOUND. Clients
   * treat that code as terminal: it is the dead-link state, not a failure to
   * retry. A token whose snapshot read fails keeps its metadata and reports
   * `transcriptUnavailable`, so a transient upstream fault never reads as a
   * revoked link.
   */
  getSharedSession: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.cloudAgentSessionsRead })
    .input(GetSharedSessionInputSchema)
    .query(async ({ input }) => {
      let shared: Awaited<ReturnType<typeof fetchSharedSession>>;
      try {
        shared = await fetchSharedSession(
          input.share_token,
          input.cursor === undefined && input.limit === undefined
            ? undefined
            : { cursor: input.cursor, limit: input.limit }
        );
      } catch (error) {
        // A stalled worker or a worker 503 is retryable upstream unavailability,
        // matching the other session-ingest procedures instead of reporting an
        // internal server error for an expected outage.
        if (
          error instanceof ServiceFetchTimeoutError ||
          error instanceof SessionIngestUnavailableError
        ) {
          throw sessionIngestTrpcError('Failed to fetch shared session', error);
        }
        throw error;
      }
      if (!shared) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Shared session not found' });
      }
      return shared;
    }),
});
