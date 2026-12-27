/**
 * Actions logged in the security_audit_log table.
 *
 * Follows a consistent 3-segment `security.entity.verb` pattern.
 */
export const SecurityAuditLogAction = {
  FindingCreated: 'security.finding.created',
  FindingSeverityChanged: 'security.finding.severity_changed',
  FindingStatusChange: 'security.finding.status_change',
  FindingDismissed: 'security.finding.dismissed',
  FindingAutoDismissed: 'security.finding.auto_dismissed',
  FindingSuperseded: 'security.finding.superseded',
  FindingAnalysisStarted: 'security.finding.analysis_started',
  FindingAnalysisCompleted: 'security.finding.analysis_completed',
  FindingAnalysisFailed: 'security.finding.analysis_failed',
  RemediationQueued: 'security.remediation.queued',
  RemediationStarted: 'security.remediation.started',
  RemediationPrOpened: 'security.remediation.pr_opened',
  RemediationFailed: 'security.remediation.failed',
  RemediationBlocked: 'security.remediation.blocked',
  RemediationNoChangesNeeded: 'security.remediation.no_changes_needed',
  RemediationCancelled: 'security.remediation.cancelled',
  RemediationRetried: 'security.remediation.retried',
  FindingDeleted: 'security.finding.deleted',
  ConfigEnabled: 'security.config.enabled',
  ConfigDisabled: 'security.config.disabled',
  ConfigUpdated: 'security.config.updated',
  SyncTriggered: 'security.sync.triggered',
  SyncCompleted: 'security.sync.completed',
  AuditLogExported: 'security.audit_log.exported',
  AuditReportGenerated: 'security.audit_report.generated',
} as const;

export type SecurityAuditLogAction =
  (typeof SecurityAuditLogAction)[keyof typeof SecurityAuditLogAction];

export const SECURITY_AUDIT_LOG_ACTIONS = [
  SecurityAuditLogAction.FindingCreated,
  SecurityAuditLogAction.FindingSeverityChanged,
  SecurityAuditLogAction.FindingStatusChange,
  SecurityAuditLogAction.FindingDismissed,
  SecurityAuditLogAction.FindingAutoDismissed,
  SecurityAuditLogAction.FindingSuperseded,
  SecurityAuditLogAction.FindingAnalysisStarted,
  SecurityAuditLogAction.FindingAnalysisCompleted,
  SecurityAuditLogAction.FindingAnalysisFailed,
  SecurityAuditLogAction.RemediationQueued,
  SecurityAuditLogAction.RemediationStarted,
  SecurityAuditLogAction.RemediationPrOpened,
  SecurityAuditLogAction.RemediationFailed,
  SecurityAuditLogAction.RemediationBlocked,
  SecurityAuditLogAction.RemediationNoChangesNeeded,
  SecurityAuditLogAction.RemediationCancelled,
  SecurityAuditLogAction.RemediationRetried,
  SecurityAuditLogAction.FindingDeleted,
  SecurityAuditLogAction.ConfigEnabled,
  SecurityAuditLogAction.ConfigDisabled,
  SecurityAuditLogAction.ConfigUpdated,
  SecurityAuditLogAction.SyncTriggered,
  SecurityAuditLogAction.SyncCompleted,
  SecurityAuditLogAction.AuditLogExported,
  SecurityAuditLogAction.AuditReportGenerated,
] as const satisfies readonly SecurityAuditLogAction[];
