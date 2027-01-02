import { SecuritySeverity, type SecurityFindingNotificationKind } from '@kilocode/db/schema-types';
import * as z from 'zod';
import {
  SlaDayCountSchema,
  hasSupersededFindingIgnoredReason,
} from '@kilocode/app-shared/security-agent';
import {
  SECURITY_SEVERITIES,
  SECURITY_SEVERITY_RANKS,
  SecuritySeveritySchema,
  getSecuritySeverityRank,
  type SecuritySeverityRank,
} from './security-severity';

export const SECURITY_NOTIFICATION_SEVERITIES = SECURITY_SEVERITIES;

export const SecurityNotificationSeveritySchema = SecuritySeveritySchema;
export type SecurityNotificationSeverity = z.infer<typeof SecurityNotificationSeveritySchema>;

export const SecurityNotificationWarningDaysSchema = SlaDayCountSchema;

export const DEFAULT_SECURITY_NOTIFICATION_POLICY = {
  sla_enabled: true,
  sla_notifications_enabled: false,
  sla_notification_min_severity: SecuritySeverity.HIGH,
  sla_notification_warning_days: 3,
  new_finding_notifications_enabled: false,
  new_finding_notification_min_severity: SecuritySeverity.HIGH,
} as const satisfies SecurityNotificationPolicy;

export const SecurityNotificationPolicySchema = z.object({
  sla_enabled: z.boolean().default(true),
  sla_notifications_enabled: z.boolean().default(false),
  sla_notification_min_severity: SecurityNotificationSeveritySchema.default(SecuritySeverity.HIGH),
  sla_notification_warning_days: SecurityNotificationWarningDaysSchema.default(3),
  new_finding_notifications_enabled: z.boolean().default(false),
  new_finding_notification_min_severity: SecurityNotificationSeveritySchema.default(
    SecuritySeverity.HIGH
  ),
});

export type SecurityNotificationPolicy = {
  sla_enabled: boolean;
  sla_notifications_enabled: boolean;
  sla_notification_min_severity: SecurityNotificationSeverity;
  sla_notification_warning_days: number;
  new_finding_notifications_enabled: boolean;
  new_finding_notification_min_severity: SecurityNotificationSeverity;
};

export type SlaNotificationKind =
  | typeof SecurityFindingNotificationKind.SlaWarning
  | typeof SecurityFindingNotificationKind.SlaBreach;

export type OpenFindingNotificationParams = {
  wasInserted: boolean;
  effectiveStatus: string;
  isAgentEnabled: boolean;
  newFindingNotificationsEnabled: boolean;
  severity: string | null;
  minimumSeverity: SecurityNotificationSeverity;
  isSuperseded?: boolean;
};

export type SlaNotificationEligibilityParams = {
  status: string;
  isAgentEnabled: boolean;
  slaEnabled: boolean;
  slaNotificationsEnabled: boolean;
  severity: string | null;
  minimumSeverity: SecurityNotificationSeverity;
  slaDueAt: string | Date | null;
  warningDays: number;
  now: string | Date;
  isSuperseded?: boolean;
};

export function getSecurityNotificationSeverityRank(
  severity: string | null
): SecuritySeverityRank | null {
  return getSecuritySeverityRank(severity);
}

export function meetsSecurityNotificationSeverityMinimum(
  severity: string | null,
  minimumSeverity: SecurityNotificationSeverity
): boolean {
  const severityRank = getSecuritySeverityRank(severity);
  if (severityRank === null) return false;
  return severityRank <= SECURITY_SEVERITY_RANKS[minimumSeverity];
}

export function calculateSlaWarningBoundary(slaDueAt: string | Date, warningDays: number): Date {
  const dueAt = slaDueAt instanceof Date ? slaDueAt : new Date(slaDueAt);
  const boundary = new Date(dueAt);
  boundary.setUTCDate(boundary.getUTCDate() - warningDays);
  return boundary;
}

export function classifySlaNotificationKind(params: {
  now: string | Date;
  slaDueAt: string | Date | null;
  warningDays: number;
}): SlaNotificationKind | null {
  if (!params.slaDueAt) return null;
  const now = params.now instanceof Date ? params.now : new Date(params.now);
  const dueAt = params.slaDueAt instanceof Date ? params.slaDueAt : new Date(params.slaDueAt);
  if (Number.isNaN(now.getTime()) || Number.isNaN(dueAt.getTime())) return null;
  if (now.getTime() >= dueAt.getTime()) return 'sla_breach';

  const warningBoundary = calculateSlaWarningBoundary(dueAt, params.warningDays);
  if (now.getTime() >= warningBoundary.getTime()) return 'sla_warning';
  return null;
}

export function isOpenFindingEligibleForNewFindingNotification(
  params: OpenFindingNotificationParams
): boolean {
  return (
    params.wasInserted &&
    params.isAgentEnabled &&
    params.newFindingNotificationsEnabled &&
    params.effectiveStatus === 'open' &&
    !params.isSuperseded &&
    meetsSecurityNotificationSeverityMinimum(params.severity, params.minimumSeverity)
  );
}

export const SecurityNotificationDispatchCancelledReasonSchema = z.enum([
  'not_sending',
  'finding_ineligible',
  'security_agent_disabled',
  'recipient_not_authorized',
  'notification_kind_ineligible',
]);
export type SecurityNotificationDispatchCancelledReason = z.infer<
  typeof SecurityNotificationDispatchCancelledReasonSchema
>;

