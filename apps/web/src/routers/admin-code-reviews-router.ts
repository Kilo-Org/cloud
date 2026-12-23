import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import * as z from 'zod';
import { sql, and, gte, lt, eq, isNotNull, desc, ilike, or, inArray, type SQL } from 'drizzle-orm';
import {
  nonTerminalCodeReviewStatusListSql,
  reconsiderableCodeReviewWorkCondition,
  staleQueuedCodeReviewCutoffSql,
  staleRunningCodeReviewCutoffSql,
} from '@/lib/code-reviews/dispatch/dispatch-constants';
import { CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS } from '@kilocode/worker-utils/cloud-agent-next-client';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  organizationActionTarget,
  recordAdminAction,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

function billingErrorCondition(terminalReasonColumn: PgColumn, errorMessageColumn: PgColumn): SQL {
  return (
    or(
      eq(terminalReasonColumn, 'billing'),
      ...CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS.map(pattern =>
        ilike(errorMessageColumn, `%${pattern}%`)
      )
    ) ?? sql`false`
  );
}

function excludeBillingErrorCondition(
  terminalReasonColumn: PgColumn,
  errorMessageColumn: PgColumn
): SQL {
  return (
    and(
      sql`COALESCE(${terminalReasonColumn}, '') <> 'billing'`,
      ...CLOUD_AGENT_NEXT_BILLING_ERROR_PATTERNS.map(
        pattern => sql`COALESCE(${errorMessageColumn}, '') NOT ILIKE ${`%${pattern}%`}`
      )
    ) ?? sql`true`
  );
}

const isBillingError = billingErrorCondition(
  cloud_agent_code_reviews.terminal_reason,
  cloud_agent_code_reviews.error_message
);

const isBillingAttemptError = billingErrorCondition(
  cloud_agent_code_review_attempts.terminal_reason,
  cloud_agent_code_review_attempts.error_message
);

const isModelNotFound = sql`(
  ${cloud_agent_code_reviews.terminal_reason} = 'model_not_found'
  OR ${cloud_agent_code_reviews.error_message} ILIKE '%model not found%'
)`;

const isModelNotFoundAttempt = sql`(
  ${cloud_agent_code_review_attempts.terminal_reason} = 'model_not_found'
  OR ${cloud_agent_code_review_attempts.error_message} ILIKE '%model not found%'
)`;

const excludeBillingErrors = excludeBillingErrorCondition(
  cloud_agent_code_reviews.terminal_reason,
  cloud_agent_code_reviews.error_message
);

const excludeBillingAttemptErrors = excludeBillingErrorCondition(
  cloud_agent_code_review_attempts.terminal_reason,
  cloud_agent_code_review_attempts.error_message
);

const excludeModelNotFound = sql`COALESCE(${cloud_agent_code_reviews.terminal_reason}, '') <> 'model_not_found'
  AND COALESCE(${cloud_agent_code_reviews.error_message}, '') NOT ILIKE '%model not found%'`;

const excludeModelNotFoundAttempt = sql`COALESCE(${cloud_agent_code_review_attempts.terminal_reason}, '') <> 'model_not_found'
  AND COALESCE(${cloud_agent_code_review_attempts.error_message}, '') NOT ILIKE '%model not found%'`;

/**
 * Display label for each structured terminal reason.
 *
 * cloud-agent-next sends a structured `failure` ({ stage, code, subtype }) on
 * the status callback, and the callback now maps it onto `terminal_reason`
 * (see apps/web/src/lib/code-reviews/terminal-reason-from-failure.ts). Reading
 * that column is exact, so it is consulted before any message matching.
 *
 * Reasons deliberately absent (user_cancelled, superseded) are not failures and
 * never reach this expression.
 */
const TERMINAL_REASON_LABELS: Record<string, string> = {
  github_installation_required: 'Action Required',
  [GITHUB_IP_ALLOW_LIST_ERROR]: 'Action Required',
  gitlab_project_access_required: 'Action Required',
  byok_invalid_key: 'Action Required',
  selected_model_unavailable: 'Action Required',
  billing: 'Billing',
  account_blocked: 'Account Blocked',
  compute_account_limit_reached: 'Compute Account Limit Reached',
  model_not_found: 'Model Not Found',
  model_catalog_unavailable: 'Model Catalog Unavailable',
  model_variant_unsupported: 'Model Variant Unsupported',
  organization_unavailable: 'Organization Unavailable',
  workspace_capacity: 'Sandbox Capacity',
  sandbox_connection: 'Sandbox Connection',
  container_shutdown: 'Container Shutdown',
  abandoned: 'Abandoned (reaped)',
  assistant_rate_limited: 'Rate Limited',
  // Named by owner rather than by the internal `providerOwnership` value.
  // "managed key" required knowing that 'managed' means Kilo's own credential,
  // which is the wrong thing to have to recall while triaging: one of these
  // should page us and the other should not.
  assistant_rate_limited_byok: 'Rate Limited (customer key)',
  assistant_rate_limited_managed: 'Rate Limited (Kilo key)',
  assistant_chatgpt_usage_limit: 'ChatGPT Usage Limit (customer plan)',
  assistant_account_quota_exceeded: 'Account Quota Reached',
  assistant_unavailable: 'Assistant Unavailable',
  assistant_provider_disconnect: 'Assistant Provider Disconnect',
  assistant_gateway_unavailable: 'Assistant Gateway Unavailable',
  assistant_timeout: 'Assistant Timeout',
  assistant_unauthorized: 'Assistant Unauthorized',
  assistant_invalid_request: 'Assistant Invalid Request',
  assistant_invalid_request_byok: 'Request Rejected (customer provider)',
  assistant_context_limit: 'Assistant Context Limit',
  assistant_output_limit: 'Assistant Output Limit',
  assistant_content_filter: 'Assistant Content Filter',
  assistant_structured_output: 'Assistant Structured Output',
  assistant_failed: 'Assistant Error',
  assistant_no_reply: 'Assistant No Reply',
  wrapper_failed: 'Agent Wrapper Failure',
  runtime_startup_failed: 'Runtime Startup Failure',
  delivery_failed: 'Delivery Failure',
  workspace_setup_failed: 'Workspace Setup Failure',
  repository_clone_failed: 'Repository Clone Failure',
  repository_auth_failed: 'Repository Auth Failure',
  repository_checkout_failed: 'Repository Checkout Failure',
  repeated_repository_clone_timeout: 'Repository Clone Failure',
  session_import_failed: 'Session Import Failure',
  setup_command_failed: 'Setup Command Failure',
  timeout: 'Timeout',
  upstream_error: 'Upstream Server Error',
};

/**
 * Categorize failures into high-level buckets.
 *
 * Structured `terminal_reason` wins. The message patterns below are a fallback
 * for rows written before the callback consumed `failure.code` — they are
 * intentionally not being extended, since new rows no longer need them.
 * Pattern matching is ordered from most-specific to least-specific.
 */
function buildErrorCategoryExpr(terminalReasonColumn: PgColumn, errorMessageColumn: PgColumn) {
  // Inlined as literals rather than bound parameters: this expression appears in
  // both SELECT and GROUP BY, and parameter placeholders are renumbered per
  // position, so Postgres would no longer recognize the two as the same
  // expression. Both sides are compile-time constants from TERMINAL_REASON_LABELS,
  // and quotes are doubled so a label containing an apostrophe stays safe.
  const literal = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);
  const reasonCases = Object.entries(TERMINAL_REASON_LABELS).map(
    ([reason, label]) =>
      sql`WHEN ${terminalReasonColumn} = ${literal(reason)} THEN ${literal(label)}`
  );

  // Bare HTTP status codes need word boundaries. `LIKE '%429%'` matches the
  // digits anywhere, so a session id, byte count, duration or timestamp
  // containing 429 was bucketed as Rate Limited, and '%500%' caught things like
  // "5000 tokens". `\y` is the Postgres regex word boundary, so 429 matches in
  // "HTTP 429" but not in "4290", "14290" or "req_429abc".
  // Inlined for the same reason as the reason labels above: this expression is
  // used in both SELECT and GROUP BY, and bound parameters are renumbered by
  // position, so Postgres would stop treating the two as the same expression.
  // The pattern is built from a number literal, so there is nothing to escape.
  const httpStatus = (code: number) => sql`${errorMessageColumn} ~ ${sql.raw(`'\\y${code}\\y'`)}`;
  const anyHttpStatus = (...codes: number[]) =>
    sql.join(
      codes.map(code => httpStatus(code)),
      sql.raw(' OR ')
    );

  return sql<string>`CASE
  ${sql.join(reasonCases, sql.raw(' '))}
  WHEN ${errorMessageColumn} LIKE '%sandbox storage full%' OR ${errorMessageColumn} LIKE '%admission rejected%' OR ${errorMessageColumn} LIKE '%storage full%' THEN 'Sandbox Capacity'
  WHEN ${errorMessageColumn} LIKE '%connect to the sandbox%' OR ${errorMessageColumn} LIKE '%Sandbox connection failed%' OR ${errorMessageColumn} LIKE '%container shut down%' THEN 'Sandbox Connection'
  WHEN ${errorMessageColumn} ILIKE '%rate limit%' OR ${anyHttpStatus(429)} THEN 'Rate Limited'
  WHEN ${errorMessageColumn} LIKE '%timeout%' OR ${errorMessageColumn} LIKE '%Timeout%' OR ${errorMessageColumn} LIKE '%ETIMEDOUT%' OR ${errorMessageColumn} LIKE '%timed out%' THEN 'Timeout'
  WHEN ${errorMessageColumn} LIKE '%context window%' OR ${errorMessageColumn} LIKE '%token limit%' OR ${errorMessageColumn} LIKE '%too large%' OR ${errorMessageColumn} LIKE '%maximum context length%' THEN 'Context Window Exceeded'
  WHEN ${errorMessageColumn} ILIKE '%authentication%' OR ${errorMessageColumn} ILIKE '%permission%' OR ${anyHttpStatus(401, 403)} THEN 'Auth / Permission Error'
  WHEN ${errorMessageColumn} ILIKE '%not found%' OR ${anyHttpStatus(404)} THEN 'Not Found'
  WHEN ${errorMessageColumn} ILIKE '%internal server%' OR ${anyHttpStatus(500, 502, 503)} THEN 'Upstream Server Error'
  WHEN ${errorMessageColumn} LIKE '%ECONNREFUSED%' OR ${errorMessageColumn} LIKE '%ECONNRESET%' OR ${errorMessageColumn} LIKE '%socket hang up%' OR ${errorMessageColumn} LIKE '%network%' THEN 'Network Error'
  WHEN ${errorMessageColumn} LIKE '%parse%' OR ${errorMessageColumn} LIKE '%JSON%' OR ${errorMessageColumn} LIKE '%unexpected token%' THEN 'Parse Error'
  WHEN ${errorMessageColumn} LIKE '%could not be delivered%' THEN 'Delivery Failure'
  WHEN ${errorMessageColumn} LIKE '%repository_not_installed%' OR ${errorMessageColumn} LIKE '%app installation required%' THEN 'Action Required'
  -- Deliberately last: these two are generic buckets, not causes, and the
  -- patterns above refine them into the specific cause. 'sandbox_error' is the
  -- orchestrator's catch-all for a failed session start (most often Sandbox
  -- Capacity); 'interrupted' is assigned purely from status when nothing else
  -- classified the row, so those rows carry arbitrary error text (rate limits,
  -- timeouts, upstream 5xx from the v1 interrupted-delivery path). Matching
  -- either earlier would mask the specific category.
  WHEN ${terminalReasonColumn} = 'sandbox_error' THEN 'Sandbox Error'
  WHEN ${terminalReasonColumn} = 'interrupted' THEN 'Interrupted'
  WHEN ${errorMessageColumn} IS NULL THEN 'Unknown Error'
  ELSE 'Other'
END`;
}

