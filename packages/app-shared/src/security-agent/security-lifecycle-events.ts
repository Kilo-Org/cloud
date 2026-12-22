import { z } from 'zod';

// 1:1 map to SecurityAuditLogAction (packages/db/src/schema-types.ts):
// analysis_completed -> FindingAnalysisCompleted,
// analysis_failed -> FindingAnalysisFailed,
// remediation_queued -> RemediationQueued,
// remediation_pr_opened -> RemediationPrOpened,
// remediation_failed -> RemediationFailed,
// remediation_blocked -> RemediationBlocked,
// remediation_no_changes_needed -> RemediationNoChangesNeeded,
// remediation_cancelled -> RemediationCancelled.
// FindingCreated is intentionally unmapped: finding creation already sends
// the visible `security_finding` push, so a second visible push would
// double-notify.
export const SECURITY_LIFECYCLE_EVENTS = [
  'analysis_completed',
  'analysis_failed',
  'remediation_queued',
  'remediation_pr_opened',
  'remediation_failed',
  'remediation_blocked',
  'remediation_no_changes_needed',
  'remediation_cancelled',
] as const;

export const securityLifecycleEventSchema = z.enum(SECURITY_LIFECYCLE_EVENTS);
export type SecurityLifecycleEvent = z.infer<typeof securityLifecycleEventSchema>;
