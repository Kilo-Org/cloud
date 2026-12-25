/**
 * Client-safe contracts shared by admin code-review telemetry on the server
 * (tRPC router) and in the browser (hooks, filters, analytics, CSV export).
 *
 * This module must never import server-only dependencies such as
 * `@kilocode/db` or `drizzle-orm` because client components import it.
 */

export const CODE_REVIEW_OWNERSHIP_TYPES = ['all', 'personal', 'organization'] as const;
export type CodeReviewOwnershipType = (typeof CODE_REVIEW_OWNERSHIP_TYPES)[number];

export const CODE_REVIEW_RETRY_ACCOUNTING_MODES = ['final_outcome', 'all_attempts'] as const;
export type CodeReviewRetryAccountingMode = (typeof CODE_REVIEW_RETRY_ACCOUNTING_MODES)[number];

export type CodeReviewRetryAccountingCopy = {
  isAllAttempts: boolean;
  unitLabel: 'reviews' | 'attempts';
  totalTitle: 'Total Reviews' | 'Total Attempts';
  failureNoun: 'failures' | 'attempt failures';
  sessionsTitle: 'Recent Sessions' | 'Recent Failed Attempts';
  modeDescription: string;
};

/**
 * Exhaustive UI copy for a retry-accounting mode. The `never` default check
 * ensures adding a mode forces every label branch to be updated.
 */
export function getRetryAccountingModeCopy(
  mode: CodeReviewRetryAccountingMode | null | undefined
): CodeReviewRetryAccountingCopy {
  const resolved = mode ?? 'final_outcome';
  switch (resolved) {
    case 'final_outcome':
      return {
        isAllAttempts: false,
        unitLabel: 'reviews',
        totalTitle: 'Total Reviews',
        failureNoun: 'failures',
        sessionsTitle: 'Recent Sessions',
        modeDescription: 'Recovered infra retries count as the final review outcome.',
      };
    case 'all_attempts':
      return {
        isAllAttempts: true,
        unitLabel: 'attempts',
        totalTitle: 'Total Attempts',
        failureNoun: 'attempt failures',
        sessionsTitle: 'Recent Failed Attempts',
        modeDescription: 'Every session attempt is counted separately.',
      };
    default: {
      const exhaustive: never = resolved;
      return exhaustive;
    }
  }
}

export function isAllAttemptsMode(mode: CodeReviewRetryAccountingMode | null | undefined): boolean {
  return getRetryAccountingModeCopy(mode).isAllAttempts;
}

/** Every high-level error category emitted by the admin telemetry query. */
export const CODE_REVIEW_ERROR_CATEGORIES = [
  'Action Required',
  'Billing',
  'Account Blocked',
  'Compute Account Limit Reached',
  'Model Not Found',
  'Model Catalog Unavailable',
  'Model Variant Unsupported',
  'Organization Unavailable',
  'Sandbox Capacity',
  'Sandbox Connection',
  'Container Shutdown',
  'Abandoned (reaped)',
  'Rate Limited',
  'Rate Limited (customer key)',
  'Rate Limited (Kilo key)',
  'ChatGPT Usage Limit (customer plan)',
  'Account Quota Reached',
  'Assistant Unavailable',
  'Assistant Provider Disconnect',
  'Assistant Gateway Unavailable',
  'Assistant Timeout',
  'Assistant Unauthorized',
  'Assistant Invalid Request',
  'Request Rejected (customer provider)',
  'Assistant Context Limit',
  'Assistant Output Limit',
  'Assistant Content Filter',
  'Assistant Structured Output',
  'Assistant Error',
  'Assistant No Reply',
  'Agent Wrapper Failure',
  'Runtime Startup Failure',
  'Delivery Failure',
  'Workspace Setup Failure',
  'Repository Clone Failure',
  'Repository Auth Failure',
  'Repository Checkout Failure',
  'Session Import Failure',
  'Setup Command Failure',
  'Timeout',
  'Upstream Server Error',
  'Context Window Exceeded',
  'Auth / Permission Error',
  'Not Found',
  'Network Error',
  'Parse Error',
  'Sandbox Error',
  'Interrupted',
  'Unknown Error',
  'Other',
] as const;

export type CodeReviewErrorCategory = (typeof CODE_REVIEW_ERROR_CATEGORIES)[number];

