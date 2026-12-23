import * as z from 'zod';
import { SlaDayCountSchema } from '@kilocode/app-shared/security-agent';
import {
  OUTCOME_FILTERS,
  SECURITY_DISMISSAL_REASONS,
  SECURITY_FINDING_STATUSES,
  SECURITY_SEVERITIES,
  SORT_OPTIONS,
  SecurityAutomationMinSeveritySchema,
} from '@kilocode/app-shared/security-agent';
import {
  SecurityNotificationSeveritySchema,
  SecurityNotificationWarningDaysSchema,
} from '@kilocode/worker-utils/security-notification-policy';
import { SandboxSuggestedAction, SecurityFindingAnalysisStatus } from './types';

// 'closed' is a UI-only filter that maps to status IN ('fixed', 'ignored').
export const SecurityFindingStatusSchema = z.enum(SECURITY_FINDING_STATUSES);

export const SecuritySeveritySchema = z.enum(SECURITY_SEVERITIES);

/** Matches GitHub API dismiss reasons. */
export const DismissReasonSchema = z.enum(SECURITY_DISMISSAL_REASONS);
export type DismissReason = z.infer<typeof DismissReasonSchema>;

export const RepositorySelectionModeSchema = z.enum(['all', 'selected']);
export const AutoDismissConfidenceThresholdSchema = z.enum(['high', 'medium', 'low']);
export const AnalysisModeSchema = z.enum(['auto', 'shallow', 'deep']);
export const AutoAnalysisMinSeveritySchema = SecurityAutomationMinSeveritySchema;
export const AutoRemediationMinSeveritySchema = SecurityAutomationMinSeveritySchema;
export const NotificationMinSeveritySchema = SecurityNotificationSeveritySchema;
export const SecurityAgentUiInteractionSchema = z.enum([
  'finding_detail_opened',
  'finding_triage_viewed',
  'finding_analysis_viewed',
  'finding_remediation_viewed',
  'findings_filtered',
  'settings_config_viewed',
  'settings_automation_viewed',
  'settings_notifications_viewed',
  'settings_sla_viewed',
]);

export const TrackSecurityAgentUiInteractionInputSchema = z.object({
  interaction: SecurityAgentUiInteractionSchema,
});

export const SaveSecurityConfigInputSchema = z.object({
  /**
   * Optimistic concurrency revision. `null` means the caller believes no config
   * row exists yet (first insert). A non-null value must match the current
   * `config_revision` or the save conflicts.
   */
  expectedRevision: z.number().int().positive().nullable(),
  slaCriticalDays: SlaDayCountSchema.optional(),
  slaHighDays: SlaDayCountSchema.optional(),
  slaMediumDays: SlaDayCountSchema.optional(),
  slaLowDays: SlaDayCountSchema.optional(),
  slaEnabled: z.boolean().optional(),
  autoSyncEnabled: z.boolean().optional(),
  repositorySelectionMode: RepositorySelectionModeSchema.optional(),
  selectedRepositoryIds: z.array(z.number().int()).optional(),
  modelSlug: z.string().optional(),
  triageModelSlug: z.string().optional(),
  analysisModelSlug: z.string().optional(),
  analysisMode: AnalysisModeSchema.optional(),
  autoDismissEnabled: z.boolean().optional(),
  autoDismissConfidenceThreshold: AutoDismissConfidenceThresholdSchema.optional(),
  autoAnalysisEnabled: z.boolean().optional(),
  autoAnalysisMinSeverity: AutoAnalysisMinSeveritySchema.optional(),
  autoAnalysisIncludeExisting: z.boolean().optional(),
  autoRemediationEnabled: z.boolean().optional(),
  autoRemediationMinSeverity: AutoRemediationMinSeveritySchema.optional(),
  autoRemediationIncludeExisting: z.boolean().optional(),
  autoRemediationRequireApproval: z.boolean().optional(),
  remediationModelSlug: z.string().optional(),
  slaNotificationsEnabled: z.boolean().optional(),
  slaNotificationMinSeverity: NotificationMinSeveritySchema.optional(),
  slaNotificationWarningDays: SecurityNotificationWarningDaysSchema.optional(),
  newFindingNotificationsEnabled: z.boolean().optional(),
  newFindingNotificationMinSeverity: NotificationMinSeveritySchema.optional(),
});

export const OutcomeFilterSchema = z.enum(OUTCOME_FILTERS);

