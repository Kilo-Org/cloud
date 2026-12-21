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
export type AutoAnalysisSeverityRank = SecuritySeverityRank;

export {
  SUBMIT_TRIAGE_TOOL,
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  buildTriagePrompt,
  createFallbackTriage,
  enforceTriageGuardrails,
  extractJsonContent,
  parseTriageResult,
} from './security-triage';
export type { SecurityTriageFinding, TriageToolDefinition, TriagedResult } from './security-triage';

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