const errorCategoryExpr = buildErrorCategoryExpr(
  cloud_agent_code_reviews.terminal_reason,
  cloud_agent_code_reviews.error_message
);

const attemptErrorCategoryExpr = buildErrorCategoryExpr(
  cloud_agent_code_review_attempts.terminal_reason,
  cloud_agent_code_review_attempts.error_message
);

const FilterSchemaShape = {
  startDate: z.string().datetime(), // ISO datetime string
  endDate: z.string().datetime(), // ISO datetime string
  userId: z.string().min(1).optional(), // Filter by specific user
  organizationId: z.string().uuid().optional(), // Filter by specific organization
  ownershipType: z.enum(['all', 'personal', 'organization']).optional().default('all'),
  retryAccountingMode: z
    .enum(['final_outcome', 'all_attempts'])
    .optional()
    .default('final_outcome'),
};

type DateIntervalInput = {
  startDate: string;
  endDate: string;
};

const MAX_TELEMETRY_INTERVAL_MS = 90 * 24 * 60 * 60 * 1000;

function hasAscendingDateInterval(input: DateIntervalInput): boolean {
  return new Date(input.startDate).getTime() < new Date(input.endDate).getTime();
}

function hasBoundedDateInterval(input: DateIntervalInput): boolean {
  return (
    new Date(input.endDate).getTime() - new Date(input.startDate).getTime() <=
    MAX_TELEMETRY_INTERVAL_MS
  );
}

const intervalOrderValidation = {
  message: 'Start date must be before end date',
  path: ['endDate'],
};
const intervalLengthValidation = {
  message: 'Date interval cannot exceed 90 days',
  path: ['endDate'],
};

const FilterSchema = z
  .object(FilterSchemaShape)
  .refine(hasAscendingDateInterval, intervalOrderValidation)
  .refine(hasBoundedDateInterval, intervalLengthValidation);
const ErrorSessionsFilterSchema = z
  .object({ ...FilterSchemaShape, errorMessage: z.string().min(1) })
  .refine(hasAscendingDateInterval, intervalOrderValidation)
  .refine(hasBoundedDateInterval, intervalLengthValidation);

type FilterInput = z.infer<typeof FilterSchema>;

/**
 * Helper to build ownership filter conditions.
 *
 * Returns undefined when filtering is "all ownership types" which is intentional -
 * the date range conditions (startDate, endDate) are always required and applied,
 * ensuring queries are bounded even without ownership filters.
 */
