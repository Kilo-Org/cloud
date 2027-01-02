import { z } from 'zod';
import { AUTO_ANALYSIS_FAILURE_CODES } from '@kilocode/db/schema-types';
import type { SecurityAgentConfig } from '@kilocode/worker-utils/security-auto-analysis-policy';

export type {
  SecurityFindingAnalysis,
  SecurityFindingSandboxAnalysis,
  SecurityFindingTriage,
} from '@kilocode/db/schema-types';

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

export const AutoAnalysisFailureCodeSchema = z.enum(AUTO_ANALYSIS_FAILURE_CODES);

export type AutoAnalysisFailureCode = z.infer<typeof AutoAnalysisFailureCodeSchema>;

export type QueueOwner = { type: 'org'; id: string } | { type: 'user'; id: string };

export function findingMatchesOwner(
  finding: { owned_by_organization_id: string | null; owned_by_user_id: string | null },
  owner: QueueOwner
): boolean {
  return owner.type === 'org'
    ? finding.owned_by_organization_id === owner.id
    : finding.owned_by_user_id === owner.id;
}
export type ActorResolutionMode = 'owner' | 'member_fallback';

export const AutoAnalysisOwnerMessageSchema = z.object({
  ownerType: z.enum(['org', 'user']),
  ownerId: z.string().min(1),
  dispatchId: z.string().min(1),
  enqueuedAt: z.string().min(1),
});

export type AutoAnalysisOwnerMessage = z.infer<typeof AutoAnalysisOwnerMessageSchema>;

export type ProcessCounters = {
  processed: number;
  launched: number;
  completed: number;
  failed: number;
  requeued: number;
  skipped: number;
};