export const SecurityNotificationDispatchRetryableFailureReasonSchema = z.enum([
  'provider_unavailable',
  'endpoint_timeout',
  'unexpected_response',
]);
export type SecurityNotificationDispatchRetryableFailureReason = z.infer<
  typeof SecurityNotificationDispatchRetryableFailureReasonSchema
>;

export const SecurityNotificationDispatchPermanentFailureReasonSchema = z.enum([
  'no_usable_email',
  'email_verification_rejected',
]);
export type SecurityNotificationDispatchPermanentFailureReason = z.infer<
  typeof SecurityNotificationDispatchPermanentFailureReasonSchema
>;

export const SecurityNotificationDispatchResponseSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('sent') }),
  z.object({
    outcome: z.literal('cancelled'),
    reason: SecurityNotificationDispatchCancelledReasonSchema,
  }),
  z.object({
    outcome: z.literal('deferred'),
    reason: z.literal('invalid_notification_config'),
  }),
  z.object({
    outcome: z.literal('retryable_failure'),
    reason: SecurityNotificationDispatchRetryableFailureReasonSchema,
  }),
  z.object({
    outcome: z.literal('permanent_failure'),
    reason: SecurityNotificationDispatchPermanentFailureReasonSchema,
  }),
]);
export type SecurityNotificationDispatchResponse = z.infer<
  typeof SecurityNotificationDispatchResponseSchema
>;
export type SecurityNotificationDispatchOutcome = SecurityNotificationDispatchResponse['outcome'];

export const SECURITY_NOTIFICATION_DISPATCH_STATUS_BY_OUTCOME = {
  sent: 200,
  cancelled: 200,
  deferred: 200,
  retryable_failure: 503,
  permanent_failure: 422,
} as const satisfies Record<SecurityNotificationDispatchOutcome, number>;

export function getSecurityNotificationDispatchStatus(
  outcome: SecurityNotificationDispatchOutcome
): number {
  return SECURITY_NOTIFICATION_DISPATCH_STATUS_BY_OUTCOME[outcome];
}

export function getEligibleSlaNotificationKind(
  params: SlaNotificationEligibilityParams
): SlaNotificationKind | null {
  if (
    !params.isAgentEnabled ||
    !params.slaEnabled ||
    !params.slaNotificationsEnabled ||
    params.status !== 'open' ||
    params.isSuperseded ||
    !meetsSecurityNotificationSeverityMinimum(params.severity, params.minimumSeverity)
  ) {
    return null;
  }

  return classifySlaNotificationKind({
    now: params.now,
    slaDueAt: params.slaDueAt,
    warningDays: params.warningDays,
  });
}
export type SecurityNotificationConfigState =
  | { state: 'enabled'; policy: SecurityNotificationPolicy }
  | { state: 'disabled' }
  | { state: 'malformed'; error: string };

export function parseSecurityNotificationConfigState(row: {
  configIsEnabled: boolean | null;
  configConfig: unknown;
}): SecurityNotificationConfigState {
  if (!row.configIsEnabled) return { state: 'disabled' };
  const parsed = SecurityNotificationPolicySchema.safeParse(row.configConfig ?? {});
  if (!parsed.success) return { state: 'malformed', error: parsed.error.message };
  return { state: 'enabled', policy: parsed.data };
}

export type SecurityNotificationEligibilityDecision =
  | { outcome: 'eligible' }
  | { outcome: 'deferred'; reason: 'invalid_notification_config' }
  | {
      outcome: 'cancelled';
      reason: Extract<
        SecurityNotificationDispatchCancelledReason,
        'security_agent_disabled' | 'recipient_not_authorized' | 'finding_ineligible'
      >;
    };

export function classifySecurityNotificationEligibility(input: {
  configState: SecurityNotificationConfigState;
  recipientAuthorized: boolean;
  kind: SecurityFindingNotificationKind;
  findingStatus: string;
  severity: string | null;
  slaDueAt: string | Date | null;
  ignoredReason: string | null;
  now: string | Date;
}): SecurityNotificationEligibilityDecision {
  if (input.configState.state === 'malformed') {
    return { outcome: 'deferred', reason: 'invalid_notification_config' };
  }
  if (input.configState.state === 'disabled') {
    return { outcome: 'cancelled', reason: 'security_agent_disabled' };
  }
  if (!input.recipientAuthorized) {
    return { outcome: 'cancelled', reason: 'recipient_not_authorized' };
  }
  if (input.findingStatus !== 'open' || hasSupersededFindingIgnoredReason(input.ignoredReason)) {
    return { outcome: 'cancelled', reason: 'finding_ineligible' };
  }
  const policy = input.configState.policy;
  if (input.kind === 'new_finding') {
    const eligible =
      policy.new_finding_notifications_enabled &&
      meetsSecurityNotificationSeverityMinimum(
        input.severity,
        policy.new_finding_notification_min_severity
      );
    return eligible
      ? { outcome: 'eligible' }
      : { outcome: 'cancelled', reason: 'finding_ineligible' };
  }
  const eligibleKind = getEligibleSlaNotificationKind({
    status: input.findingStatus,
    isAgentEnabled: true,
    slaEnabled: policy.sla_enabled,
    slaNotificationsEnabled: policy.sla_notifications_enabled,
    severity: input.severity,
    minimumSeverity: policy.sla_notification_min_severity,
    slaDueAt: input.slaDueAt,
    warningDays: policy.sla_notification_warning_days,
    now: input.now,
    isSuperseded: false,
  });
  return eligibleKind === input.kind
    ? { outcome: 'eligible' }
    : { outcome: 'cancelled', reason: 'finding_ineligible' };
}