function buildOwnershipFilter(
  userId?: string,
  organizationId?: string,
  ownershipType?: 'all' | 'personal' | 'organization'
): SQL | undefined {
  const conditions: SQL[] = [];

  if (userId) {
    conditions.push(eq(cloud_agent_code_reviews.owned_by_user_id, userId));
  }

  if (organizationId) {
    conditions.push(eq(cloud_agent_code_reviews.owned_by_organization_id, organizationId));
  }

  if (!userId && !organizationId && ownershipType && ownershipType !== 'all') {
    if (ownershipType === 'personal') {
      conditions.push(isNotNull(cloud_agent_code_reviews.owned_by_user_id));
    } else if (ownershipType === 'organization') {
      conditions.push(isNotNull(cloud_agent_code_reviews.owned_by_organization_id));
    }
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

const ownershipTypeExpr = sql<string>`CASE WHEN ${cloud_agent_code_reviews.owned_by_organization_id} IS NOT NULL THEN 'organization' ELSE 'personal' END`;
const waitSecondsExpr = sql<number>`EXTRACT(EPOCH FROM (${cloud_agent_code_reviews.started_at} - ${cloud_agent_code_reviews.created_at}))`;
const validStartedWaitCondition = sql`${cloud_agent_code_reviews.started_at} IS NOT NULL AND ${cloud_agent_code_reviews.started_at} >= ${cloud_agent_code_reviews.created_at}`;
const attemptWaitSecondsExpr = sql<number>`EXTRACT(EPOCH FROM (${cloud_agent_code_review_attempts.started_at} - ${cloud_agent_code_review_attempts.created_at}))`;
const validAttemptStartedWaitCondition = sql`${cloud_agent_code_review_attempts.started_at} IS NOT NULL AND ${cloud_agent_code_review_attempts.started_at} >= ${cloud_agent_code_review_attempts.created_at}`;

function accountingCreatedAt(input: FilterInput) {
  return input.retryAccountingMode === 'all_attempts'
    ? cloud_agent_code_review_attempts.created_at
    : cloud_agent_code_reviews.created_at;
}

function accountingDayExpr(input: FilterInput): SQL {
  return sql`DATE_TRUNC('day', ${accountingCreatedAt(input)})`;
}

function buildBaseConditions(input: FilterInput): SQL[] {
  const createdAt = accountingCreatedAt(input);
  const conditions = [gte(createdAt, input.startDate), lt(createdAt, input.endDate)];
  const ownershipFilter = buildOwnershipFilter(
    input.userId,
    input.organizationId,
    input.ownershipType
  );
  if (ownershipFilter) {
    conditions.push(ownershipFilter);
  }

  return conditions;
}

type DashboardOverviewStats = {
  total_reviews: number;
  completed_count: number;
  failed_count: number;
  cancelled_count: number;
  interrupted_count: number;
  in_progress_count: number;
  avg_duration_seconds: number;
  wait_started_count: number;
  avg_wait_seconds: number;
  p95_wait_seconds: number;
  p99_wait_seconds: number;
  max_wait_seconds: number;
  within_5m_wait_count: number;
  billing_error_count: number;
};

type DashboardAggregateRow = DashboardOverviewStats & {
  day: string | null;
  ownership_type: 'personal' | 'organization' | null;
  wait_p50_seconds: number;
  perf_avg_seconds: number;
  perf_p50_seconds: number;
  perf_p90_seconds: number;
  perf_count: number;
};

const EMPTY_DASHBOARD_OVERVIEW: DashboardOverviewStats = {
  total_reviews: 0,
  completed_count: 0,
  failed_count: 0,
  cancelled_count: 0,
  interrupted_count: 0,
  in_progress_count: 0,
  avg_duration_seconds: 0,
  wait_started_count: 0,
  avg_wait_seconds: 0,
  p95_wait_seconds: 0,
  p99_wait_seconds: 0,
  max_wait_seconds: 0,
  within_5m_wait_count: 0,
  billing_error_count: 0,
};

function mapOverviewStats(input: FilterInput, stats: DashboardOverviewStats) {
  const total = Number(stats.total_reviews) || 0;
  const completedCount = Number(stats.completed_count) || 0;
  const failedCount = Number(stats.failed_count) || 0;
  const cancelledCount = Number(stats.cancelled_count) || 0;
  const interruptedCount = Number(stats.interrupted_count) || 0;
  const inProgressCount = Number(stats.in_progress_count) || 0;
  const billingErrorCount = Number(stats.billing_error_count) || 0;
  const waitStartedCount = Number(stats.wait_started_count) || 0;
  const withinFiveMinuteWaitCount = Number(stats.within_5m_wait_count) || 0;

  const terminalCount =
    completedCount + failedCount + interruptedCount + cancelledCount + billingErrorCount;

  return {
    totalReviews: total,
    retryAccountingMode: input.retryAccountingMode,
    completedCount,
    failedCount,
    cancelledCount,
    interruptedCount,
    inProgressCount,
    billingErrorCount,
    billingRate: terminalCount > 0 ? (billingErrorCount / terminalCount) * 100 : 0,
    successRate: terminalCount > 0 ? (completedCount / terminalCount) * 100 : 0,
    failureRate: terminalCount > 0 ? ((failedCount + interruptedCount) / terminalCount) * 100 : 0,
    cancelledRate: terminalCount > 0 ? (cancelledCount / terminalCount) * 100 : 0,
    avgDurationSeconds: Number(stats.avg_duration_seconds) || 0,
    waitStartedCount,
    avgWaitSeconds: Number(stats.avg_wait_seconds) || 0,
    p95WaitSeconds: Number(stats.p95_wait_seconds) || 0,
    p99WaitSeconds: Number(stats.p99_wait_seconds) || 0,
    maxWaitSeconds: Number(stats.max_wait_seconds) || 0,
    waitWithinFiveMinuteRate:
      waitStartedCount > 0 ? (withinFiveMinuteWaitCount / waitStartedCount) * 100 : 0,
  };
}

async function getDashboardAggregateData(input: FilterInput) {
  const conditions = buildBaseConditions(input);
  const dayExpr = accountingDayExpr(input);
  const statusTable =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts
      : cloud_agent_code_reviews;
  const billingError =
    input.retryAccountingMode === 'all_attempts' ? isBillingAttemptError : isBillingError;
  const excludeBilling =
    input.retryAccountingMode === 'all_attempts'
      ? excludeBillingAttemptErrors
      : excludeBillingErrors;
  const excludeModelUnavailable =
    input.retryAccountingMode === 'all_attempts'
      ? excludeModelNotFoundAttempt
      : excludeModelNotFound;
  const modelUnavailable =
    input.retryAccountingMode === 'all_attempts' ? isModelNotFoundAttempt : isModelNotFound;
  const durationStartedAt =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts.started_at
      : cloud_agent_code_reviews.started_at;
  const durationCompletedAt =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts.completed_at
      : cloud_agent_code_reviews.completed_at;
  const waitCondition =
    input.retryAccountingMode === 'all_attempts'
      ? validAttemptStartedWaitCondition
      : validStartedWaitCondition;
  const waitSeconds =
    input.retryAccountingMode === 'all_attempts' ? attemptWaitSecondsExpr : waitSecondsExpr;
  const waitCreatedAt =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts.created_at
      : cloud_agent_code_reviews.created_at;
  const waitStartedAt =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts.started_at
      : cloud_agent_code_reviews.started_at;

  const durationExpr = sql`EXTRACT(EPOCH FROM (${durationCompletedAt}::timestamp - ${durationStartedAt}::timestamp))`;
  const performanceCondition = sql`${statusTable.status} = 'completed' AND ${durationCompletedAt} IS NOT NULL AND ${durationStartedAt} IS NOT NULL`;
  const groupingSets = sql`GROUPING SETS ((${dayExpr}), (${dayExpr}, ${ownershipTypeExpr}), (${ownershipTypeExpr}), ())`;

  const query = db
    .select({
      day: sql<string | null>`${dayExpr}::date::text`,
      ownership_type: sql<'personal' | 'organization' | null>`${ownershipTypeExpr}`,
      total_reviews: sql<number>`COUNT(*)`,
      completed_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'completed')`,
      failed_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${excludeBilling} AND ${excludeModelUnavailable})`,
      cancelled_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'cancelled' OR (${statusTable.status} = 'failed' AND ${modelUnavailable}))`,
      interrupted_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'interrupted')`,
      in_progress_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} IN (${nonTerminalCodeReviewStatusListSql()}))`,
      avg_duration_seconds: sql<number>`AVG(${durationExpr}) FILTER (WHERE ${durationCompletedAt} IS NOT NULL AND ${durationStartedAt} IS NOT NULL AND COALESCE(${statusTable.terminal_reason}, '') <> 'abandoned')`,
      wait_started_count: sql<number>`COUNT(*) FILTER (WHERE ${waitCondition})`,
      avg_wait_seconds: sql<number>`AVG(${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      p95_wait_seconds: sql<number>`percentile_cont(0.95) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      p99_wait_seconds: sql<number>`percentile_cont(0.99) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      max_wait_seconds: sql<number>`MAX(${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      within_5m_wait_count: sql<number>`COUNT(*) FILTER (WHERE ${waitCondition} AND ${waitStartedAt} <= ${waitCreatedAt} + INTERVAL '5 minutes')`,
      billing_error_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${billingError})`,
      wait_p50_seconds: sql<number>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      perf_avg_seconds: sql<number>`AVG(${durationExpr}) FILTER (WHERE ${performanceCondition})`,
      perf_p50_seconds: sql<number>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${durationExpr}) FILTER (WHERE ${performanceCondition})`,
      perf_p90_seconds: sql<number>`percentile_cont(0.9) WITHIN GROUP (ORDER BY ${durationExpr}) FILTER (WHERE ${performanceCondition})`,
      perf_count: sql<number>`COUNT(*) FILTER (WHERE ${performanceCondition})`,
    })
    .from(cloud_agent_code_reviews);

  const rows: DashboardAggregateRow[] =
    input.retryAccountingMode === 'all_attempts'
      ? await query
          .innerJoin(
            cloud_agent_code_review_attempts,
            eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
          )
          .where(and(...conditions))
          .groupBy(groupingSets)
      : await query.where(and(...conditions)).groupBy(groupingSets);

  const overviewRow = rows.find(row => row.day === null && row.ownership_type === null);
  const overview = mapOverviewStats(input, overviewRow ?? EMPTY_DASHBOARD_OVERVIEW);

  const dayRows = rows
    .filter(row => row.day !== null && row.ownership_type === null)
    .sort((a, b) => String(a.day).localeCompare(String(b.day)));

  const daily = dayRows.map(row => ({
    day: row.day as string,
    total: Number(row.total_reviews) || 0,
    completed: Number(row.completed_count) || 0,
    failed: Number(row.failed_count) || 0,
    cancelled: Number(row.cancelled_count) || 0,
    interrupted: Number(row.interrupted_count) || 0,
    inProgress: Number(row.in_progress_count) || 0,
    billingErrors: Number(row.billing_error_count) || 0,
  }));

  const performance = dayRows
    .filter(row => (Number(row.perf_count) || 0) > 0)
    .map(row => ({
      day: row.day as string,
      avgSeconds: Number(row.perf_avg_seconds) || 0,
      p50Seconds: Number(row.perf_p50_seconds) || 0,
      p90Seconds: Number(row.perf_p90_seconds) || 0,
      count: Number(row.perf_count) || 0,
    }));

  const waitTime = rows
    .filter(
      row =>
        row.day !== null && row.ownership_type !== null && (Number(row.wait_started_count) || 0) > 0
    )
    .sort((a, b) => {
      const dayCompare = String(a.day).localeCompare(String(b.day));
      if (dayCompare !== 0) return dayCompare;
      return String(a.ownership_type).localeCompare(String(b.ownership_type));
    })
    .map(row => ({
      day: row.day as string,
      ownershipType: row.ownership_type as 'personal' | 'organization',
      avgSeconds: Number(row.avg_wait_seconds) || 0,
      p50Seconds: Number(row.wait_p50_seconds) || 0,
      p95Seconds: Number(row.p95_wait_seconds) || 0,
      count: Number(row.wait_started_count) || 0,
    }));

  const ownershipBreakdown = rows
    .filter(row => row.day === null && row.ownership_type !== null)
    .sort((a, b) => String(a.ownership_type).localeCompare(String(b.ownership_type)))
    .map(row => ({
      type: row.ownership_type as 'personal' | 'organization',
      count: Number(row.total_reviews) || 0,
      completed: Number(row.completed_count) || 0,
      failed: Number(row.failed_count) || 0,
      waitStartedCount: Number(row.wait_started_count) || 0,
      avgWaitSeconds: Number(row.avg_wait_seconds) || 0,
      p95WaitSeconds: Number(row.p95_wait_seconds) || 0,
    }));

  return { overview, daily, performance, waitTime, ownershipBreakdown };
}

async function getQueueHealthStatsData(input: FilterInput) {
  const ownershipFilter = buildOwnershipFilter(
    input.userId,
    input.organizationId,
    input.ownershipType
  );
  const staleQueuedCutoff = staleQueuedCodeReviewCutoffSql();
  const staleRunningCutoff = staleRunningCodeReviewCutoffSql();
  const waitingOwnerCondition = reconsiderableCodeReviewWorkCondition(staleQueuedCutoff);
  const liveQueueCondition = sql`(
    ${waitingOwnerCondition}
    OR (
      ${cloud_agent_code_reviews.status} = 'running'
      AND COALESCE(
        ${cloud_agent_code_reviews.started_at},
        ${cloud_agent_code_reviews.updated_at},
        ${cloud_agent_code_reviews.created_at}
      ) < ${staleRunningCutoff}
    )
  )`;

  const query = db
    .select({
      pending_review_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'pending')`,
      pending_over_five_minutes_count: sql<number>`COUNT(*) FILTER (
        WHERE ${cloud_agent_code_reviews.status} = 'pending'
          AND ${cloud_agent_code_reviews.created_at} < ${staleQueuedCutoff}
      )`,
      oldest_pending_age_seconds: sql<number>`COALESCE(
        MAX(EXTRACT(EPOCH FROM (now() - ${cloud_agent_code_reviews.created_at}))) FILTER (
          WHERE ${cloud_agent_code_reviews.status} = 'pending'
        ),
        0
      )`,
      stale_queued_claim_count: sql<number>`COUNT(*) FILTER (
        WHERE ${cloud_agent_code_reviews.status} = 'queued'
          AND ${cloud_agent_code_reviews.updated_at} < ${staleQueuedCutoff}
      )`,
      running_over_ninety_minutes_count: sql<number>`COUNT(*) FILTER (
        WHERE ${cloud_agent_code_reviews.status} = 'running'
          AND COALESCE(
            ${cloud_agent_code_reviews.started_at},
            ${cloud_agent_code_reviews.updated_at},
            ${cloud_agent_code_reviews.created_at}
          ) < ${staleRunningCutoff}
      )`,
      owners_with_waiting_reviews_count: sql<number>`COUNT(DISTINCT CASE
        WHEN ${cloud_agent_code_reviews.owned_by_organization_id} IS NOT NULL
          THEN CONCAT('org:', ${cloud_agent_code_reviews.owned_by_organization_id}::text)
        ELSE CONCAT('user:', ${cloud_agent_code_reviews.owned_by_user_id})
      END) FILTER (WHERE ${waitingOwnerCondition})`,
    })
    .from(cloud_agent_code_reviews);

  const queueHealthCondition = ownershipFilter
    ? and(liveQueueCondition, ownershipFilter)
    : liveQueueCondition;
  const result = await query.where(queueHealthCondition);
  const stats = result[0];

  return {
    pendingReviewCount: Number(stats?.pending_review_count) || 0,
    pendingOverFiveMinutesCount: Number(stats?.pending_over_five_minutes_count) || 0,
    oldestPendingAgeSeconds: Number(stats?.oldest_pending_age_seconds) || 0,
    staleQueuedClaimCount: Number(stats?.stale_queued_claim_count) || 0,
    runningOverNinetyMinutesCount: Number(stats?.running_over_ninety_minutes_count) || 0,
    ownersWithWaitingReviewsCount: Number(stats?.owners_with_waiting_reviews_count) || 0,
  };
}

