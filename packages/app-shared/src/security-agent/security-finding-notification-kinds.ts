import * as z from 'zod';

export const SecurityFindingNotificationKind = {
  NewFinding: 'new_finding',
  SlaWarning: 'sla_warning',
  SlaBreach: 'sla_breach',
} as const;

export type SecurityFindingNotificationKind =
  (typeof SecurityFindingNotificationKind)[keyof typeof SecurityFindingNotificationKind];

export const SECURITY_FINDING_NOTIFICATION_KINDS = [
  SecurityFindingNotificationKind.NewFinding,
  SecurityFindingNotificationKind.SlaWarning,
  SecurityFindingNotificationKind.SlaBreach,
] as const satisfies readonly SecurityFindingNotificationKind[];

export const securityFindingNotificationKindSchema = z.enum(SECURITY_FINDING_NOTIFICATION_KINDS);
