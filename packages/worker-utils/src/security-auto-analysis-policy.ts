import {
  LOWEST_SECURITY_SEVERITY_RANK,
  getSecuritySeverityRank,
  getSecuritySeverityThresholdRank,
  type SecuritySeverityRank,
} from './security-severity';
import type { AutoAnalysisMinSeverity } from './security-agent-config';

export {
  ANALYSIS_MODES,
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  AUTO_DISMISS_CONFIDENCE_THRESHOLDS,
  AnalysisModeSchema,
  AutoDismissConfidenceThresholdSchema,
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_MODEL,
  DEFAULT_SECURITY_AGENT_CONFIG,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  REPOSITORY_SELECTION_MODES,
  RepositorySelectionModeSchema,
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
  AutoDismissConfidenceThreshold,
  AutoRemediationMinSeverity,
  RepositorySelectionMode,
  SecurityAgentConfig,
} from './security-agent-config';
export {
  APPLY_AUTO_REMEDIATION_ROUTE_PATH,
  APPLY_AUTO_REMEDIATION_SCHEMA_VERSION,
  ApplyAutoRemediationCommandSchema,
  ApplyAutoRemediationSuccessResponseSchema,
  CancelRemediationRequestSchema,
  MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR,
  MANUAL_ANALYSIS_START_ROUTE_PATH,
  MANUAL_ANALYSIS_START_SCHEMA_VERSION,
  MANUAL_REMEDIATION_START_ROUTE_PATH,
  MANUAL_REMEDIATION_START_SCHEMA_VERSION,
  ManualAnalysisStartCommandSchema,
  ManualAnalysisStartRequestSchema,
  ManualAnalysisStartSuccessResponseSchema,
  ManualRemediationStartRejectedResponseSchema,
  ManualRemediationStartRequestSchema,
  ManualRemediationStartResponseSchema,
  ManualRemediationStartSuccessResponseSchema,
  REMEDIATION_CANCEL_ROUTE_PATH,
  REMEDIATION_CANCEL_SCHEMA_VERSION,
  RemediationCancellationResponseSchema,
  SECURITY_AGENT_PLATFORM,
  SecurityReviewOwnerSchema,
  isOrgSecurityOwner,
  isUserSecurityOwner,
  toSecurityAgentCommandOwner,
} from './security-auto-analysis-contracts';
export type {
  ApplyAutoRemediationCommand,
  ApplyAutoRemediationSuccessResponse,
  CancelRemediationRequest,
  ManualAnalysisStartCommand,
  ManualAnalysisStartRequest,
  ManualAnalysisStartSuccessResponse,
  ManualRemediationStartRejectedResponse,
  ManualRemediationStartRequest,
  ManualRemediationStartResponse,
  ManualRemediationStartSuccessResponse,
  RemediationCancellationResponse,
  SecurityReviewOwner,
  SecurityReviewOwnerInput,
} from './security-auto-analysis-contracts';
export {
  MANUAL_DISMISS_FINDING_ROUTE_PATH,
  MANUAL_DISMISS_FINDING_ROUTING_DISABLED_ERROR,
  MANUAL_DISMISS_FINDING_SCHEMA_VERSION,
  MANUAL_SYNC_ROUTE_PATH,
  MANUAL_SYNC_ROUTING_DISABLED_ERROR,
  MANUAL_SYNC_SCHEMA_VERSION,
  ManualFindingDismissalCommandSchema,
  ManualSecuritySyncCommandSchema,
  SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH,
  SecuritySyncActorSchema,
  SecuritySyncCommandAcceptedResponseSchema,
} from './security-sync-contracts';
export type {
  ManualFindingDismissalCommand,
  ManualFindingDismissalCommandInput,
  ManualSecuritySyncCommand,
  ManualSecuritySyncCommandInput,
  SecuritySyncActor,
  SecuritySyncCommandAcceptedResponse,
} from './security-sync-contracts';
export {
  EXTRACTION_SERVICE_USER_AGENT,
  EXTRACTION_SERVICE_VERSION,
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_TOOL_NAME,
  ExtractionResultSchema,
  SUBMIT_EXTRACTION_TOOL,
  buildExtractionPrompt,
  canAutoDismissExtraction,
  createFallbackExtraction,
  enforceExtractionGuardrails,
  escapeUntrustedBlockText,
  escapeUntrustedJson,
  parseExtractionResult,
} from './security-finding-extraction';
export type {
  ExtractionFindingInput,
  ExtractionGuardrailFinding,
  ExtractionResult,
} from './security-finding-extraction';
export {
  SUBMIT_TRIAGE_TOOL,
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  TriagedResultSchema,
  buildTriagePrompt,
  createFallbackTriage,
  enforceTriageGuardrails,
  finalizeTriageResult,
  isFallbackTriage,
  parseAndFinalizeTriageResult,
  parseTriageResult,
} from './security-finding-triage';
export type { TriageDecision, TriageFindingInput } from './security-finding-triage';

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
