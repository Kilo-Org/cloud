import type { SecurityFindingAnalysisInput } from '@kilocode/db/schema-types';
import {
  LOWEST_SECURITY_SEVERITY_RANK,
  getSecuritySeverityRank,
  getSecuritySeverityThresholdRank,
  type SecuritySeverityRank,
} from './security-severity';

export {
  ACTIVE_REMEDIATION_ATTEMPT_STATUSES,
  AUTOMATIC_REMEDIATION_DEDUPE_STATUSES,
  PR_OPENED_REMEDIATION_STATUS,
  RETRYABLE_REMEDIATION_TERMINAL_STATUSES,
  getEffectiveRemediationStatus,
  isActiveRemediationStatus,
  isAutomaticRemediationDedupeStatus,
  isPrOpenedRemediationStatus,
  isRetryableRemediationTerminalStatus,
  type ActiveRemediationAttemptStatus,
  type AutomaticRemediationDedupeStatus,
  type RetryableRemediationTerminalStatus,
} from '@kilocode/app-shared/security-agent';

export type SecurityRemediationOrigin = 'auto_policy' | 'bulk_existing' | 'manual';
export type SecurityRemediationMinSeverity = 'critical' | 'high' | 'medium' | 'all';
export type SecurityRemediationSeverityRank = SecuritySeverityRank;

export type SecurityRemediationConfig = {
  repository_selection_mode?: 'all' | 'selected';
  auto_remediation_enabled: boolean;
  auto_remediation_min_severity: SecurityRemediationMinSeverity;
  auto_remediation_include_existing: boolean;
  auto_remediation_require_approval: boolean;
  auto_remediation_enabled_at: string | null;
};

export type SecurityRemediationSandboxAnalysis = {
  isExploitable: boolean | 'unknown';
  suggestedAction: 'dismiss' | 'open_pr' | 'manual_review' | 'monitor';
  suggestedFix?: string | null;
  usageLocations?: string[] | null;
  rawMarkdown?: string | null;
  analysisAt?: string | null;
  summary?: string | null;
  modelUsed?: string | null;
};

export type SecurityRemediationAnalysis = {
  sandboxAnalysis?: SecurityRemediationSandboxAnalysis;
  findingDataSnapshot?: SecurityFindingAnalysisInput;
  analyzedAt?: string | null;
  modelUsed?: string | null;
  analysisModel?: string | null;
  triageModel?: string | null;
  correlationId?: string | null;
};

export type SecurityFindingAnalysisInputSource = {
  source: string;
  source_id: string;
  status: string;
  severity: string | null;
  repo_full_name: string;
  package_name: string;
  package_ecosystem: string;
  dependency_scope: string | null;
  cve_id: string | null;
  ghsa_id: string | null;
  cwe_ids: string[] | null;
  cvss_score: string | number | null;
  title: string;
  description: string | null;
  vulnerable_version_range: string | null;
  patched_version: string | null;
  manifest_path: string | null;
  raw_data: { updated_at?: string | null } | null;
};

export type SecurityRemediationFinding = SecurityFindingAnalysisInputSource & {
  id: string;
  last_synced_at: string | null;
  analysis_status: string | null;
  analysis_completed_at: string | null;
  analysis: SecurityRemediationAnalysis | null;
};

export type SecurityRemediationBlockState = {
  hasActiveAttempt: boolean;
  hasPrOpened: boolean;
  hasAutomaticTerminalForFingerprint: boolean;
  hasRetryableTerminalForFinding?: boolean;
};

export const SECURITY_REMEDIATION_REJECTION_REASONS = [
  'finding_not_open',
  'repo_not_in_scope',
  'analysis_required',
  'sandbox_analysis_required',
  'stale_analysis',
  'not_exploitable',
  'exploitability_unknown',
  'manual_review_required',
  'monitor_required',
  'triage_only',
  'action_not_concrete',
  'remediation_active',
  'pr_already_opened',
  'duplicate_analysis_result',
  'retry_not_allowed',
  'security_agent_disabled',
  'auto_remediation_disabled',
  'include_existing_disabled',
  'below_threshold',
  'before_enablement',
] as const;

export type SecurityRemediationRejectionReason =
  (typeof SECURITY_REMEDIATION_REJECTION_REASONS)[number];

export const SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS = [
  ...SECURITY_REMEDIATION_REJECTION_REASONS,
  'finding_not_found',
  'approval_required',
] as const;

export type SecurityRemediationAdmissionRejectionReason =
  (typeof SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS)[number];

// The capability decision reuses the admission reason set: the approval flag
// rejects auto admission with `approval_required` (manual start is the
// approval path and never reaches it).
export type SecurityRemediationCapabilityReason =
  | 'eligible'
  | SecurityRemediationAdmissionRejectionReason;

