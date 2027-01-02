import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  security_remediations,
  security_remediation_attempts,
  type SecurityFinding,
  type SecurityRemediationAttempt,
} from '@kilocode/db/schema';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import {
  ACTIVE_REMEDIATION_ATTEMPT_STATUSES,
  AUTOMATIC_REMEDIATION_DEDUPE_STATUSES,
  PR_OPENED_REMEDIATION_STATUS,
  RETRYABLE_REMEDIATION_TERMINAL_STATUSES,
  computeSecurityRemediationAnalysisFingerprint,
  decideSecurityRemediationEligibility,
  getEffectiveRemediationStatus,
  isActiveRemediationStatus,
  type SecurityRemediationCapabilityReason,
  type SecurityRemediationConfig,
  type SecurityRemediationFinding,
} from '@kilocode/worker-utils/security-remediation-policy';
import type { SecurityAgentConfig } from '../core/types';

type RemediationAttemptSummary = {
  id: string;
  status: SecurityRemediationAttempt['status'];
  origin: SecurityRemediationAttempt['origin'];
  attemptNumber: number;
  requestedByUserId: string | null;
  remediationModelSlug: string;
  branchName: string;
  prUrl: string | null;
  prNumber: number | null;
  prDraft: boolean | null;
  prHeadBranch: string | null;
  prBaseBranch: string | null;
  failureCode: string | null;
  blockedReason: string | null;
  lastErrorRedacted: string | null;
  validationEvidence: Record<string, unknown>[] | null;
  riskNotes: string | null;
  draftReason: string | null;
  cancellationRequestedAt: string | null;
  queuedAt: string;
  launchedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SecurityRemediationSummary = {
  id: string;
  status: string;
  latestAttemptId: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prDraft: boolean | null;
  prHeadBranch: string | null;
  prBaseBranch: string | null;
  failureCode: string | null;
  blockedReason: string | null;
  outcomeSummary: string | null;
  completedAt: string | null;
  updatedAt: string;
  latestAttempt: RemediationAttemptSummary | null;
};

export type SecurityRemediationCapability = {
  canStart: boolean;
  startReason: SecurityRemediationCapabilityReason;
  canRetry: boolean;
  retryReason: SecurityRemediationCapabilityReason;
  canCancel: boolean;
  cancelAttemptId: string | null;
};

export type SecurityFindingWithRemediation = SecurityFinding & {
  remediationSummary: SecurityRemediationSummary | null;
  remediationCapability: SecurityRemediationCapability;
};

type RemediationBlockState = {
  hasActiveAttempt: boolean;
  hasPrOpened: boolean;
  hasAutomaticTerminalForFingerprint: boolean;
  hasRetryableTerminalForFinding: boolean;
};

function toIsoString(value: string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

// Explicit projections keep heavy `structured_result` JSONB,
// `final_assistant_message`, and other columns discarded by serialization off
// the wire.
const REMEDIATION_SUMMARY_COLUMNS = {
  id: security_remediations.id,
  status: security_remediations.status,
  latest_attempt_id: security_remediations.latest_attempt_id,
  pr_url: security_remediations.pr_url,
  pr_number: security_remediations.pr_number,
  pr_draft: security_remediations.pr_draft,
  pr_head_branch: security_remediations.pr_head_branch,
  pr_base_branch: security_remediations.pr_base_branch,
  failure_code: security_remediations.failure_code,
  blocked_reason: security_remediations.blocked_reason,
  outcome_summary: security_remediations.outcome_summary,
  completed_at: security_remediations.completed_at,
  updated_at: security_remediations.updated_at,
};

const REMEDIATION_ATTEMPT_SUMMARY_COLUMNS = {
  id: security_remediation_attempts.id,
  status: security_remediation_attempts.status,
  origin: security_remediation_attempts.origin,
  attempt_number: security_remediation_attempts.attempt_number,
  requested_by_user_id: security_remediation_attempts.requested_by_user_id,
  remediation_model_slug: security_remediation_attempts.remediation_model_slug,
  branch_name: security_remediation_attempts.branch_name,
  pr_url: security_remediation_attempts.pr_url,
  pr_number: security_remediation_attempts.pr_number,
  pr_draft: security_remediation_attempts.pr_draft,
  pr_head_branch: security_remediation_attempts.pr_head_branch,
  pr_base_branch: security_remediation_attempts.pr_base_branch,
  failure_code: security_remediation_attempts.failure_code,
  blocked_reason: security_remediation_attempts.blocked_reason,
  last_error_redacted: security_remediation_attempts.last_error_redacted,
  validation_evidence: security_remediation_attempts.validation_evidence,
  risk_notes: security_remediation_attempts.risk_notes,
  draft_reason: security_remediation_attempts.draft_reason,
  cancellation_requested_at: security_remediation_attempts.cancellation_requested_at,
  queued_at: security_remediation_attempts.queued_at,
  launched_at: security_remediation_attempts.launched_at,
  completed_at: security_remediation_attempts.completed_at,
  created_at: security_remediation_attempts.created_at,
  updated_at: security_remediation_attempts.updated_at,
};

type RemediationAttemptSummaryRow = Pick<
  SecurityRemediationAttempt,
  keyof typeof REMEDIATION_ATTEMPT_SUMMARY_COLUMNS
>;

function serializeAttempt(
  attempt: RemediationAttemptSummaryRow | null | undefined
): RemediationAttemptSummary | null {
  if (!attempt) return null;
  return {
    id: attempt.id,
    status: attempt.status,
    origin: attempt.origin,
    attemptNumber: attempt.attempt_number,
    requestedByUserId: attempt.requested_by_user_id,
    remediationModelSlug: attempt.remediation_model_slug,
    branchName: attempt.branch_name,
    prUrl: attempt.pr_url,
    prNumber: attempt.pr_number,
    prDraft: attempt.pr_draft,
    prHeadBranch: attempt.pr_head_branch,
    prBaseBranch: attempt.pr_base_branch,
    failureCode: attempt.failure_code,
    blockedReason: attempt.blocked_reason,
    lastErrorRedacted: attempt.last_error_redacted,
    validationEvidence: attempt.validation_evidence,
    riskNotes: attempt.risk_notes,
    draftReason: attempt.draft_reason,
    cancellationRequestedAt: toIsoString(attempt.cancellation_requested_at),
    queuedAt: new Date(attempt.queued_at).toISOString(),
    launchedAt: toIsoString(attempt.launched_at),
    completedAt: toIsoString(attempt.completed_at),
    createdAt: new Date(attempt.created_at).toISOString(),
    updatedAt: new Date(attempt.updated_at).toISOString(),
  };
}

export async function getLatestRemediationSummaries(
  findingIds: string[]
): Promise<Map<string, SecurityRemediationSummary>> {
  if (findingIds.length === 0) return new Map();

  const rows = await db
    .select({
      findingId: security_remediations.finding_id,
      remediation: REMEDIATION_SUMMARY_COLUMNS,
      attempt: REMEDIATION_ATTEMPT_SUMMARY_COLUMNS,
    })
    .from(security_remediations)
    .leftJoin(
      security_remediation_attempts,
      eq(security_remediation_attempts.id, security_remediations.latest_attempt_id)
    )
    .where(inArray(security_remediations.finding_id, findingIds));

  const summaries = new Map<string, SecurityRemediationSummary>();
  for (const row of rows) {
    summaries.set(row.findingId, {
      id: row.remediation.id,
      status: row.remediation.status,
      latestAttemptId: row.remediation.latest_attempt_id,
      prUrl: row.remediation.pr_url,
      prNumber: row.remediation.pr_number,
      prDraft: row.remediation.pr_draft,
      prHeadBranch: row.remediation.pr_head_branch,
      prBaseBranch: row.remediation.pr_base_branch,
      failureCode: row.remediation.failure_code,
      blockedReason: row.remediation.blocked_reason,
      outcomeSummary: row.remediation.outcome_summary,
      completedAt: toIsoString(row.remediation.completed_at),
      updatedAt: new Date(row.remediation.updated_at).toISOString(),
      latestAttempt: serializeAttempt(row.attempt),
    });
  }
  return summaries;
}

const REMEDIATION_ATTEMPT_HISTORY_LIMIT = 50;

export type RemediationAttemptHistory = {
  attempts: RemediationAttemptSummary[];
  hasMore: boolean;
};

export async function getRemediationAttemptHistory(
  findingId: string
): Promise<RemediationAttemptHistory> {
  const rows = await db
    .select(REMEDIATION_ATTEMPT_SUMMARY_COLUMNS)
    .from(security_remediation_attempts)
    .where(eq(security_remediation_attempts.finding_id, findingId))
    .orderBy(desc(security_remediation_attempts.attempt_number))
    .limit(REMEDIATION_ATTEMPT_HISTORY_LIMIT + 1);

  const hasMore = rows.length > REMEDIATION_ATTEMPT_HISTORY_LIMIT;
  const attempts = hasMore ? rows.slice(0, REMEDIATION_ATTEMPT_HISTORY_LIMIT) : rows;
  return {
    attempts: attempts.flatMap(attempt => {
      const serialized = serializeAttempt(attempt);
      return serialized ? [serialized] : [];
    }),
    hasMore,
  };
}

function attemptStatusInPredicate(statuses: readonly string[]) {
  return sql`${security_remediation_attempts.status} in (${sql.join(
    statuses.map(status => sql`${status}`),
    sql`, `
  )})`;
}

function buildAutomaticTerminalPredicate(
  fingerprintEntries: Array<{ findingId: string; fingerprint: string }>
) {
  if (fingerprintEntries.length === 0) return sql`false`;
  const fingerprintMatches = fingerprintEntries.map(
    ({ findingId, fingerprint }) =>
      sql`(${security_remediation_attempts.finding_id} = ${findingId} AND ${security_remediation_attempts.analysis_fingerprint} = ${fingerprint})`
  );
  const fingerprintPredicate =
    fingerprintMatches.length === 1
      ? (fingerprintMatches[0] ?? sql`false`)
      : sql`(${sql.join(fingerprintMatches, sql` OR `)})`;
  return sql`${fingerprintPredicate} AND ${attemptStatusInPredicate(AUTOMATIC_REMEDIATION_DEDUPE_STATUSES)}`;
}

async function getRemediationBlockStates<T extends SecurityRemediationFinding>(
  findings: T[]
): Promise<Map<string, RemediationBlockState>> {
  const findingIds = findings.map(finding => finding.id);
  const empty = new Map(
    findings.map(finding => [
      finding.id,
      {
        hasActiveAttempt: false,
        hasPrOpened: false,
        hasAutomaticTerminalForFingerprint: false,
        hasRetryableTerminalForFinding: false,
      },
    ])
  );
  if (findingIds.length === 0) return empty;

  const fingerprintEntries = findings.flatMap(finding => {
    const fingerprint = computeSecurityRemediationAnalysisFingerprint(finding);
    return fingerprint ? [{ findingId: finding.id, fingerprint }] : [];
  });
  const automaticTerminalPredicate = buildAutomaticTerminalPredicate(fingerprintEntries);

  const rows = await db
    .select({
      findingId: security_remediation_attempts.finding_id,
      hasActiveAttempt: sql<boolean>`coalesce(bool_or(${attemptStatusInPredicate(ACTIVE_REMEDIATION_ATTEMPT_STATUSES)}), false)`,
      hasPrOpened: sql<boolean>`coalesce(bool_or(${attemptStatusInPredicate([PR_OPENED_REMEDIATION_STATUS])}), false)`,
      hasAutomaticTerminalForFingerprint: sql<boolean>`coalesce(bool_or(${automaticTerminalPredicate}), false)`,
      hasRetryableTerminalForFinding: sql<boolean>`coalesce(bool_or(${attemptStatusInPredicate(RETRYABLE_REMEDIATION_TERMINAL_STATUSES)}), false)`,
    })
    .from(security_remediation_attempts)
    .where(inArray(security_remediation_attempts.finding_id, findingIds))
    .groupBy(security_remediation_attempts.finding_id);

  for (const row of rows) {
    const state = empty.get(row.findingId);
    if (!state) continue;
    state.hasActiveAttempt = Boolean(row.hasActiveAttempt);
    state.hasPrOpened = Boolean(row.hasPrOpened);
    state.hasAutomaticTerminalForFingerprint = Boolean(row.hasAutomaticTerminalForFingerprint);
    state.hasRetryableTerminalForFinding = Boolean(row.hasRetryableTerminalForFinding);
  }

  return empty;
}

function toPolicyConfig(config: SecurityAgentConfig): SecurityRemediationConfig {
  return {
    repository_selection_mode: config.repository_selection_mode,
    auto_remediation_enabled: config.auto_remediation_enabled,
    auto_remediation_min_severity: config.auto_remediation_min_severity,
    auto_remediation_include_existing: config.auto_remediation_include_existing,
    auto_remediation_require_approval: config.auto_remediation_require_approval,
    auto_remediation_enabled_at: config.auto_remediation_enabled_at,
  };
}

export async function decorateFindingsWithRemediation<
  T extends SecurityRemediationFinding,
>(params: {
  findings: T[];
  config: SecurityAgentConfig;
  isAgentEnabled: boolean;
  repoFullNamesInScope: string[];
}): Promise<
  Array<
    T & {
      remediationSummary: SecurityRemediationSummary | null;
      remediationCapability: SecurityRemediationCapability;
    }
  >
> {
  if (params.findings.length === 0) return [];

  const [summaries, blockStates] = await Promise.all([
    getLatestRemediationSummaries(params.findings.map(finding => finding.id)),
    getRemediationBlockStates(params.findings),
  ]);
  const policyConfig = toPolicyConfig(params.config);

  return params.findings.map(finding => {
    const blockState = blockStates.get(finding.id) ?? {
      hasActiveAttempt: false,
      hasPrOpened: false,
      hasAutomaticTerminalForFingerprint: false,
      hasRetryableTerminalForFinding: false,
    };
    const startDecision = decideSecurityRemediationEligibility({
      finding,
      config: policyConfig,
      isAgentEnabled: params.isAgentEnabled,
      repoFullNamesInScope: params.repoFullNamesInScope,
      origin: 'manual',
      blockState,
      allowManualRetry: false,
    });
    const retryDecision = decideSecurityRemediationEligibility({
      finding,
      config: policyConfig,
      isAgentEnabled: params.isAgentEnabled,
      repoFullNamesInScope: params.repoFullNamesInScope,
      origin: 'manual',
      blockState,
      allowManualRetry: true,
    });
    const summary = summaries.get(finding.id) ?? null;
    const canCancelStatus = isActiveRemediationStatus(getEffectiveRemediationStatus(summary));
    const cancelAttemptId = canCancelStatus
      ? (summary?.latestAttempt?.id ?? summary?.latestAttemptId ?? null)
      : null;

    return {
      ...finding,
      remediationSummary: summary,
      remediationCapability: {
        canStart: startDecision.eligible && !blockState.hasRetryableTerminalForFinding,
        startReason: startDecision.reason,
        canRetry: retryDecision.eligible && blockState.hasRetryableTerminalForFinding,
        retryReason: retryDecision.reason,
        canCancel: Boolean(cancelAttemptId),
        cancelAttemptId,
      },
    };
  });
}

export async function decorateFindingWithRemediation(params: {
  finding: SecurityFinding;
  config: SecurityAgentConfig;
  isAgentEnabled: boolean;
  repoFullNamesInScope: string[];
}): Promise<SecurityFindingWithRemediation> {
  const [decorated] = await decorateFindingsWithRemediation({
    findings: [params.finding],
    config: params.config,
    isAgentEnabled: params.isAgentEnabled,
    repoFullNamesInScope: params.repoFullNamesInScope,
  });
  return decorated;
}