/** Exhaustive chart color mapping for every emitted error category. */
export const CODE_REVIEW_ERROR_CATEGORY_COLORS: Record<CodeReviewErrorCategory, string> = {
  'Action Required': 'bg-yellow-500',
  Billing: 'bg-red-600',
  'Account Blocked': 'bg-red-700',
  'Compute Account Limit Reached': 'bg-orange-600',
  'Model Not Found': 'bg-fuchsia-500',
  'Model Catalog Unavailable': 'bg-fuchsia-600',
  'Model Variant Unsupported': 'bg-pink-500',
  'Organization Unavailable': 'bg-rose-500',
  'Sandbox Capacity': 'bg-teal-500',
  'Sandbox Connection': 'bg-cyan-500',
  'Container Shutdown': 'bg-cyan-600',
  'Abandoned (reaped)': 'bg-stone-400',
  'Rate Limited': 'bg-amber-500',
  'Rate Limited (customer key)': 'bg-amber-600',
  'Rate Limited (Kilo key)': 'bg-amber-700',
  'ChatGPT Usage Limit (customer plan)': 'bg-lime-500',
  'Account Quota Reached': 'bg-orange-700',
  'Assistant Unavailable': 'bg-violet-500',
  'Assistant Provider Disconnect': 'bg-violet-600',
  'Assistant Gateway Unavailable': 'bg-purple-600',
  'Assistant Timeout': 'bg-orange-400',
  'Assistant Unauthorized': 'bg-red-400',
  'Assistant Invalid Request': 'bg-pink-600',
  'Request Rejected (customer provider)': 'bg-pink-700',
  'Assistant Context Limit': 'bg-purple-700',
  'Assistant Output Limit': 'bg-fuchsia-700',
  'Assistant Content Filter': 'bg-rose-700',
  'Assistant Structured Output': 'bg-indigo-600',
  'Assistant Error': 'bg-slate-600',
  'Assistant No Reply': 'bg-slate-700',
  'Agent Wrapper Failure': 'bg-zinc-500',
  'Runtime Startup Failure': 'bg-lime-600',
  'Delivery Failure': 'bg-emerald-500',
  'Workspace Setup Failure': 'bg-emerald-600',
  'Repository Clone Failure': 'bg-teal-600',
  'Repository Auth Failure': 'bg-teal-700',
  'Repository Checkout Failure': 'bg-cyan-700',
  'Session Import Failure': 'bg-blue-500',
  'Setup Command Failure': 'bg-blue-600',
  Timeout: 'bg-orange-500',
  'Upstream Server Error': 'bg-rose-600',
  'Context Window Exceeded': 'bg-purple-500',
  'Auth / Permission Error': 'bg-red-500',
  'Not Found': 'bg-slate-500',
  'Network Error': 'bg-sky-500',
  'Parse Error': 'bg-indigo-500',
  'Sandbox Error': 'bg-yellow-600',
  Interrupted: 'bg-stone-500',
  'Unknown Error': 'bg-gray-400',
  Other: 'bg-gray-500',
};

export type CodeReviewOverviewStats = {
  totalReviews: number;
  retryAccountingMode: CodeReviewRetryAccountingMode;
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

export type CodeReviewQueueHealthStats = {
  pendingReviewCount: number;
  pendingOverFiveMinutesCount: number;
  oldestPendingAgeSeconds: number;
  staleQueuedClaimCount: number;
  runningOverNinetyMinutesCount: number;
  ownersWithWaitingReviewsCount: number;
};

export type CodeReviewPerformancePoint = {
  day: string;
  avgSeconds: number;
  p50Seconds: number;
  p90Seconds: number;
  count: number;
};

export type CodeReviewErrorCategoryRow = {
  category: CodeReviewErrorCategory;
  count: number;
  firstOccurrence: string;
  lastOccurrence: string;
};

export type CodeReviewErrorDetailRow = {
  errorType: string;
  category: CodeReviewErrorCategory;
  count: number;
  firstOccurrence: string;
  lastOccurrence: string;
};

export type CodeReviewErrorAnalysis = {
  categories: CodeReviewErrorCategoryRow[];
  details: CodeReviewErrorDetailRow[];
};

export type CodeReviewExportRow = {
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

export type CodeReviewExportCellValue = string | number | null | undefined;

export type CodeReviewExportColumn = {
  header: string;
  accessor: (row: CodeReviewExportRow) => CodeReviewExportCellValue;
};

export const CODE_REVIEW_EXPORT_BASE_COLUMNS: readonly CodeReviewExportColumn[] = [
  { header: 'id', accessor: row => row.id },
  {
    header: 'ownership_type',
    accessor: row => (row.owned_by_organization_id ? 'organization' : 'personal'),
  },
  { header: 'org_id', accessor: row => row.owned_by_organization_id },
  { header: 'user_id', accessor: row => row.owned_by_user_id },
  { header: 'repo', accessor: row => row.repo_full_name },
  { header: 'pr_number', accessor: row => row.pr_number },
  { header: 'pr_title', accessor: row => row.pr_title },
  { header: 'pr_author', accessor: row => row.pr_author },
  { header: 'status', accessor: row => row.status },
  { header: 'error_message', accessor: row => row.error_message },
  { header: 'terminal_reason', accessor: row => row.terminal_reason },
  { header: 'started_at', accessor: row => (row.started_at ? String(row.started_at) : '') },
  { header: 'completed_at', accessor: row => (row.completed_at ? String(row.completed_at) : '') },
  { header: 'created_at', accessor: row => (row.created_at ? String(row.created_at) : '') },
  { header: 'session_id', accessor: row => row.session_id },
];

export const CODE_REVIEW_EXPORT_ATTEMPT_COLUMNS: readonly CodeReviewExportColumn[] = [
  { header: 'attempt_id', accessor: row => row.attempt_id },
  { header: 'attempt_number', accessor: row => row.attempt_number },
  { header: 'retry_of_attempt_id', accessor: row => row.retry_of_attempt_id },
  { header: 'retry_reason', accessor: row => row.retry_reason },
  { header: 'attempt_status', accessor: row => row.attempt_status },
  { header: 'attempt_error_message', accessor: row => row.attempt_error_message },
  { header: 'attempt_terminal_reason', accessor: row => row.attempt_terminal_reason },
  { header: 'attempt_session_id', accessor: row => row.attempt_session_id },
  { header: 'attempt_cli_session_id', accessor: row => row.attempt_cli_session_id },
  {
    header: 'attempt_started_at',
    accessor: row => (row.attempt_started_at ? String(row.attempt_started_at) : ''),
  },
  {
    header: 'attempt_completed_at',
    accessor: row => (row.attempt_completed_at ? String(row.attempt_completed_at) : ''),
  },
];