export type SecurityRemediationEligibilityParams = {
  finding: SecurityRemediationFinding;
  config: SecurityRemediationConfig;
  isAgentEnabled: boolean;
  repoFullNamesInScope: string[];
  origin: SecurityRemediationOrigin;
  blockState: SecurityRemediationBlockState;
  allowManualRetry?: boolean;
};

export type SecurityRemediationEligibilityDecision = {
  eligible: boolean;
  reason: SecurityRemediationCapabilityReason;
  analysisFingerprint: string | null;
  analysisCompletedAt: string | null;
  severityRank: SecurityRemediationSeverityRank;
};

export function getSecurityRemediationSeverityRank(
  severity: string | null
): SecurityRemediationSeverityRank {
  return getSecuritySeverityRank(severity) ?? LOWEST_SECURITY_SEVERITY_RANK;
}

export function severityMeetsSecurityRemediationThreshold(
  severity: string | null,
  minSeverity: SecurityRemediationMinSeverity
): boolean {
  return (
    getSecurityRemediationSeverityRank(severity) <= getSecuritySeverityThresholdRank(minSeverity)
  );
}

function normalizeTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function buildSecurityFindingAnalysisInput(
  finding: SecurityFindingAnalysisInputSource
): SecurityFindingAnalysisInput {
  return {
    schemaVersion: 1,
    source: finding.source,
    sourceId: finding.source_id,
    sourceUpdatedAt: normalizeTimestamp(finding.raw_data?.updated_at),
    repoFullName: finding.repo_full_name,
    status: finding.status,
    severity: finding.severity,
    packageName: finding.package_name,
    packageEcosystem: finding.package_ecosystem,
    dependencyScope: finding.dependency_scope,
    cveId: finding.cve_id,
    ghsaId: finding.ghsa_id,
    cweIds: [...new Set(finding.cwe_ids ?? [])].sort(),
    cvssScore: finding.cvss_score === null ? null : String(finding.cvss_score),
    title: finding.title,
    description: finding.description,
    vulnerableVersionRange: finding.vulnerable_version_range,
    patchedVersion: finding.patched_version,
    manifestPath: finding.manifest_path,
  };
}

function serializeSecurityFindingAnalysisInput(
  input: SecurityFindingAnalysisInput | undefined
): string | null {
  if (!input || input.schemaVersion !== 1 || !Array.isArray(input.cweIds)) return null;
  return JSON.stringify([
    input.schemaVersion,
    input.source,
    input.sourceId,
    input.sourceUpdatedAt,
    input.repoFullName,
    input.status,
    input.severity,
    input.packageName,
    input.packageEcosystem,
    input.dependencyScope,
    input.cveId,
    input.ghsaId,
    input.cweIds,
    input.cvssScore,
    input.title,
    input.description,
    input.vulnerableVersionRange,
    input.patchedVersion,
    input.manifestPath,
  ]);
}

function securityFindingAnalysisInputMatches(
  analyzedInput: SecurityFindingAnalysisInput,
  finding: SecurityFindingAnalysisInputSource
): boolean {
  const serializedAnalyzedInput = serializeSecurityFindingAnalysisInput(analyzedInput);
  if (!serializedAnalyzedInput) return false;
  return (
    serializedAnalyzedInput ===
    serializeSecurityFindingAnalysisInput(buildSecurityFindingAnalysisInput(finding))
  );
}