async function getCancellationAnalysisData(input: FilterInput) {
  const createdAt = accountingCreatedAt(input);
  const statusTable =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts
      : cloud_agent_code_reviews;
  const modelUnavailable =
    input.retryAccountingMode === 'all_attempts' ? isModelNotFoundAttempt : isModelNotFound;

  const conditions = [
    sql`(${statusTable.status} = 'cancelled' OR (${statusTable.status} = 'failed' AND ${modelUnavailable}))`,
    ...buildBaseConditions(input),
  ] as SQL[];

  const cancellationReasonExpr = sql<string>`CASE
    WHEN ${statusTable.terminal_reason} = 'model_not_found' OR ${statusTable.error_message} ILIKE '%model not found%' THEN 'Model no longer available'
    WHEN ${statusTable.terminal_reason} = 'superseded' OR ${statusTable.error_message} ILIKE '%superseded%' THEN 'Superseded by new commit'
    WHEN ${statusTable.error_message} ILIKE '%stream timeout%' THEN 'Stream timeout'
    WHEN ${statusTable.terminal_reason} = 'user_cancelled' OR ${statusTable.error_message} ILIKE '%cancelled%' OR ${statusTable.error_message} ILIKE '%canceled%' THEN 'Explicitly cancelled'
    WHEN ${statusTable.error_message} ILIKE '%killed%' OR ${statusTable.error_message} ILIKE '%sigkill%' OR ${statusTable.error_message} ILIKE '%sigterm%' THEN 'Process killed'
    WHEN ${statusTable.terminal_reason} = 'interrupted' OR ${statusTable.error_message} ILIKE '%interrupted%' THEN 'User interrupted'
    WHEN ${statusTable.error_message} IS NULL THEN 'No reason provided'
    ELSE 'Other'
  END`;

  const query = db
    .select({
      reason: cancellationReasonExpr,
      count: sql<number>`COUNT(*)`,
      first_occurrence: sql<string>`MIN(${createdAt})::text`,
      last_occurrence: sql<string>`MAX(${createdAt})::text`,
    })
    .from(cloud_agent_code_reviews);

  const reasons =
    input.retryAccountingMode === 'all_attempts'
      ? await query
          .innerJoin(
            cloud_agent_code_review_attempts,
            eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
          )
          .where(and(...conditions))
          .groupBy(cancellationReasonExpr)
          .orderBy(desc(sql`COUNT(*)`))
      : await query
          .where(and(...conditions))
          .groupBy(cancellationReasonExpr)
          .orderBy(desc(sql`COUNT(*)`));

  return reasons.map(row => ({
    reason: row.reason,
    count: Number(row.count) || 0,
    firstOccurrence: row.first_occurrence,
    lastOccurrence: row.last_occurrence,
  }));
}

async function getErrorAnalysisData(input: FilterInput) {
  const createdAt = accountingCreatedAt(input);
  const statusTable =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts
      : cloud_agent_code_reviews;
  const errorCategory =
    input.retryAccountingMode === 'all_attempts' ? attemptErrorCategoryExpr : errorCategoryExpr;
  const errorMessageColumn =
    input.retryAccountingMode === 'all_attempts'
      ? cloud_agent_code_review_attempts.error_message
      : cloud_agent_code_reviews.error_message;
  const excludeBilling =
    input.retryAccountingMode === 'all_attempts'
      ? excludeBillingAttemptErrors
      : excludeBillingErrors;
  const excludeModelUnavailable =
    input.retryAccountingMode === 'all_attempts'
      ? excludeModelNotFoundAttempt
      : excludeModelNotFound;

  const conditions = [
    eq(statusTable.status, 'failed'),
    excludeBilling,
    excludeModelUnavailable,
    ...buildBaseConditions(input),
  ] as SQL[];

  const rawSubstring = sql`SUBSTRING(${errorMessageColumn} FROM 1 FOR 200)`;
  // Aggregate once over failed rows, then roll up categories and cut off the
  // top details inside PostgreSQL. Keeping the detail LIMIT in SQL bounds the
  // result set even when messages carry dynamic IDs, and computing category
  // MIN/MAX over native timestamptz values avoids lexicographic ordering bugs
  // when the session timezone changes UTC offset across DST.
  const { rows } = await db.execute<{
    kind: 'category' | 'detail';
    error_type: string | null;
    category: string;
    count: string;
    first_occurrence: string;
    last_occurrence: string;
  }>(sql`
    WITH grouped AS (
      SELECT
        COALESCE(${rawSubstring}, 'Unknown Error') AS error_type,
        ${errorCategory} AS category,
        COUNT(*) AS error_count,
        MIN(${createdAt}) AS first_occurrence,
        MAX(${createdAt}) AS last_occurrence
      FROM ${cloud_agent_code_reviews}
      ${
        input.retryAccountingMode === 'all_attempts'
          ? sql`INNER JOIN ${cloud_agent_code_review_attempts}
              ON ${cloud_agent_code_review_attempts.code_review_id} = ${cloud_agent_code_reviews.id}`
          : sql``
      }
      WHERE ${and(...conditions)}
      GROUP BY ${rawSubstring}, ${errorCategory}
    ),
    categories AS (
      SELECT
        NULL::text AS error_type,
        category,
        SUM(error_count) AS error_count,
        MIN(first_occurrence) AS first_occurrence,
        MAX(last_occurrence) AS last_occurrence
      FROM grouped
      GROUP BY category
    ),
    top_details AS (
      SELECT error_type, category, error_count, first_occurrence, last_occurrence
      FROM grouped
      ORDER BY error_count DESC, error_type ASC, category ASC
      LIMIT 50
    )
    SELECT
      'category'::text AS kind,
      error_type,
      category,
      error_count AS count,
      first_occurrence::text,
      last_occurrence::text
    FROM categories
    UNION ALL
    SELECT
      'detail'::text AS kind,
      error_type,
      category,
      error_count AS count,
      first_occurrence::text,
      last_occurrence::text
    FROM top_details
  `);

  const categories = rows
    .filter(row => row.kind === 'category')
    .map(row => ({
      category: row.category,
      count: Number(row.count) || 0,
      firstOccurrence: row.first_occurrence,
      lastOccurrence: row.last_occurrence,
    }))
    .sort((a, b) => b.count - a.count);

  const details = rows
    .filter(row => row.kind === 'detail')
    .map(row => ({
      errorType: row.error_type ?? 'Unknown Error',
      category: row.category,
      count: Number(row.count) || 0,
      firstOccurrence: row.first_occurrence,
      lastOccurrence: row.last_occurrence,
    }))
    .sort((a, b) => b.count - a.count);

  return { categories, details };
}

