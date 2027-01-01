import { describe, expect, it } from 'vitest';
import { SecuritySeverity } from '@kilocode/db/schema-types';
import {
  DEFAULT_SECURITY_NOTIFICATION_POLICY,
  SECURITY_NOTIFICATION_DISPATCH_STATUS_BY_OUTCOME,
  SecurityNotificationDispatchResponseSchema,
  SecurityNotificationPolicySchema,
  SecurityNotificationWarningDaysSchema,
  calculateSlaWarningBoundary,
  classifySecurityNotificationEligibility,
  classifySlaNotificationKind,
  getEligibleSlaNotificationKind,
  getSecurityNotificationDispatchStatus,
  getSecurityNotificationSeverityRank,
  isOpenFindingEligibleForNewFindingNotification,
  meetsSecurityNotificationSeverityMinimum,
  parseSecurityNotificationConfigState,
} from './security-notification-policy';

describe('security notification policy', () => {
  it('bounds warning lead time to whole days 1 through 365', () => {
    expect(SecurityNotificationWarningDaysSchema.safeParse(1).success).toBe(true);
    expect(SecurityNotificationWarningDaysSchema.safeParse(365).success).toBe(true);
    expect(SecurityNotificationWarningDaysSchema.safeParse(0).success).toBe(false);
    expect(SecurityNotificationWarningDaysSchema.safeParse(366).success).toBe(false);
    expect(SecurityNotificationWarningDaysSchema.safeParse(1.5).success).toBe(false);
  });

  it('defaults notification policy fields when absent', () => {
    expect(SecurityNotificationPolicySchema.parse({})).toEqual(
      DEFAULT_SECURITY_NOTIFICATION_POLICY
    );
    expect(DEFAULT_SECURITY_NOTIFICATION_POLICY.sla_notifications_enabled).toBe(false);
  });

  it('returns severity ranks for known and unknown severities', () => {
    expect(getSecurityNotificationSeverityRank(SecuritySeverity.CRITICAL)).toBe(0);
    expect(getSecurityNotificationSeverityRank(SecuritySeverity.HIGH)).toBe(1);
    expect(getSecurityNotificationSeverityRank('unknown')).toBeNull();
    expect(getSecurityNotificationSeverityRank(null)).toBeNull();
  });

  it.each([
    [SecuritySeverity.CRITICAL, SecuritySeverity.HIGH, true],
    [SecuritySeverity.HIGH, SecuritySeverity.HIGH, true],
    [SecuritySeverity.MEDIUM, SecuritySeverity.HIGH, false],
    [SecuritySeverity.LOW, SecuritySeverity.LOW, true],
    ['unknown', SecuritySeverity.LOW, false],
    [null, SecuritySeverity.LOW, false],
  ])('compares severity %s against minimum %s', (severity, minimum, expected) => {
    expect(meetsSecurityNotificationSeverityMinimum(severity, minimum)).toBe(expected);
  });

  it('requires enabled notifications and first inserted open findings', () => {
    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'open',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.HIGH,
        minimumSeverity: SecuritySeverity.HIGH,
      })
    ).toBe(true);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'open',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: false,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: false,
        effectiveStatus: 'open',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'fixed',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'ignored',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'open',
        isAgentEnabled: false,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'open',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        isSuperseded: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.LOW,
      })
    ).toBe(false);

    expect(
      isOpenFindingEligibleForNewFindingNotification({
        wasInserted: true,
        effectiveStatus: 'open',
        isAgentEnabled: true,
        newFindingNotificationsEnabled: true,
        severity: SecuritySeverity.LOW,
        minimumSeverity: SecuritySeverity.HIGH,
      })
    ).toBe(false);
  });

  it('classifies breach before warning when first evaluation is after SLA deadline', () => {
    expect(
      classifySlaNotificationKind({
        now: '2026-06-11T12:00:00.000Z',
        slaDueAt: '2026-06-11T11:00:00.000Z',
        warningDays: 3,
      })
    ).toBe('sla_breach');
  });

  it('classifies warning only within warning window before deadline', () => {
    expect(
      classifySlaNotificationKind({
        now: '2026-06-09T12:00:00.000Z',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
      })
    ).toBe('sla_warning');

    expect(
      classifySlaNotificationKind({
        now: '2026-06-08T12:00:00.000Z',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
      })
    ).toBe('sla_warning');

    expect(
      classifySlaNotificationKind({
        now: '2026-06-07T12:00:00.000Z',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
      })
    ).toBeNull();
  });

  it('classifies SLA notification kinds from Date inputs', () => {
    expect(
      classifySlaNotificationKind({
        now: new Date('2026-06-09T12:00:00.000Z'),
        slaDueAt: new Date('2026-06-11T12:00:00.000Z'),
        warningDays: 3,
      })
    ).toBe('sla_warning');
    expect(
      classifySlaNotificationKind({
        now: new Date('2026-06-11T12:00:00.000Z'),
        slaDueAt: new Date('2026-06-11T11:00:00.000Z'),
        warningDays: 3,
      })
    ).toBe('sla_breach');
  });

  it('returns null for missing or invalid SLA deadlines', () => {
    expect(
      classifySlaNotificationKind({
        now: '2026-06-10T12:00:00.000Z',
        slaDueAt: null,
        warningDays: 3,
      })
    ).toBeNull();
    expect(
      classifySlaNotificationKind({
        now: 'not-a-date',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
      })
    ).toBeNull();
    expect(
      classifySlaNotificationKind({
        now: '2026-06-10T12:00:00.000Z',
        slaDueAt: 'not-a-date',
        warningDays: 3,
      })
    ).toBeNull();
    expect(calculateSlaWarningBoundary('2026-06-11T12:00:00.000Z', 3)).toEqual(
      new Date('2026-06-08T12:00:00.000Z')
    );
    expect(calculateSlaWarningBoundary(new Date('2026-06-11T12:00:00.000Z'), 3)).toEqual(
      new Date('2026-06-08T12:00:00.000Z')
    );
  });

  it('rejects SLA notifications for disabled policy or non-open findings', () => {
    expect(
      getEligibleSlaNotificationKind({
        status: 'open',
        isAgentEnabled: true,
        slaEnabled: true,
        slaNotificationsEnabled: false,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();

    expect(
      getEligibleSlaNotificationKind({
        status: 'fixed',
        isAgentEnabled: true,
        slaEnabled: true,
        slaNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();

    expect(
      getEligibleSlaNotificationKind({
        status: 'ignored',
        isAgentEnabled: true,
        slaEnabled: true,
        slaNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();

    expect(
      getEligibleSlaNotificationKind({
        status: 'open',
        isAgentEnabled: false,
        slaEnabled: true,
        slaNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();

    expect(
      getEligibleSlaNotificationKind({
        status: 'open',
        isAgentEnabled: true,
        slaEnabled: true,
        slaNotificationsEnabled: true,
        isSuperseded: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();

    expect(
      getEligibleSlaNotificationKind({
        status: 'open',
        isAgentEnabled: true,
        slaEnabled: true,
        slaNotificationsEnabled: true,
        severity: SecuritySeverity.LOW,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();
  });

  it('classifies eligible open finding SLA notifications by deadline', () => {
    const params = {
      status: 'open',
      isAgentEnabled: true,
      slaEnabled: true,
      slaNotificationsEnabled: true,
      severity: SecuritySeverity.CRITICAL,
      minimumSeverity: SecuritySeverity.HIGH,
      slaDueAt: '2026-06-11T12:00:00.000Z',
      warningDays: 3,
    };

    expect(getEligibleSlaNotificationKind({ ...params, now: '2026-06-09T12:00:00.000Z' })).toBe(
      'sla_warning'
    );
    expect(getEligibleSlaNotificationKind({ ...params, now: '2026-06-11T12:00:00.000Z' })).toBe(
      'sla_breach'
    );
    expect(
      getEligibleSlaNotificationKind({ ...params, now: '2026-06-07T12:00:00.000Z' })
    ).toBeNull();
  });

  it('maps every dispatch outcome to its HTTP status', () => {
    expect(SECURITY_NOTIFICATION_DISPATCH_STATUS_BY_OUTCOME).toEqual({
      sent: 200,
      cancelled: 200,
      deferred: 200,
      retryable_failure: 503,
      permanent_failure: 422,
    });
    expect(getSecurityNotificationDispatchStatus('sent')).toBe(200);
    expect(getSecurityNotificationDispatchStatus('cancelled')).toBe(200);
    expect(getSecurityNotificationDispatchStatus('deferred')).toBe(200);
    expect(getSecurityNotificationDispatchStatus('retryable_failure')).toBe(503);
    expect(getSecurityNotificationDispatchStatus('permanent_failure')).toBe(422);
  });

  it('parses only the dispatch response shapes emitted by the endpoint', () => {
    expect(SecurityNotificationDispatchResponseSchema.safeParse({ outcome: 'sent' }).success).toBe(
      true
    );
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({
        outcome: 'cancelled',
        reason: 'not_sending',
      }).success
    ).toBe(true);
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({
        outcome: 'deferred',
        reason: 'invalid_notification_config',
      }).success
    ).toBe(true);
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({
        outcome: 'retryable_failure',
        reason: 'provider_unavailable',
      }).success
    ).toBe(true);
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({
        outcome: 'permanent_failure',
        reason: 'no_usable_email',
      }).success
    ).toBe(true);
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({
        outcome: 'retryable_failure',
        reason: 'not_sending',
      }).success
    ).toBe(false);
    expect(
      SecurityNotificationDispatchResponseSchema.safeParse({ outcome: 'unknown' }).success
    ).toBe(false);
  });

  it('rejects SLA notifications when SLA tracking is disabled', () => {
    expect(
      getEligibleSlaNotificationKind({
        status: 'open',
        isAgentEnabled: true,
        slaEnabled: false,
        slaNotificationsEnabled: true,
        severity: SecuritySeverity.CRITICAL,
        minimumSeverity: SecuritySeverity.HIGH,
        slaDueAt: '2026-06-11T12:00:00.000Z',
        warningDays: 3,
        now: '2026-06-10T12:00:00.000Z',
      })
    ).toBeNull();
  });

  it('parses notification config state from joined config columns', () => {
    expect(
      parseSecurityNotificationConfigState({ configIsEnabled: null, configConfig: null })
    ).toEqual({ state: 'disabled' });
    expect(
      parseSecurityNotificationConfigState({ configIsEnabled: false, configConfig: {} })
    ).toEqual({ state: 'disabled' });
    const malformedConfig = { new_finding_notifications_enabled: 'invalid' };
    expect(
      parseSecurityNotificationConfigState({
        configIsEnabled: false,
        configConfig: malformedConfig,
      })
    ).toEqual({ state: 'disabled' });
    expect(
      parseSecurityNotificationConfigState({
        configIsEnabled: null,
        configConfig: malformedConfig,
      })
    ).toEqual({ state: 'disabled' });
    const malformed = parseSecurityNotificationConfigState({
      configIsEnabled: true,
      configConfig: { new_finding_notifications_enabled: 'invalid' },
    });
    expect(malformed.state).toBe('malformed');
    expect(
      parseSecurityNotificationConfigState({
        configIsEnabled: true,
        configConfig: { new_finding_notifications_enabled: true },
      })
    ).toEqual({
      state: 'enabled',
      policy: expect.objectContaining({ new_finding_notifications_enabled: true }),
    });
    expect(
      parseSecurityNotificationConfigState({ configIsEnabled: true, configConfig: null })
    ).toEqual({ state: 'enabled', policy: DEFAULT_SECURITY_NOTIFICATION_POLICY });
    expect(
      parseSecurityNotificationConfigState({ configIsEnabled: true, configConfig: false }).state
    ).toBe('malformed');
  });

  it('classifies config, recipient, and finding eligibility in canonical order', () => {
    const base = {
      recipientAuthorized: true,
      kind: 'new_finding' as const,
      findingStatus: 'open',
      severity: 'high',
      slaDueAt: null,
      ignoredReason: null,
      now: '2026-06-10T12:00:00.000Z',
    };
    const enabled = parseSecurityNotificationConfigState({
      configIsEnabled: true,
      configConfig: { new_finding_notifications_enabled: true },
    });

    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: { new_finding_notifications_enabled: 'invalid' },
        }),
        recipientAuthorized: false,
      })
    ).toEqual({ outcome: 'deferred', reason: 'invalid_notification_config' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: { state: 'disabled' },
        recipientAuthorized: false,
      })
    ).toEqual({ outcome: 'cancelled', reason: 'security_agent_disabled' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        recipientAuthorized: false,
      })
    ).toEqual({ outcome: 'cancelled', reason: 'recipient_not_authorized' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        ignoredReason: 'superseded:11111111-1111-4111-8111-111111111111',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        findingStatus: 'fixed',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        findingStatus: 'ignored',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
      })
    ).toEqual({ outcome: 'eligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: { new_finding_notifications_enabled: false },
        }),
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        severity: 'low',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: {
            sla_enabled: true,
            sla_notifications_enabled: true,
          },
        }),
        kind: 'sla_warning',
        slaDueAt: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'eligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: {
            sla_enabled: true,
            sla_notifications_enabled: true,
          },
        }),
        kind: 'sla_breach',
        slaDueAt: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: {
            sla_enabled: true,
            sla_notifications_enabled: true,
          },
        }),
        kind: 'sla_breach',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        now: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'eligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: enabled,
        ignoredReason: 'not_exploitable',
      })
    ).toEqual({ outcome: 'eligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: { sla_enabled: false, sla_notifications_enabled: true },
        }),
        kind: 'sla_warning',
        slaDueAt: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: { sla_enabled: true, sla_notifications_enabled: false },
        }),
        kind: 'sla_warning',
        slaDueAt: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: {
            sla_enabled: true,
            sla_notifications_enabled: true,
            sla_notification_min_severity: SecuritySeverity.LOW,
            sla_notification_warning_days: 5,
          },
        }),
        severity: 'low',
        kind: 'sla_warning',
        slaDueAt: '2026-06-11T12:00:00.000Z',
        now: '2026-06-07T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'eligible' });
    expect(
      classifySecurityNotificationEligibility({
        ...base,
        configState: parseSecurityNotificationConfigState({
          configIsEnabled: true,
          configConfig: { sla_enabled: true, sla_notifications_enabled: true },
        }),
        severity: 'low',
        kind: 'sla_warning',
        slaDueAt: '2026-06-11T12:00:00.000Z',
      })
    ).toEqual({ outcome: 'cancelled', reason: 'finding_ineligible' });
  });
});
