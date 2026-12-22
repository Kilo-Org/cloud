import {
  LOWEST_SECURITY_SEVERITY_RANK,
  getSecuritySeverityRank,
  getSecuritySeverityThresholdRank,
  type SecuritySeverityRank,
} from './security-severity';
import type {
  AnalysisMode,
  AutoAnalysisMinSeverity,
  AutoRemediationMinSeverity,
  SecurityAgentConfig,
} from './security-agent-config';

export {
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_AGENT_CONFIG,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  SECURITY_AGENT_MODELS,
  SECURITY_ANALYSIS_OWNER_CAP,
  SecurityAgentConfigSchema,
  getSlaForSeverity,
  mergeSecurityAgentConfigPatch,
  parseSecurityAgentConfig,
  resolveSecurityAgentModels,
  safeParseSecurityAgentConfig,
} from './security-agent-config';
export type {
  AnalysisMode,
  AutoAnalysisMinSeverity,
  AutoRemediationMinSeverity,
  SecurityAgentConfig,
};
export {
  ACTIVE_SECURITY_ANALYSIS_QUEUE_STATUSES,
  INFLIGHT_SECURITY_FINDING_ANALYSIS_STATUSES,
  QUEUE_STATUS_FINDING_PROJECTION,
  SECURITY_ANALYSIS_QUEUE_STATUS,
  SECURITY_ANALYSIS_QUEUE_STATUSES,
  SECURITY_FINDING_ANALYSIS_STATUSES,
  SecurityFindingAnalysisStatus,
  TERMINAL_SECURITY_ANALYSIS_QUEUE_STATUSES,
  TERMINAL_SECURITY_FINDING_ANALYSIS_STATUSES,
  activeAnalysisQueueNotOverriddenByTerminalFindingPredicate,
  activeAnalysisQueuePredicate,
  analysisQueueStatusPredicate,
  effectiveInflightAnalysisPredicate,
  findingAnalysisStatusPredicate,
  inflightFindingAnalysisPredicate,
  isActiveAnalysisQueueStatus,
  isInflightFindingAnalysisStatus,
  isSecurityAnalysisQueueStatus,
  isTerminalAnalysisQueueStatus,
  isTerminalFindingAnalysisStatus,
  normalizeAnalysisQueueStatus,
  normalizeAnalysisQueueStatusOrNull,
  normalizeFindingAnalysisStatus,
  projectFindingAnalysisStatus,
  projectFindingAnalysisStatusForQueueStatus,
  projectedFindingAnalysisStatus,
  queueStatusProjectsFindingAnalysisStatus,
  resolveLegacyAnalysisDrift,
  resolveSecurityAnalysisLifecycle,
  sqlStatusListSql,
  sqlStringLiteral,
  terminalFindingAnalysisPredicate,
} from './security-analysis-lifecycle';
export type {
  AnalysisCallbackAttemptState,
  AnalysisLifecycleTransition,
  FindingAnalysisProjection,
  LegacyAnalysisDriftResolution,
  ResolvedSecurityAnalysisLifecycle,
  SecurityAnalysisQueueStatus,
} from './security-analysis-lifecycle';
export {
  MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR,
  MANUAL_ANALYSIS_START_ROUTE_PATH,
  MANUAL_ANALYSIS_START_SCHEMA_VERSION,
  ManualAnalysisStartCommandSchema,
  ManualAnalysisStartRequestSchema,
  ManualAnalysisStartSuccessResponseSchema,
} from './security-auto-analysis-contracts';
export type {
  ManualAnalysisStartCommand,
  ManualAnalysisStartRequest,
  ManualAnalysisStartSuccessResponse,
} from './security-auto-analysis-contracts';

export type AutoAnalysisSeverityRank = SecuritySeverityRank;

export type AutoAnalysisEligibilityParams = {
  findingCreatedAt: string;
  findingStatus: string;
  findingSeverity: string | null;
  autoAnalysisEnabledAt: string | null;
  isAgentEnabled: boolean;
  autoAnalysisEnabled: boolean;
  autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
  autoAnalysisIncludeExisting?: boolean;
};

export type AutoAnalysisEligibilityDecision = {
  eligible: boolean;
  severityRank: AutoAnalysisSeverityRank;
  severityWasUnknown: boolean;
  boundarySkipped: boolean;
};

function getMaxSeverityRank(minSeverity: AutoAnalysisMinSeverity): AutoAnalysisSeverityRank {
  return getSecuritySeverityThresholdRank(minSeverity);
}

export function decideAutoAnalysisEligibility(
  params: AutoAnalysisEligibilityParams
): AutoAnalysisEligibilityDecision {
  const normalizedSeverityRank = getSecuritySeverityRank(params.findingSeverity);
  const severityRank = normalizedSeverityRank ?? LOWEST_SECURITY_SEVERITY_RANK;
  const boundarySkipped =
    !params.autoAnalysisIncludeExisting &&
    params.autoAnalysisEnabledAt !== null &&
    Date.parse(params.findingCreatedAt) < Date.parse(params.autoAnalysisEnabledAt);

  return {
    eligible:
      params.isAgentEnabled &&
      params.autoAnalysisEnabled &&
      params.findingStatus === 'open' &&
      params.autoAnalysisEnabledAt !== null &&
      !boundarySkipped &&
      severityRank <= getMaxSeverityRank(params.autoAnalysisMinSeverity),
    severityRank,
    severityWasUnknown: normalizedSeverityRank === null,
    boundarySkipped,
  };
}