async function getTopUsersData(input: FilterInput) {
  if (input.userId) {
    return [];
  }
  const baseConditions = buildBaseConditions(input);
  const rows =
    input.retryAccountingMode === 'all_attempts'
      ? await db
          .select({
            user_id: cloud_agent_code_reviews.owned_by_user_id,
            email: kilocode_users.google_user_email,
            name: kilocode_users.google_user_name,
            review_count: sql<number>`COUNT(*)`,
            completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_review_attempts.status} = 'completed')`,
          })
          .from(cloud_agent_code_reviews)
          .innerJoin(
            cloud_agent_code_review_attempts,
            eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
          )
          .leftJoin(
            kilocode_users,
            eq(cloud_agent_code_reviews.owned_by_user_id, kilocode_users.id)
          )
          .where(and(isNotNull(cloud_agent_code_reviews.owned_by_user_id), ...baseConditions))
          .groupBy(
            cloud_agent_code_reviews.owned_by_user_id,
            kilocode_users.google_user_email,
            kilocode_users.google_user_name
          )
          .orderBy(desc(sql`COUNT(*)`))
          .limit(10)
      : await db
          .select({
            user_id: cloud_agent_code_reviews.owned_by_user_id,
            email: kilocode_users.google_user_email,
            name: kilocode_users.google_user_name,
            review_count: sql<number>`COUNT(*)`,
            completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'completed')`,
          })
          .from(cloud_agent_code_reviews)
          .leftJoin(
            kilocode_users,
            eq(cloud_agent_code_reviews.owned_by_user_id, kilocode_users.id)
          )
          .where(and(isNotNull(cloud_agent_code_reviews.owned_by_user_id), ...baseConditions))
          .groupBy(
            cloud_agent_code_reviews.owned_by_user_id,
            kilocode_users.google_user_email,
            kilocode_users.google_user_name
          )
          .orderBy(desc(sql`COUNT(*)`))
          .limit(10);
  return rows.map(row => ({
    userId: row.user_id,
    email: row.email,
    name: row.name,
    reviewCount: Number(row.review_count) || 0,
    completedCount: Number(row.completed_count) || 0,
  }));
}

async function getTopOrgsData(input: FilterInput) {
  if (input.organizationId) {
    return [];
  }
  const baseConditions = buildBaseConditions(input);
  const rows =
    input.retryAccountingMode === 'all_attempts'
      ? await db
          .select({
            org_id: cloud_agent_code_reviews.owned_by_organization_id,
            org_name: organizations.name,
            org_plan: organizations.plan,
            review_count: sql<number>`COUNT(*)`,
            completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_review_attempts.status} = 'completed')`,
          })
          .from(cloud_agent_code_reviews)
          .innerJoin(
            cloud_agent_code_review_attempts,
            eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
          )
          .leftJoin(
            organizations,
            eq(cloud_agent_code_reviews.owned_by_organization_id, organizations.id)
          )
          .where(
            and(isNotNull(cloud_agent_code_reviews.owned_by_organization_id), ...baseConditions)
          )
          .groupBy(
            cloud_agent_code_reviews.owned_by_organization_id,
            organizations.name,
            organizations.plan
          )
          .orderBy(desc(sql`COUNT(*)`))
          .limit(10)
      : await db
          .select({
            org_id: cloud_agent_code_reviews.owned_by_organization_id,
            org_name: organizations.name,
            org_plan: organizations.plan,
            review_count: sql<number>`COUNT(*)`,
            completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'completed')`,
          })
          .from(cloud_agent_code_reviews)
          .leftJoin(
            organizations,
            eq(cloud_agent_code_reviews.owned_by_organization_id, organizations.id)
          )
          .where(
            and(isNotNull(cloud_agent_code_reviews.owned_by_organization_id), ...baseConditions)
          )
          .groupBy(
            cloud_agent_code_reviews.owned_by_organization_id,
            organizations.name,
            organizations.plan
          )
          .orderBy(desc(sql`COUNT(*)`))
          .limit(10);
  return rows.map(row => ({
    orgId: row.org_id,
    name: row.org_name,
    plan: row.org_plan,
    reviewCount: Number(row.review_count) || 0,
    completedCount: Number(row.completed_count) || 0,
  }));
}