export function getSecurityRemediationAnalysisCompletedAt(
  finding: SecurityRemediationFinding
): string | null {
  return (
    normalizeTimestamp(finding.analysis_completed_at) ??
    normalizeTimestamp(finding.analysis?.sandboxAnalysis?.analysisAt) ??
    normalizeTimestamp(finding.analysis?.analyzedAt)
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function shortDeterministicHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeSecurityRemediationAnalysisFingerprint(
  finding: SecurityRemediationFinding
): string | null {
  const sandbox = finding.analysis?.sandboxAnalysis;
  const completedAt = getSecurityRemediationAnalysisCompletedAt(finding);
  if (!sandbox || !completedAt) return null;

  return shortDeterministicHash(
    stableJson({
      findingId: finding.id,
      repoFullName: finding.repo_full_name,
      packageName: finding.package_name,
      packageEcosystem: finding.package_ecosystem,
      manifestPath: finding.manifest_path ?? null,
      patchedVersion: finding.patched_version ?? null,
      analysisCompletedAt: completedAt,
      isExploitable: sandbox.isExploitable,
      suggestedAction: sandbox.suggestedAction,
      suggestedFix: sandbox.suggestedFix ?? null,
      usageLocations: sandbox.usageLocations ?? [],
      summary: sandbox.summary ?? null,
      modelUsed:
        sandbox.modelUsed ?? finding.analysis?.analysisModel ?? finding.analysis?.modelUsed,
      correlationId: finding.analysis?.correlationId ?? null,
    })
  );
}

function hasConcreteRemediationPath(finding: SecurityRemediationFinding): boolean {
  const sandbox = finding.analysis?.sandboxAnalysis;
  if (!sandbox) return false;
  const hasPatchedPackagePath =
    Boolean(finding.patched_version?.trim()) && Boolean(finding.package_name?.trim());
  const hasSuggestedFix = Boolean(sandbox.suggestedFix?.trim());
  return hasPatchedPackagePath || hasSuggestedFix;
}

function isAnalysisFresh(finding: SecurityRemediationFinding, completedAt: string): boolean {
  const analyzedInput = finding.analysis?.findingDataSnapshot;
  if (analyzedInput !== undefined) {
    return securityFindingAnalysisInputMatches(analyzedInput, finding);
  }

  const sourceUpdatedAt = normalizeTimestamp(finding.raw_data?.updated_at);
  if (!sourceUpdatedAt) return false;
  return Date.parse(completedAt) >= Date.parse(sourceUpdatedAt);
}

function isRepoInScope(params: {
  finding: SecurityRemediationFinding;
  repoFullNamesInScope: string[];
}): boolean {
  return params.repoFullNamesInScope.includes(params.finding.repo_full_name);
}

export function decideSecurityRemediationEligibility(
  params: SecurityRemediationEligibilityParams
): SecurityRemediationEligibilityDecision {
  const severityRank = getSecurityRemediationSeverityRank(params.finding.severity);
  const analysisCompletedAt = getSecurityRemediationAnalysisCompletedAt(params.finding);
  const analysisFingerprint = computeSecurityRemediationAnalysisFingerprint(params.finding);
  const sandbox = params.finding.analysis?.sandboxAnalysis;

  const reject = (
    reason: SecurityRemediationCapabilityReason
  ): SecurityRemediationEligibilityDecision => ({
    eligible: false,
    reason,
    analysisFingerprint,
    analysisCompletedAt,
    severityRank,
  });

  if (params.finding.status !== 'open') return reject('finding_not_open');
  if (!params.isAgentEnabled) return reject('security_agent_disabled');
  if (!isRepoInScope(params)) return reject('repo_not_in_scope');
  if (params.finding.analysis_status !== 'completed') return reject('analysis_required');
  if (!sandbox) return reject('sandbox_analysis_required');
  if (!analysisCompletedAt || !analysisFingerprint) return reject('analysis_required');
  if (!isAnalysisFresh(params.finding, analysisCompletedAt)) return reject('stale_analysis');
  const hasConcretePath = hasConcreteRemediationPath(params.finding);
  if (params.blockState.hasActiveAttempt) return reject('remediation_active');
  if (params.blockState.hasPrOpened) return reject('pr_already_opened');

  if (params.origin === 'manual') {
    if (sandbox.suggestedAction === 'monitor') return reject('monitor_required');
    if (
      sandbox.isExploitable !== false &&
      sandbox.suggestedAction !== 'open_pr' &&
      sandbox.suggestedAction !== 'manual_review'
    ) {
      return reject(sandbox.isExploitable === 'unknown' ? 'exploitability_unknown' : 'triage_only');
    }
    if (!hasConcretePath) return reject('action_not_concrete');
    if (
      params.blockState.hasAutomaticTerminalForFingerprint &&
      !params.allowManualRetry &&
      !params.blockState.hasRetryableTerminalForFinding
    ) {
      return reject('duplicate_analysis_result');
    }
    return {
      eligible: true,
      reason: 'eligible',
      analysisFingerprint,
      analysisCompletedAt,
      severityRank,
    };
  }

  if (sandbox.isExploitable === false) return reject('not_exploitable');
  if (sandbox.isExploitable === 'unknown') return reject('exploitability_unknown');
  if (sandbox.suggestedAction === 'manual_review') return reject('manual_review_required');
  if (sandbox.suggestedAction === 'monitor') return reject('monitor_required');
  if (sandbox.suggestedAction !== 'open_pr') return reject('triage_only');
  if (!hasConcretePath) return reject('action_not_concrete');

  if (!params.config.auto_remediation_enabled) return reject('auto_remediation_disabled');
  if (params.config.auto_remediation_require_approval) return reject('approval_required');
  if (params.origin === 'bulk_existing' && !params.config.auto_remediation_include_existing) {
    return reject('include_existing_disabled');
  }
  if (
    !severityMeetsSecurityRemediationThreshold(
      params.finding.severity,
      params.config.auto_remediation_min_severity
    )
  ) {
    return reject('below_threshold');
  }
  if (params.origin === 'auto_policy') {
    const enabledAt = normalizeTimestamp(params.config.auto_remediation_enabled_at);
    if (!enabledAt || Date.parse(analysisCompletedAt) < Date.parse(enabledAt)) {
      return reject('before_enablement');
    }
  }
  if (params.blockState.hasAutomaticTerminalForFingerprint) {
    return reject('duplicate_analysis_result');
  }

  return {
    eligible: true,
    reason: 'eligible',
    analysisFingerprint,
    analysisCompletedAt,
    severityRank,
  };
}
