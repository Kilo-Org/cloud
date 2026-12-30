import type { CodeReviewTerminalReason } from '@kilocode/db/schema-types';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';

export const OWNERSHIP_TYPES = ['all', 'personal', 'organization'] as const;
export type OwnershipType = (typeof OWNERSHIP_TYPES)[number];
export type CodeReviewOwnership = Exclude<OwnershipType, 'all'>;

export type CodeReviewWaitTimeRow = {
  day: string;
  ownershipType: CodeReviewOwnership;
  avgSeconds: number;
  p50Seconds: number;
  p95Seconds: number;
  count: number;
};

export const RETRY_ACCOUNTING_MODES = ['final_outcome', 'all_attempts'] as const;
export type RetryAccountingMode = (typeof RETRY_ACCOUNTING_MODES)[number];

export function isAllAttemptsMode(mode: RetryAccountingMode | undefined | null): boolean {
  return mode === 'all_attempts';
}

export function getRetryAccountingUnitLabel(
  mode: RetryAccountingMode | undefined | null
): 'attempts' | 'reviews' {
  return isAllAttemptsMode(mode) ? 'attempts' : 'reviews';
}

/**
 * Display label for each structured terminal reason.
 *
 * cloud-agent-next sends a structured `failure` ({ stage, code, subtype }) on
 * the status callback, and the callback maps it onto `terminal_reason`
 * (see apps/web/src/lib/code-reviews/terminal-reason-from-failure.ts). Reading
 * that column is exact, so it is consulted before any message matching.
 *
 * Reasons deliberately absent are listed in
 * UNLABELLED_CODE_REVIEW_TERMINAL_REASONS so the partition of the canonical
 * enum is explicit and stays exhaustive at compile time.
 */
export const UNLABELLED_CODE_REVIEW_TERMINAL_REASONS = [
  'user_cancelled',
  'pull_request_closed',
  'superseded',
  'interrupted',
  'sandbox_error',
  'unknown',
] as const satisfies readonly CodeReviewTerminalReason[];

export type UnlabelledCodeReviewTerminalReason =
  (typeof UNLABELLED_CODE_REVIEW_TERMINAL_REASONS)[number];

export const CODE_REVIEW_TERMINAL_REASON_LABELS = {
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
  review_summary_not_published: 'Summary Not Published',
} as const satisfies Record<
  | Exclude<CodeReviewTerminalReason, UnlabelledCodeReviewTerminalReason>
  | 'repeated_repository_clone_timeout',
  string
>;

export type TerminalReasonLabel =
  (typeof CODE_REVIEW_TERMINAL_REASON_LABELS)[keyof typeof CODE_REVIEW_TERMINAL_REASON_LABELS];

/** Fallback buckets for rows without a structured terminal reason. */
export const CODE_REVIEW_FALLBACK_ERROR_CATEGORIES = {
  sandboxCapacity: 'Sandbox Capacity',
  sandboxConnection: 'Sandbox Connection',
  rateLimited: 'Rate Limited',
  timeout: 'Timeout',
  contextWindowExceeded: 'Context Window Exceeded',
  authPermissionError: 'Auth / Permission Error',
  notFound: 'Not Found',
  upstreamServerError: 'Upstream Server Error',
  networkError: 'Network Error',
  parseError: 'Parse Error',
  deliveryFailure: 'Delivery Failure',
  actionRequired: 'Action Required',
  sandboxError: 'Sandbox Error',
  interrupted: 'Interrupted',
  unknownError: 'Unknown Error',
  other: 'Other',
} as const;

type FallbackErrorCategoryMap = typeof CODE_REVIEW_FALLBACK_ERROR_CATEGORIES;
export type FallbackErrorCategory = FallbackErrorCategoryMap[keyof FallbackErrorCategoryMap];

export type CodeReviewErrorCategory = TerminalReasonLabel | FallbackErrorCategory;

export const CODE_REVIEW_EXPORT_BASE_COLUMNS = [
  'id',
  'ownership_type',
  'org_id',
  'user_id',
  'repo',
  'pr_number',
  'pr_title',
  'pr_author',
  'status',
  'error_message',
  'terminal_reason',
  'started_at',
  'completed_at',
  'created_at',
  'session_id',
] as const;

export const CODE_REVIEW_EXPORT_MAX_ROWS = 10_000;
export const CODE_REVIEW_EXPORT_PAGE_SIZE = 500;