export const ListFindingsInputSchema = z.object({
  repoFullName: z.string().optional(),
  status: SecurityFindingStatusSchema.optional(),
  severity: SecuritySeveritySchema.optional(),
  outcomeFilter: OutcomeFilterSchema.optional(),
  overdue: z.boolean().optional(),
  sortBy: z.enum(SORT_OPTIONS).default('severity_desc'),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export const TriggerSyncInputSchema = z.object({
  repoFullName: z.string().optional(),
  /**
   * Optional client-generated per-intent key. When present, the handler admits
   * an operation ledger row before submitting, so same-key retries dedupe.
   */
  operationKey: z.string().min(1).max(128).optional(),
});

export const DismissFindingInputSchema = z.object({
  findingId: z.string().uuid(),
  reason: DismissReasonSchema,
  comment: z.string().optional(),
  /** Optional client-generated per-intent key; see TriggerSyncInputSchema. */
  operationKey: z.string().min(1).max(128).optional(),
});

export const GetFindingInputSchema = z.object({
  id: z.string().uuid(),
});

export const SetEnabledInputSchema = z.object({
  isEnabled: z.boolean(),
  repositorySelectionMode: RepositorySelectionModeSchema.optional(),
  selectedRepositoryIds: z.array(z.number().int()).optional(),
});

export const AnalysisStatusSchema = z.enum(
  Object.values(SecurityFindingAnalysisStatus) as [
    SecurityFindingAnalysisStatus,
    ...SecurityFindingAnalysisStatus[],
  ]
);
export const TriageSuggestedActionSchema = z.enum(['dismiss', 'analyze_codebase', 'manual_review']);
export const TriageConfidenceSchema = z.enum(['high', 'medium', 'low']);

export const SecurityFindingTriageSchema = z.object({
  needsSandboxAnalysis: z.boolean(),
  needsSandboxReasoning: z.string(),
  suggestedAction: TriageSuggestedActionSchema,
  confidence: TriageConfidenceSchema,
  triageAt: z.string(),
});

export const SandboxSuggestedActionSchema = z.enum(
  Object.values(SandboxSuggestedAction) as [SandboxSuggestedAction, ...SandboxSuggestedAction[]]
);

export const SecurityFindingSandboxAnalysisSchema = z.object({
  isExploitable: z.union([z.boolean(), z.literal('unknown')]),
  extractionStatus: z.enum(['succeeded', 'failed']).optional(),
  exploitabilityReasoning: z.string(),
  usageLocations: z.array(z.string()),
  suggestedFix: z.string(),
  suggestedAction: SandboxSuggestedActionSchema,
  summary: z.string(),
  rawMarkdown: z.string(),
  analysisAt: z.string(),
  modelUsed: z.string().optional(),
});

export const AnalysisResponseSchema = z.object({
  triage: SecurityFindingTriageSchema.optional(),
  sandboxAnalysis: SecurityFindingSandboxAnalysisSchema.optional(),
  rawMarkdown: z.string().optional(),
  analyzedAt: z.string(),
  modelUsed: z.string().optional(),
  triageModel: z.string().optional(),
  analysisModel: z.string().optional(),
  triggeredByUserId: z.string().optional(),
});

/** @deprecated Use AnalysisResponseSchema with triage field instead. */
export const AnalysisResponseLegacySchema = z.object({
  rawMarkdown: z.string().min(1),
  analyzedAt: z.string(),
  modelUsed: z.string().optional(),
});

export const StartAnalysisInputSchema = z.object({
  findingId: z.string().uuid(),
  model: z.string().optional(),
  triageModel: z.string().optional(),
  analysisModel: z.string().optional(),
  forceSandbox: z.boolean().optional(),
  retrySandboxOnly: z.boolean().optional(),
  restartActive: z.boolean().optional(),
});

export const StartRemediationInputSchema = z.object({
  findingId: z.string().uuid(),
});

export const RetryRemediationInputSchema = z.object({
  findingId: z.string().uuid(),
});

export const CancelRemediationInputSchema = z.object({
  attemptId: z.string().uuid(),
});

export const GetAnalysisInputSchema = z.object({
  findingId: z.string().uuid(),
});

export const GetCommandStatusInputSchema = z.object({
  commandId: z.string().uuid(),
});

export const GetCommandStatusesInputSchema = z.object({
  commandIds: z.array(z.string().uuid()).min(1).max(100),
});

export const DeleteFindingsByRepoInputSchema = z.object({
  repoFullName: z.string().min(1),
});

export const GetDashboardStatsInputSchema = z.object({
  repoFullName: z.string().optional(),
});

export type SecurityAgentUiInteraction = z.infer<typeof SecurityAgentUiInteractionSchema>;
export type TrackSecurityAgentUiInteractionInput = z.infer<
  typeof TrackSecurityAgentUiInteractionInputSchema
>;
export type SaveSecurityConfigInput = z.infer<typeof SaveSecurityConfigInputSchema>;
export type ListFindingsInput = z.infer<typeof ListFindingsInputSchema>;
export type TriggerSyncInput = z.infer<typeof TriggerSyncInputSchema>;
export type DismissFindingInput = z.infer<typeof DismissFindingInputSchema>;
export type GetFindingInput = z.infer<typeof GetFindingInputSchema>;
export type SetEnabledInput = z.infer<typeof SetEnabledInputSchema>;
export type AnalysisResponse = z.infer<typeof AnalysisResponseSchema>;
export type AnalysisResponseLegacy = z.infer<typeof AnalysisResponseLegacySchema>;
export type SecurityFindingTriageResponse = z.infer<typeof SecurityFindingTriageSchema>;
export type SecurityFindingSandboxAnalysisResponse = z.infer<
  typeof SecurityFindingSandboxAnalysisSchema
>;
export type StartAnalysisInput = z.infer<typeof StartAnalysisInputSchema>;
export type StartRemediationInput = z.infer<typeof StartRemediationInputSchema>;
export type RetryRemediationInput = z.infer<typeof RetryRemediationInputSchema>;
export type CancelRemediationInput = z.infer<typeof CancelRemediationInputSchema>;
export type GetAnalysisInput = z.infer<typeof GetAnalysisInputSchema>;
export type GetCommandStatusInput = z.infer<typeof GetCommandStatusInputSchema>;
export type GetCommandStatusesInput = z.infer<typeof GetCommandStatusesInputSchema>;
export type DeleteFindingsByRepoInput = z.infer<typeof DeleteFindingsByRepoInputSchema>;
export type GetDashboardStatsInput = z.infer<typeof GetDashboardStatsInputSchema>;
