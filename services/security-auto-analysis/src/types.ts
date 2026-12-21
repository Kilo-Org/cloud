import { z } from 'zod';
import type { SecurityFindingAnalysisInput } from '@kilocode/db/schema-types';
import type { SecurityAgentConfig } from '@kilocode/worker-utils/security-auto-analysis-policy';

export {
  AUTO_ANALYSIS_MAX_ATTEMPTS,
  AUTO_ANALYSIS_OWNER_CAP,
  DEFAULT_SECURITY_AGENT_CONFIG,
  SECURITY_ANALYSIS_OWNER_CAP,
  SecurityAgentConfigSchema,
  parseSecurityAgentConfig,
  resolveSecurityAgentModels,
  safeParseSecurityAgentConfig,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
export type { SecurityAgentConfig };

export type AnalysisMode = SecurityAgentConfig['analysis_mode'];
export type AutoAnalysisMinSeverity = SecurityAgentConfig['auto_analysis_min_severity'];
export type AutoRemediationMinSeverity = SecurityAgentConfig['auto_remediation_min_severity'];

export const AutoAnalysisFailureCodeSchema = z.enum([
  'NETWORK_TIMEOUT',
  'UPSTREAM_5XX',
  'TEMP_TOKEN_FAILURE',
  'START_CALL_AMBIGUOUS',
  'REQUEUE_TEMPORARY_PRECONDITION',
  'ACTOR_RESOLUTION_FAILED',
  'GITHUB_TOKEN_UNAVAILABLE',
  'INVALID_CONFIG',
  'MISSING_OWNERSHIP',
  'PERMISSION_DENIED_PERMANENT',
  'UNSUPPORTED_SEVERITY',
  'INSUFFICIENT_CREDITS',
  'STATE_GUARD_REJECTED',
  'SKIPPED_ALREADY_IN_PROGRESS',
  'SKIPPED_NO_LONGER_ELIGIBLE',
  'REOPEN_LOOP_GUARD',
  'RUN_LOST',
]);

export type AutoAnalysisFailureCode = z.infer<typeof AutoAnalysisFailureCodeSchema>;

export type QueueOwner = { type: 'org'; id: string } | { type: 'user'; id: string };
export type ActorResolutionMode = 'owner' | 'member_fallback';

export const AutoAnalysisOwnerMessageSchema = z.object({
  ownerType: z.enum(['org', 'user']),
  ownerId: z.string().min(1),
  dispatchId: z.string().min(1),
  enqueuedAt: z.string().min(1),
});

export type AutoAnalysisOwnerMessage = z.infer<typeof AutoAnalysisOwnerMessageSchema>;

export type SecurityFindingTriage = {
  needsSandboxAnalysis: boolean;
  needsSandboxReasoning: string;
  suggestedAction: 'dismiss' | 'analyze_codebase' | 'manual_review';
  confidence: 'high' | 'medium' | 'low';
  triageAt: string;
};

export type SecurityFindingSandboxAnalysis = {
  isExploitable: boolean | 'unknown';
  extractionStatus?: 'succeeded' | 'failed';
  exploitabilityReasoning: string;
  usageLocations: string[];
  suggestedFix: string;
  suggestedAction: 'dismiss' | 'open_pr' | 'manual_review' | 'monitor';
  summary: string;
  rawMarkdown: string;
  analysisAt: string;
  modelUsed?: string;
};

export type SecurityFindingAnalysis = {
  triage?: SecurityFindingTriage;
  sandboxAnalysis?: SecurityFindingSandboxAnalysis;
  findingDataSnapshot?: SecurityFindingAnalysisInput;
  rawMarkdown?: string;
  analyzedAt: string;
  modelUsed?: string;
  triageModel?: string;
  analysisModel?: string;
  triggeredByUserId?: string;
  resultReadAuth?: 'sts';
  correlationId?: string;
};

export type ProcessCounters = {
  processed: number;
  launched: number;
  completed: number;
  failed: number;
  requeued: number;
  skipped: number;
};
