// Catalog keys for the stable security finding codes the API stores: severity,
// lifecycle status, and triage confidence. Literal strings, never a template,
// so the catalog scanner detects every key. A reader decides what an unknown
// code shows.
import {
  type AutoDismissConfidenceThreshold,
  type SecurityFindingStatus,
  type SecuritySeverity,
} from '@kilocode/app-shared/security-agent';

export const SECURITY_SEVERITY_LABEL_KEYS = {
  critical: 'common.critical',
  high: 'securityAgent.sla.high',
  medium: 'securityAgent.sla.medium',
  low: 'securityAgent.sla.low',
} as const satisfies Record<SecuritySeverity, string>;

export const SECURITY_FINDING_STATUS_LABEL_KEYS = {
  open: 'securityAgent.filter.statusOpen',
  fixed: 'securityAgent.filter.fixed',
  ignored: 'common.dismissed',
} as const satisfies Record<SecurityFindingStatus, string>;

export const SECURITY_CONFIDENCE_LABEL_KEYS = {
  high: 'securityAgent.sla.high',
  medium: 'securityAgent.sla.medium',
  low: 'securityAgent.sla.low',
} as const satisfies Record<AutoDismissConfidenceThreshold, string>;