export type CodeReviewExportCursor = {
  createdAt: string;
  id: string;
  attemptNumber?: number;
};

export const CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS = [
  'attempt_id',
  'attempt_number',
  'retry_of_attempt_id',
  'retry_reason',
  'attempt_status',
  'attempt_error_message',
  'attempt_terminal_reason',
  'attempt_session_id',
  'attempt_cli_session_id',
  'attempt_started_at',
  'attempt_completed_at',
] as const;

export type CodeReviewExportBaseColumn = (typeof CODE_REVIEW_EXPORT_BASE_COLUMNS)[number];
export type CodeReviewExportAttemptColumn = (typeof CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS)[number];

export type CodeReviewExportBaseRow = {
  id: string;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  repo_full_name: string | null;
  pr_number: number | null;
  pr_title: string | null;
  pr_author: string | null;
  status: string | null;
  error_message: string | null;
  terminal_reason: string | null;
  started_at: Date | string | null;
  completed_at: Date | string | null;
  created_at: Date | string | null;
  session_id: string | null;
};

export type CodeReviewExportAttemptFields = {
  attempt_id?: string | null;
  attempt_number?: number | null;
  retry_of_attempt_id?: string | null;
  retry_reason?: string | null;
  attempt_status?: string | null;
  attempt_error_message?: string | null;
  attempt_terminal_reason?: string | null;
  attempt_session_id?: string | null;
  attempt_cli_session_id?: string | null;
  attempt_started_at?: Date | string | null;
  attempt_completed_at?: Date | string | null;
};

export type CodeReviewExportRow = CodeReviewExportBaseRow & CodeReviewExportAttemptFields;

export type CodeReviewOutcomeCounts = {
  completed: number;
  failed: number;
  cancelled: number;
  interrupted: number;
  billingErrors: number;
};

export type CodeReviewTerminalRates = {
  billingRate: number;
  successRate: number;
  failureRate: number;
  cancelledRate: number;
};

/**
 * Compute outcome rates over terminal states only
 * (completed + failed + interrupted + cancelled + billingErrors), excluding in-progress reviews.
 */
export function computeCodeReviewTerminalRates(
  counts: CodeReviewOutcomeCounts
): CodeReviewTerminalRates {
  const terminalCount =
    counts.completed + counts.failed + counts.cancelled + counts.interrupted + counts.billingErrors;

  if (terminalCount === 0) {
    return { billingRate: 0, successRate: 0, failureRate: 0, cancelledRate: 0 };
  }

  return {
    billingRate: (counts.billingErrors / terminalCount) * 100,
    successRate: (counts.completed / terminalCount) * 100,
    failureRate: ((counts.failed + counts.interrupted) / terminalCount) * 100,
    cancelledRate: (counts.cancelled / terminalCount) * 100,
  };
}

export type CodeReviewOverviewStats = {
  totalReviews: number;
  retryAccountingMode?: RetryAccountingMode;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  interruptedCount: number;
  inProgressCount: number;
  billingErrorCount: number;
  billingRate: number;
  successRate: number;
  failureRate: number;
  cancelledRate: number;
  avgDurationSeconds: number;
  waitStartedCount: number;
  avgWaitSeconds: number;
  p95WaitSeconds: number;
  p99WaitSeconds: number;
  maxWaitSeconds: number;
  waitWithinFiveMinuteRate: number;
};

export type CodeReviewPerformanceRow = {
  day: string;
  avgSeconds: number;
  p50Seconds: number;
  p90Seconds: number;
  count: number;
};

export type CodeReviewErrorCategoryData = {
  category: CodeReviewErrorCategory;
  count: number;
  firstOccurrence: string;
  lastOccurrence: string;
};

export type CodeReviewErrorDetailData = {
  errorType: string;
  category: CodeReviewErrorCategory;
  count: number;
  firstOccurrence: string;
  lastOccurrence: string;
};

export type CodeReviewErrorAnalysisData = {
  categories: CodeReviewErrorCategoryData[];
  details: CodeReviewErrorDetailData[];
};

export type CodeReviewQueueHealthData = {
  pendingReviewCount: number;
  pendingOverFiveMinutesCount: number;
  oldestPendingAgeSeconds: number;
  staleQueuedClaimCount: number;
  runningOverNinetyMinutesCount: number;
  ownersWithWaitingReviewsCount: number;
};