export const adminCodeReviewsRouter = createTRPCRouter({
  getQueueHealthStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const ownershipFilter = buildOwnershipFilter(
      input.userId,
      input.organizationId,
      input.ownershipType
    );
    const staleQueuedCutoff = staleQueuedCodeReviewCutoffSql();
    const staleRunningCutoff = staleRunningCodeReviewCutoffSql();
    const waitingOwnerCondition = reconsiderableCodeReviewWorkCondition(staleQueuedCutoff);
    const liveQueueCondition = sql`(
      ${waitingOwnerCondition}
      OR (
        ${cloud_agent_code_reviews.status} = 'running'
        AND COALESCE(
          ${cloud_agent_code_reviews.started_at},
          ${cloud_agent_code_reviews.updated_at},
          ${cloud_agent_code_reviews.created_at}
        ) < ${staleRunningCutoff}
      )
    )`;

    const query = db
      .select({
        pending_review_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'pending')`,
        pending_over_five_minutes_count: sql<number>`COUNT(*) FILTER (
          WHERE ${cloud_agent_code_reviews.status} = 'pending'
            AND ${cloud_agent_code_reviews.created_at} < ${staleQueuedCutoff}
        )`,
        oldest_pending_age_seconds: sql<number>`COALESCE(
          MAX(EXTRACT(EPOCH FROM (now() - ${cloud_agent_code_reviews.created_at}))) FILTER (
            WHERE ${cloud_agent_code_reviews.status} = 'pending'
          ),
          0
        )`,
        stale_queued_claim_count: sql<number>`COUNT(*) FILTER (
          WHERE ${cloud_agent_code_reviews.status} = 'queued'
            AND ${cloud_agent_code_reviews.updated_at} < ${staleQueuedCutoff}
        )`,
        running_over_ninety_minutes_count: sql<number>`COUNT(*) FILTER (
          WHERE ${cloud_agent_code_reviews.status} = 'running'
            AND COALESCE(
              ${cloud_agent_code_reviews.started_at},
              ${cloud_agent_code_reviews.updated_at},
              ${cloud_agent_code_reviews.created_at}
            ) < ${staleRunningCutoff}
        )`,
        owners_with_waiting_reviews_count: sql<number>`COUNT(DISTINCT CASE
          WHEN ${cloud_agent_code_reviews.owned_by_organization_id} IS NOT NULL
            THEN CONCAT('org:', ${cloud_agent_code_reviews.owned_by_organization_id}::text)
          ELSE CONCAT('user:', ${cloud_agent_code_reviews.owned_by_user_id})
        END) FILTER (WHERE ${waitingOwnerCondition})`,
      })
      .from(cloud_agent_code_reviews);

    const queueHealthCondition = ownershipFilter
      ? and(liveQueueCondition, ownershipFilter)
      : liveQueueCondition;
    const result = await query.where(queueHealthCondition);
    const stats = result[0];

    return {
      pendingReviewCount: Number(stats?.pending_review_count) || 0,
      pendingOverFiveMinutesCount: Number(stats?.pending_over_five_minutes_count) || 0,
      oldestPendingAgeSeconds: Number(stats?.oldest_pending_age_seconds) || 0,
      staleQueuedClaimCount: Number(stats?.stale_queued_claim_count) || 0,
      runningOverNinetyMinutesCount: Number(stats?.running_over_ninety_minutes_count) || 0,
      ownersWithWaitingReviewsCount: Number(stats?.owners_with_waiting_reviews_count) || 0,
    };
  }),

  getOverviewStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const conditions = buildBaseConditions(input);
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const billingError =
      input.retryAccountingMode === 'all_attempts' ? isBillingAttemptError : isBillingError;
    const excludeBilling =
      input.retryAccountingMode === 'all_attempts'
        ? excludeBillingAttemptErrors
        : excludeBillingErrors;
    const excludeModelUnavailable =
      input.retryAccountingMode === 'all_attempts'
        ? excludeModelNotFoundAttempt
        : excludeModelNotFound;
    const modelUnavailable =
      input.retryAccountingMode === 'all_attempts' ? isModelNotFoundAttempt : isModelNotFound;
    const durationStartedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.started_at
        : cloud_agent_code_reviews.started_at;
    const durationCompletedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.completed_at
        : cloud_agent_code_reviews.completed_at;
    const waitCondition =
      input.retryAccountingMode === 'all_attempts'
        ? validAttemptStartedWaitCondition
        : validStartedWaitCondition;
    const waitSeconds =
      input.retryAccountingMode === 'all_attempts' ? attemptWaitSecondsExpr : waitSecondsExpr;
    const waitCreatedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.created_at
        : cloud_agent_code_reviews.created_at;
    const waitStartedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.started_at
        : cloud_agent_code_reviews.started_at;

    const query = db
      .select({
        total_reviews: sql<number>`COUNT(*)`,
        completed_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'completed')`,
        // Exclude billing errors from system failure count — they get their own KPI
        failed_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${excludeBilling} AND ${excludeModelUnavailable})`,
        cancelled_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'cancelled' OR (${statusTable.status} = 'failed' AND ${modelUnavailable}))`,
        interrupted_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'interrupted')`,
        in_progress_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} IN (${nonTerminalCodeReviewStatusListSql()}))`,
        // Reaped reviews get completed_at stamped at reap time, ~48h+ after they
        // started, so a handful of them would dominate an average built from
        // minutes-long real runs. They are closures, not measurements.
        avg_duration_seconds: sql<number>`AVG(EXTRACT(EPOCH FROM (${durationCompletedAt}::timestamp - ${durationStartedAt}::timestamp))) FILTER (WHERE ${durationCompletedAt} IS NOT NULL AND ${durationStartedAt} IS NOT NULL AND COALESCE(${statusTable.terminal_reason}, '') <> 'abandoned')`,
        wait_started_count: sql<number>`COUNT(*) FILTER (WHERE ${waitCondition})`,
        avg_wait_seconds: sql<number>`AVG(${waitSeconds}) FILTER (WHERE ${waitCondition})`,
        p95_wait_seconds: sql<number>`percentile_cont(0.95) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
        p99_wait_seconds: sql<number>`percentile_cont(0.99) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
        max_wait_seconds: sql<number>`MAX(${waitSeconds}) FILTER (WHERE ${waitCondition})`,
        within_5m_wait_count: sql<number>`COUNT(*) FILTER (WHERE ${waitCondition} AND ${waitStartedAt} <= ${waitCreatedAt} + INTERVAL '5 minutes')`,
        // Billing errors (402): not system failures, not cancellations — separate bucket
        billing_error_count: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${billingError})`,
      })
      .from(cloud_agent_code_reviews);

    const result =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
        : await query.where(and(...conditions));

    const stats = result[0];
    const total = Number(stats.total_reviews) || 0;
    const completedCount = Number(stats.completed_count) || 0;
    const failedCount = Number(stats.failed_count) || 0;
    const cancelledCount = Number(stats.cancelled_count) || 0;
    const interruptedCount = Number(stats.interrupted_count) || 0;
    const inProgressCount = Number(stats.in_progress_count) || 0;
    const billingErrorCount = Number(stats.billing_error_count) || 0;
    const waitStartedCount = Number(stats.wait_started_count) || 0;
    const withinFiveMinuteWaitCount = Number(stats.within_5m_wait_count) || 0;

    // Calculate rates over terminal states only (completed, failed, interrupted, cancelled, billing errors)
    // In-progress states (pending, queued, running) are excluded as they haven't finished yet
    // billingErrorCount is excluded from failedCount but included in terminal count
    const terminalCount =
      completedCount + failedCount + interruptedCount + cancelledCount + billingErrorCount;

    return {
      totalReviews: total,
      retryAccountingMode: input.retryAccountingMode,
      completedCount,
      failedCount,
      cancelledCount,
      interruptedCount,
      inProgressCount,
      billingErrorCount,
      billingRate: terminalCount > 0 ? (billingErrorCount / terminalCount) * 100 : 0,
      successRate: terminalCount > 0 ? (completedCount / terminalCount) * 100 : 0,
      failureRate: terminalCount > 0 ? ((failedCount + interruptedCount) / terminalCount) * 100 : 0,
      cancelledRate: terminalCount > 0 ? (cancelledCount / terminalCount) * 100 : 0,
      avgDurationSeconds: Number(stats.avg_duration_seconds) || 0,
      waitStartedCount,
      avgWaitSeconds: Number(stats.avg_wait_seconds) || 0,
      p95WaitSeconds: Number(stats.p95_wait_seconds) || 0,
      p99WaitSeconds: Number(stats.p99_wait_seconds) || 0,
      maxWaitSeconds: Number(stats.max_wait_seconds) || 0,
      waitWithinFiveMinuteRate:
        waitStartedCount > 0 ? (withinFiveMinuteWaitCount / waitStartedCount) * 100 : 0,
    };
  }),

  getDailyStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const conditions = buildBaseConditions(input);
    const dayExpr = accountingDayExpr(input);
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const billingError =
      input.retryAccountingMode === 'all_attempts' ? isBillingAttemptError : isBillingError;
    const excludeBilling =
      input.retryAccountingMode === 'all_attempts'
        ? excludeBillingAttemptErrors
        : excludeBillingErrors;
    const excludeModelUnavailable =
      input.retryAccountingMode === 'all_attempts'
        ? excludeModelNotFoundAttempt
        : excludeModelNotFound;
    const modelUnavailable =
      input.retryAccountingMode === 'all_attempts' ? isModelNotFoundAttempt : isModelNotFound;

    const query = db
      .select({
        day: sql<string>`${dayExpr}::date::text`,
        total: sql<number>`COUNT(*)`,
        completed: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'completed')`,
        failed: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${excludeBilling} AND ${excludeModelUnavailable})`,
        cancelled: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'cancelled' OR (${statusTable.status} = 'failed' AND ${modelUnavailable}))`,
        interrupted: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'interrupted')`,
        in_progress: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} IN (${nonTerminalCodeReviewStatusListSql()}))`,
        billing_errors: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${billingError})`,
      })
      .from(cloud_agent_code_reviews);

    const result =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(dayExpr)
            .orderBy(dayExpr)
        : await query
            .where(and(...conditions))
            .groupBy(dayExpr)
            .orderBy(dayExpr);

    return result.map(row => ({
      day: row.day,
      total: Number(row.total) || 0,
      completed: Number(row.completed) || 0,
      failed: Number(row.failed) || 0,
      cancelled: Number(row.cancelled) || 0,
      interrupted: Number(row.interrupted) || 0,
      inProgress: Number(row.in_progress) || 0,
      billingErrors: Number(row.billing_errors) || 0,
    }));
  }),

  getCancellationAnalysis: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const createdAt = accountingCreatedAt(input);
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;

    const modelUnavailable =
      input.retryAccountingMode === 'all_attempts' ? isModelNotFoundAttempt : isModelNotFound;

    const conditions = [
      sql`(${statusTable.status} = 'cancelled' OR (${statusTable.status} = 'failed' AND ${modelUnavailable}))`,
      ...buildBaseConditions(input),
    ] as SQL[];

    const cancellationReasonExpr = sql<string>`CASE
      WHEN ${statusTable.terminal_reason} = 'model_not_found' OR ${statusTable.error_message} ILIKE '%model not found%' THEN 'Model no longer available'
      WHEN ${statusTable.terminal_reason} = 'superseded' OR ${statusTable.error_message} ILIKE '%superseded%' THEN 'Superseded by new commit'
      WHEN ${statusTable.error_message} ILIKE '%stream timeout%' THEN 'Stream timeout'
      WHEN ${statusTable.terminal_reason} = 'user_cancelled' OR ${statusTable.error_message} ILIKE '%cancelled%' OR ${statusTable.error_message} ILIKE '%canceled%' THEN 'Explicitly cancelled'
      WHEN ${statusTable.error_message} ILIKE '%killed%' OR ${statusTable.error_message} ILIKE '%sigkill%' OR ${statusTable.error_message} ILIKE '%sigterm%' THEN 'Process killed'
      WHEN ${statusTable.terminal_reason} = 'interrupted' OR ${statusTable.error_message} ILIKE '%interrupted%' THEN 'User interrupted'
      WHEN ${statusTable.error_message} IS NULL THEN 'No reason provided'
      ELSE 'Other'
    END`;

    const query = db
      .select({
        reason: cancellationReasonExpr,
        count: sql<number>`COUNT(*)`,
        first_occurrence: sql<string>`MIN(${createdAt})::text`,
        last_occurrence: sql<string>`MAX(${createdAt})::text`,
      })
      .from(cloud_agent_code_reviews);

    const reasons =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(cancellationReasonExpr)
            .orderBy(desc(sql`COUNT(*)`))
        : await query
            .where(and(...conditions))
            .groupBy(cancellationReasonExpr)
            .orderBy(desc(sql`COUNT(*)`));

    return reasons.map(row => ({
      reason: row.reason,
      count: Number(row.count) || 0,
      firstOccurrence: row.first_occurrence,
      lastOccurrence: row.last_occurrence,
    }));
  }),

  getErrorAnalysis: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const createdAt = accountingCreatedAt(input);
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const errorCategory =
      input.retryAccountingMode === 'all_attempts' ? attemptErrorCategoryExpr : errorCategoryExpr;
    const errorMessageColumn =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.error_message
        : cloud_agent_code_reviews.error_message;
    const excludeBilling =
      input.retryAccountingMode === 'all_attempts'
        ? excludeBillingAttemptErrors
        : excludeBillingErrors;
    const excludeModelUnavailable =
      input.retryAccountingMode === 'all_attempts'
        ? excludeModelNotFoundAttempt
        : excludeModelNotFound;

    const conditions = [
      eq(statusTable.status, 'failed'),
      excludeBilling,
      excludeModelUnavailable,
      ...buildBaseConditions(input),
    ] as SQL[];

    const categorizedQuery = db
      .select({
        category: errorCategory,
        count: sql<number>`COUNT(*)`,
        first_occurrence: sql<string>`MIN(${createdAt})::text`,
        last_occurrence: sql<string>`MAX(${createdAt})::text`,
      })
      .from(cloud_agent_code_reviews);

    const categorized =
      input.retryAccountingMode === 'all_attempts'
        ? await categorizedQuery
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(errorCategory)
            .orderBy(desc(sql`COUNT(*)`))
        : await categorizedQuery
            .where(and(...conditions))
            .groupBy(errorCategory)
            .orderBy(desc(sql`COUNT(*)`));

    const errorTypeExpr = sql<string>`COALESCE(SUBSTRING(${errorMessageColumn} FROM 1 FOR 200), 'Unknown Error')`;
    const rawQuery = db
      .select({
        error_type: errorTypeExpr,
        category: errorCategory,
        count: sql<number>`COUNT(*)`,
        first_occurrence: sql<string>`MIN(${createdAt})::text`,
        last_occurrence: sql<string>`MAX(${createdAt})::text`,
      })
      .from(cloud_agent_code_reviews);

    const raw =
      input.retryAccountingMode === 'all_attempts'
        ? await rawQuery
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(sql`SUBSTRING(${errorMessageColumn} FROM 1 FOR 200)`, errorCategory)
            .orderBy(desc(sql`COUNT(*)`), errorTypeExpr, errorCategory)
            .limit(50)
        : await rawQuery
            .where(and(...conditions))
            .groupBy(sql`SUBSTRING(${errorMessageColumn} FROM 1 FOR 200)`, errorCategory)
            .orderBy(desc(sql`COUNT(*)`), errorTypeExpr, errorCategory)
            .limit(50);

    return {
      categories: categorized.map(row => ({
        category: row.category,
        count: Number(row.count) || 0,
        firstOccurrence: row.first_occurrence,
        lastOccurrence: row.last_occurrence,
      })),
      details: raw.map(row => ({
        errorType: row.error_type,
        category: row.category,
        count: Number(row.count) || 0,
        firstOccurrence: row.first_occurrence,
        lastOccurrence: row.last_occurrence,
      })),
    };
  }),

  getErrorSessions: adminProcedure.input(ErrorSessionsFilterSchema).query(async ({ input }) => {
    const { errorMessage } = input;
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const errorMessageColumn =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.error_message
        : cloud_agent_code_reviews.error_message;
    const excludeBilling =
      input.retryAccountingMode === 'all_attempts'
        ? excludeBillingAttemptErrors
        : excludeBillingErrors;
    const excludeModelUnavailable =
      input.retryAccountingMode === 'all_attempts'
        ? excludeModelNotFoundAttempt
        : excludeModelNotFound;

    const conditions = [
      eq(statusTable.status, 'failed'),
      excludeBilling,
      excludeModelUnavailable,
      eq(
        sql`COALESCE(SUBSTRING(${errorMessageColumn} FROM 1 FOR 200), 'Unknown Error')`,
        errorMessage
      ),
      ...buildBaseConditions(input),
    ] as SQL[];

    const query = db
      .select({
        review_id: cloud_agent_code_reviews.id,
        session_id:
          input.retryAccountingMode === 'all_attempts'
            ? cloud_agent_code_review_attempts.session_id
            : cloud_agent_code_reviews.session_id,
        cli_session_id:
          input.retryAccountingMode === 'all_attempts'
            ? cloud_agent_code_review_attempts.cli_session_id
            : cloud_agent_code_reviews.cli_session_id,
        attempt_id:
          input.retryAccountingMode === 'all_attempts'
            ? cloud_agent_code_review_attempts.id
            : sql<string | null>`NULL`,
        attempt_number:
          input.retryAccountingMode === 'all_attempts'
            ? cloud_agent_code_review_attempts.attempt_number
            : sql<number | null>`NULL`,
        user_id: cloud_agent_code_reviews.owned_by_user_id,
        org_id: cloud_agent_code_reviews.owned_by_organization_id,
        error_message: errorMessageColumn,
        created_at:
          input.retryAccountingMode === 'all_attempts'
            ? cloud_agent_code_review_attempts.created_at
            : cloud_agent_code_reviews.created_at,
        repo_full_name: cloud_agent_code_reviews.repo_full_name,
        pr_number: cloud_agent_code_reviews.pr_number,
      })
      .from(cloud_agent_code_reviews);

    const rows =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .orderBy(desc(cloud_agent_code_review_attempts.created_at))
            .limit(20)
        : await query
            .where(and(...conditions))
            .orderBy(desc(cloud_agent_code_reviews.created_at))
            .limit(20);

    return rows.map(row => ({
      reviewId: row.review_id,
      sessionId: row.session_id,
      cliSessionId: row.cli_session_id,
      attemptId: input.retryAccountingMode === 'all_attempts' ? row.attempt_id : null,
      attemptNumber: input.retryAccountingMode === 'all_attempts' ? row.attempt_number : null,
      userId: row.user_id,
      orgId: row.org_id,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      repoFullName: row.repo_full_name,
      prNumber: row.pr_number,
    }));
  }),

  // Get user segmentation (note: this doesn't use filters since it shows top users/orgs for selection)
  getUserSegmentation: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const { userId, organizationId } = input;
    const baseConditions = buildBaseConditions(input);
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const excludeBilling =
      input.retryAccountingMode === 'all_attempts'
        ? excludeBillingAttemptErrors
        : excludeBillingErrors;
    const excludeModelUnavailable =
      input.retryAccountingMode === 'all_attempts'
        ? excludeModelNotFoundAttempt
        : excludeModelNotFound;
    const waitCondition =
      input.retryAccountingMode === 'all_attempts'
        ? validAttemptStartedWaitCondition
        : validStartedWaitCondition;
    const waitSeconds =
      input.retryAccountingMode === 'all_attempts' ? attemptWaitSecondsExpr : waitSecondsExpr;

    const ownershipBreakdownQuery = db
      .select({
        ownership_type: ownershipTypeExpr,
        count: sql<number>`COUNT(*)`,
        completed: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'completed')`,
        failed: sql<number>`COUNT(*) FILTER (WHERE ${statusTable.status} = 'failed' AND ${excludeBilling} AND ${excludeModelUnavailable})`,
        wait_started_count: sql<number>`COUNT(*) FILTER (WHERE ${waitCondition})`,
        avg_wait_seconds: sql<number>`AVG(${waitSeconds}) FILTER (WHERE ${waitCondition})`,
        p95_wait_seconds: sql<number>`percentile_cont(0.95) WITHIN GROUP (ORDER BY ${waitSeconds}) FILTER (WHERE ${waitCondition})`,
      })
      .from(cloud_agent_code_reviews);

    const ownershipBreakdown =
      input.retryAccountingMode === 'all_attempts'
        ? await ownershipBreakdownQuery
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...baseConditions))
            .groupBy(ownershipTypeExpr)
        : await ownershipBreakdownQuery.where(and(...baseConditions)).groupBy(ownershipTypeExpr);

    const topUsers = userId
      ? []
      : input.retryAccountingMode === 'all_attempts'
        ? await db
            .select({
              user_id: cloud_agent_code_reviews.owned_by_user_id,
              email: kilocode_users.google_user_email,
              name: kilocode_users.google_user_name,
              review_count: sql<number>`COUNT(*)`,
              completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_review_attempts.status} = 'completed')`,
            })
            .from(cloud_agent_code_reviews)
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .leftJoin(
              kilocode_users,
              eq(cloud_agent_code_reviews.owned_by_user_id, kilocode_users.id)
            )
            .where(and(isNotNull(cloud_agent_code_reviews.owned_by_user_id), ...baseConditions))
            .groupBy(
              cloud_agent_code_reviews.owned_by_user_id,
              kilocode_users.google_user_email,
              kilocode_users.google_user_name
            )
            .orderBy(desc(sql`COUNT(*)`))
            .limit(10)
        : await db
            .select({
              user_id: cloud_agent_code_reviews.owned_by_user_id,
              email: kilocode_users.google_user_email,
              name: kilocode_users.google_user_name,
              review_count: sql<number>`COUNT(*)`,
              completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'completed')`,
            })
            .from(cloud_agent_code_reviews)
            .leftJoin(
              kilocode_users,
              eq(cloud_agent_code_reviews.owned_by_user_id, kilocode_users.id)
            )
            .where(and(isNotNull(cloud_agent_code_reviews.owned_by_user_id), ...baseConditions))
            .groupBy(
              cloud_agent_code_reviews.owned_by_user_id,
              kilocode_users.google_user_email,
              kilocode_users.google_user_name
            )
            .orderBy(desc(sql`COUNT(*)`))
            .limit(10);

    const topOrgs = organizationId
      ? []
      : input.retryAccountingMode === 'all_attempts'
        ? await db
            .select({
              org_id: cloud_agent_code_reviews.owned_by_organization_id,
              org_name: organizations.name,
              org_plan: organizations.plan,
              review_count: sql<number>`COUNT(*)`,
              completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_review_attempts.status} = 'completed')`,
            })
            .from(cloud_agent_code_reviews)
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .leftJoin(
              organizations,
              eq(cloud_agent_code_reviews.owned_by_organization_id, organizations.id)
            )
            .where(
              and(isNotNull(cloud_agent_code_reviews.owned_by_organization_id), ...baseConditions)
            )
            .groupBy(
              cloud_agent_code_reviews.owned_by_organization_id,
              organizations.name,
              organizations.plan
            )
            .orderBy(desc(sql`COUNT(*)`))
            .limit(10)
        : await db
            .select({
              org_id: cloud_agent_code_reviews.owned_by_organization_id,
              org_name: organizations.name,
              org_plan: organizations.plan,
              review_count: sql<number>`COUNT(*)`,
              completed_count: sql<number>`COUNT(*) FILTER (WHERE ${cloud_agent_code_reviews.status} = 'completed')`,
            })
            .from(cloud_agent_code_reviews)
            .leftJoin(
              organizations,
              eq(cloud_agent_code_reviews.owned_by_organization_id, organizations.id)
            )
            .where(
              and(isNotNull(cloud_agent_code_reviews.owned_by_organization_id), ...baseConditions)
            )
            .groupBy(
              cloud_agent_code_reviews.owned_by_organization_id,
              organizations.name,
              organizations.plan
            )
            .orderBy(desc(sql`COUNT(*)`))
            .limit(10);

    return {
      ownershipBreakdown: ownershipBreakdown.map(row => ({
        type: row.ownership_type,
        count: Number(row.count) || 0,
        completed: Number(row.completed) || 0,
        failed: Number(row.failed) || 0,
        waitStartedCount: Number(row.wait_started_count) || 0,
        avgWaitSeconds: Number(row.avg_wait_seconds) || 0,
        p95WaitSeconds: Number(row.p95_wait_seconds) || 0,
      })),
      topUsers: topUsers.map(row => ({
        userId: row.user_id,
        email: row.email,
        name: row.name,
        reviewCount: Number(row.review_count) || 0,
        completedCount: Number(row.completed_count) || 0,
      })),
      topOrgs: topOrgs.map(row => ({
        orgId: row.org_id,
        name: row.org_name,
        plan: row.org_plan,
        reviewCount: Number(row.review_count) || 0,
        completedCount: Number(row.completed_count) || 0,
      })),
    };
  }),

  getWaitTimeStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const waitCondition =
      input.retryAccountingMode === 'all_attempts'
        ? validAttemptStartedWaitCondition
        : validStartedWaitCondition;
    const waitSeconds =
      input.retryAccountingMode === 'all_attempts' ? attemptWaitSecondsExpr : waitSecondsExpr;
    const conditions = [...buildBaseConditions(input), waitCondition] as SQL[];

    const dayExpr = accountingDayExpr(input);

    const query = db
      .select({
        day: sql<string>`${dayExpr}::date::text`,
        ownership_type: ownershipTypeExpr,
        avg_seconds: sql<number>`AVG(${waitSeconds})`,
        p50_seconds: sql<number>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${waitSeconds})`,
        p95_seconds: sql<number>`percentile_cont(0.95) WITHIN GROUP (ORDER BY ${waitSeconds})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(cloud_agent_code_reviews);

    const result =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(dayExpr, ownershipTypeExpr)
            .orderBy(dayExpr, ownershipTypeExpr)
        : await query
            .where(and(...conditions))
            .groupBy(dayExpr, ownershipTypeExpr)
            .orderBy(dayExpr, ownershipTypeExpr);

    return result.map(row => ({
      day: row.day,
      ownershipType: row.ownership_type,
      avgSeconds: Number(row.avg_seconds) || 0,
      p50Seconds: Number(row.p50_seconds) || 0,
      p95Seconds: Number(row.p95_seconds) || 0,
      count: Number(row.count) || 0,
    }));
  }),

  getPerformanceStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const statusTable =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts
        : cloud_agent_code_reviews;
    const startedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.started_at
        : cloud_agent_code_reviews.started_at;
    const completedAt =
      input.retryAccountingMode === 'all_attempts'
        ? cloud_agent_code_review_attempts.completed_at
        : cloud_agent_code_reviews.completed_at;

    const conditions = [
      eq(statusTable.status, 'completed'),
      ...buildBaseConditions(input),
      isNotNull(completedAt),
      isNotNull(startedAt),
    ] as SQL[];

    const durationExpr = sql`EXTRACT(EPOCH FROM (${completedAt}::timestamp - ${startedAt}::timestamp))`;
    const dayExpr = accountingDayExpr(input);

    const query = db
      .select({
        day: sql<string>`${dayExpr}::date::text`,
        avg_seconds: sql<number>`AVG(${durationExpr})`,
        p50_seconds: sql<number>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${durationExpr})`,
        p90_seconds: sql<number>`percentile_cont(0.9) WITHIN GROUP (ORDER BY ${durationExpr})`,
        count: sql<number>`COUNT(*)`,
      })
      .from(cloud_agent_code_reviews);

    const result =
      input.retryAccountingMode === 'all_attempts'
        ? await query
            .innerJoin(
              cloud_agent_code_review_attempts,
              eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
            )
            .where(and(...conditions))
            .groupBy(dayExpr)
            .orderBy(dayExpr)
        : await query
            .where(and(...conditions))
            .groupBy(dayExpr)
            .orderBy(dayExpr);

    return result.map(row => ({
      day: row.day,
      avgSeconds: Number(row.avg_seconds) || 0,
      p50Seconds: Number(row.p50_seconds) || 0,
      p90Seconds: Number(row.p90_seconds) || 0,
      count: Number(row.count) || 0,
    }));
  }),

  getExportData: adminProcedure.input(FilterSchema).query(async ({ input, ctx }) => {
    await recordAdminAction(ctx, {
      action: 'code_review.export_data.view',
      target: input.userId
        ? userActionTarget(input.userId)
        : input.organizationId
          ? organizationActionTarget(input.organizationId)
          : null,
      message: 'Viewed code review export data',
      metadata: { retryAccountingMode: input.retryAccountingMode },
    });

    const conditions = buildBaseConditions(input);

    if (input.retryAccountingMode === 'all_attempts') {
      const cappedReviewIds = await db
        .selectDistinct({
          id: cloud_agent_code_reviews.id,
          created_at: cloud_agent_code_reviews.created_at,
        })
        .from(cloud_agent_code_reviews)
        .innerJoin(
          cloud_agent_code_review_attempts,
          eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
        )
        .where(and(...conditions))
        .orderBy(desc(cloud_agent_code_reviews.created_at))
        .limit(10000);

      if (cappedReviewIds.length === 0) {
        return [];
      }

      return await db
        .select({
          id: cloud_agent_code_reviews.id,
          owned_by_organization_id: cloud_agent_code_reviews.owned_by_organization_id,
          owned_by_user_id: cloud_agent_code_reviews.owned_by_user_id,
          repo_full_name: cloud_agent_code_reviews.repo_full_name,
          pr_number: cloud_agent_code_reviews.pr_number,
          pr_title: cloud_agent_code_reviews.pr_title,
          pr_author: cloud_agent_code_reviews.pr_author,
          status: cloud_agent_code_reviews.status,
          error_message: cloud_agent_code_reviews.error_message,
          terminal_reason: cloud_agent_code_reviews.terminal_reason,
          started_at: cloud_agent_code_reviews.started_at,
          completed_at: cloud_agent_code_reviews.completed_at,
          created_at: cloud_agent_code_reviews.created_at,
          session_id: cloud_agent_code_reviews.session_id,
          attempt_id: cloud_agent_code_review_attempts.id,
          attempt_number: cloud_agent_code_review_attempts.attempt_number,
          retry_of_attempt_id: cloud_agent_code_review_attempts.retry_of_attempt_id,
          retry_reason: cloud_agent_code_review_attempts.retry_reason,
          attempt_status: cloud_agent_code_review_attempts.status,
          attempt_error_message: cloud_agent_code_review_attempts.error_message,
          attempt_terminal_reason: cloud_agent_code_review_attempts.terminal_reason,
          attempt_session_id: cloud_agent_code_review_attempts.session_id,
          attempt_cli_session_id: cloud_agent_code_review_attempts.cli_session_id,
          attempt_started_at: cloud_agent_code_review_attempts.started_at,
          attempt_completed_at: cloud_agent_code_review_attempts.completed_at,
        })
        .from(cloud_agent_code_reviews)
        .innerJoin(
          cloud_agent_code_review_attempts,
          eq(cloud_agent_code_review_attempts.code_review_id, cloud_agent_code_reviews.id)
        )
        .where(
          and(
            inArray(
              cloud_agent_code_reviews.id,
              cappedReviewIds.map(row => row.id)
            ),
            ...conditions
          )
        )
        .orderBy(
          desc(cloud_agent_code_reviews.created_at),
          desc(cloud_agent_code_review_attempts.attempt_number)
        );
    }

    return await db
      .select({
        id: cloud_agent_code_reviews.id,
        owned_by_organization_id: cloud_agent_code_reviews.owned_by_organization_id,
        owned_by_user_id: cloud_agent_code_reviews.owned_by_user_id,
        repo_full_name: cloud_agent_code_reviews.repo_full_name,
        pr_number: cloud_agent_code_reviews.pr_number,
        pr_title: cloud_agent_code_reviews.pr_title,
        pr_author: cloud_agent_code_reviews.pr_author,
        status: cloud_agent_code_reviews.status,
        error_message: cloud_agent_code_reviews.error_message,
        terminal_reason: cloud_agent_code_reviews.terminal_reason,
        started_at: cloud_agent_code_reviews.started_at,
        completed_at: cloud_agent_code_reviews.completed_at,
        created_at: cloud_agent_code_reviews.created_at,
        session_id: cloud_agent_code_reviews.session_id,
      })
      .from(cloud_agent_code_reviews)
      .where(and(...conditions))
      .orderBy(desc(cloud_agent_code_reviews.created_at))
      .limit(10000);
  }),

  getDashboardStats: adminProcedure.input(FilterSchema).query(async ({ input }) => {
    const [aggregates, queueHealth, cancellations, errors, topUsers, topOrgs] = await Promise.all([
      getDashboardAggregateData(input),
      getQueueHealthStatsData(input),
      getCancellationAnalysisData(input),
      getErrorAnalysisData(input),
      getTopUsersData(input),
      getTopOrgsData(input),
    ]);

    return {
      queueHealth,
      overview: aggregates.overview,
      daily: aggregates.daily,
      performance: aggregates.performance,
      waitTime: aggregates.waitTime,
      cancellations,
      errors,
      segmentation: {
        ownershipBreakdown: aggregates.ownershipBreakdown,
        topUsers,
        topOrgs,
      },
    };
  }),

  searchUsers: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      const result = await db
        .select({
          id: kilocode_users.id,
          email: kilocode_users.google_user_email,
          name: kilocode_users.google_user_name,
        })
        .from(kilocode_users)
        .where(
          or(
            ilike(kilocode_users.google_user_email, `%${input.query}%`),
            ilike(kilocode_users.google_user_name, `%${input.query}%`),
            eq(kilocode_users.id, input.query)
          )
        )
        .limit(20);

      return result;
    }),

  searchOrganizations: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      const searchTerm = input.query.trim();
      if (!searchTerm) {
        return [];
      }

      const escapedTerm = searchTerm.replace(/[%_\\]/g, '\\$&');
      const ilikePattern = `%${escapedTerm}%`;
      const nameSearchCondition = ilike(organizations.name, ilikePattern);
      const organizationId = z.string().uuid().safeParse(searchTerm);
      const searchCondition = organizationId.success
        ? or(nameSearchCondition, eq(organizations.id, organizationId.data))
        : nameSearchCondition;

      if (!searchCondition) {
        return [];
      }

      const result = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          plan: organizations.plan,
        })
        .from(organizations)
        .where(searchCondition)
        .limit(20);

      return result;
    }),
});
