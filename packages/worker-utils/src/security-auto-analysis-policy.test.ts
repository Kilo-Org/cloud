import { describe, expect, it } from 'vitest';
import {
  MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR,
  MANUAL_ANALYSIS_START_ROUTE_PATH,
  MANUAL_DISMISS_FINDING_ROUTING_DISABLED_ERROR,
  MANUAL_DISMISS_FINDING_ROUTE_PATH,
  MANUAL_DISMISS_FINDING_SCHEMA_VERSION,
  MANUAL_SYNC_ROUTING_DISABLED_ERROR,
  MANUAL_SYNC_ROUTE_PATH,
  MANUAL_SYNC_SCHEMA_VERSION,
  ManualFindingDismissalCommandSchema,
  ManualSecuritySyncCommandSchema,
  SECURITY_AGENT_PLATFORM,
  SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH,
  SecurityReviewOwnerSchema,
  SecuritySyncCommandAcceptedResponseSchema,
  decideAutoAnalysisEligibility,
  isOrgSecurityOwner,
  isUserSecurityOwner,
  toSecurityAgentCommandOwner,
} from './security-auto-analysis-policy.js';

describe('security agent platform contract', () => {
  it('publishes the canonical platform identifier', () => {
    expect(SECURITY_AGENT_PLATFORM).toBe('security-agent');
  });
});

describe('manual analysis start wire contract', () => {
  it('publishes the canonical manual analysis route path and disabled-routing message', () => {
    expect(MANUAL_ANALYSIS_START_ROUTE_PATH).toBe('/internal/manual-analysis-start');
    expect(MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR).toBe(
      'Manual analysis Worker routing is disabled'
    );
  });
});

describe('manual security sync and dismissal wire contracts', () => {
  const owner = { organizationId: '00000000-0000-4000-8000-000000000001' };
  const actor = { id: 'user-1' };

  it('publishes canonical route paths, schema versions, and disabled-routing messages', () => {
    expect(MANUAL_SYNC_ROUTE_PATH).toBe('/internal/manual-sync');
    expect(MANUAL_SYNC_SCHEMA_VERSION).toBe(1);
    expect(MANUAL_SYNC_ROUTING_DISABLED_ERROR).toBe('Manual sync Worker routing is disabled');
    expect(MANUAL_DISMISS_FINDING_ROUTE_PATH).toBe('/internal/dismiss-finding');
    expect(MANUAL_DISMISS_FINDING_SCHEMA_VERSION).toBe(1);
    expect(MANUAL_DISMISS_FINDING_ROUTING_DISABLED_ERROR).toBe(
      'Finding dismissal Worker routing is disabled'
    );
    expect(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH).toBe(128);
  });

  it('defaults manual sync origin to manual and bounds the operation key', () => {
    expect(ManualSecuritySyncCommandSchema.parse({ schemaVersion: 1, owner, actor })).toMatchObject(
      { origin: 'manual' }
    );
    expect(
      ManualSecuritySyncCommandSchema.safeParse({
        schemaVersion: 1,
        owner,
        actor,
        origin: 'dashboard_refresh',
        operationKey: 'a'.repeat(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH),
      }).success
    ).toBe(true);
    expect(
      ManualSecuritySyncCommandSchema.safeParse({
        schemaVersion: 1,
        owner,
        actor,
        operationKey: 'a'.repeat(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      ManualSecuritySyncCommandSchema.safeParse({ schemaVersion: 2, owner, actor }).success
    ).toBe(false);
  });

  it('validates dismissal commands and bounds the operation key', () => {
    const base = {
      schemaVersion: 1,
      owner,
      actor,
      findingId: '00000000-0000-4000-8000-000000000002',
      installationId: 'installation-1',
      reason: 'not_used',
    };
    expect(ManualFindingDismissalCommandSchema.safeParse(base).success).toBe(true);
    expect(
      ManualFindingDismissalCommandSchema.safeParse({
        ...base,
        operationKey: 'a'.repeat(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH + 1),
      }).success
    ).toBe(false);
    expect(
      ManualFindingDismissalCommandSchema.safeParse({ ...base, reason: 'unknown_reason' }).success
    ).toBe(false);
  });

  it('validates the accepted response with string correlation ids', () => {
    const accepted = {
      success: true,
      accepted: true,
      commandId: 'command-1',
      runId: 'run-1',
      messageId: 'message-1',
    };
    expect(SecuritySyncCommandAcceptedResponseSchema.safeParse(accepted).success).toBe(true);
    expect(
      SecuritySyncCommandAcceptedResponseSchema.safeParse({ success: true, accepted: true }).success
    ).toBe(false);
  });
});

describe('SecurityReviewOwnerSchema', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';

  it('accepts a single organization owner', () => {
    expect(SecurityReviewOwnerSchema.parse({ organizationId })).toEqual({ organizationId });
  });

  it('canonicalizes mixed-case organization UUIDs to lowercase', () => {
    expect(
      SecurityReviewOwnerSchema.parse({
        organizationId: '00000000-0000-4000-8000-00000000000A',
      })
    ).toEqual({ organizationId: '00000000-0000-4000-8000-00000000000a' });
  });

  it('accepts a single user owner', () => {
    expect(SecurityReviewOwnerSchema.parse({ userId: 'user-1' })).toEqual({ userId: 'user-1' });
  });

  it('rejects owners with both organizationId and userId', () => {
    expect(SecurityReviewOwnerSchema.safeParse({ organizationId, userId: 'user-1' }).success).toBe(
      false
    );
  });

  it('rejects owners with neither organizationId nor userId', () => {
    expect(SecurityReviewOwnerSchema.safeParse({}).success).toBe(false);
  });

  it('rejects non-UUID organizationId values', () => {
    expect(SecurityReviewOwnerSchema.safeParse({ organizationId: 'not-a-uuid' }).success).toBe(
      false
    );
  });

  it('rejects empty userId values', () => {
    expect(SecurityReviewOwnerSchema.safeParse({ userId: '' }).success).toBe(false);
  });
});

describe('security owner predicates and command owner conversion', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';

  it('narrows organization and user owners', () => {
    const org = { organizationId };
    const user = { userId: 'user-1' };
    expect(isOrgSecurityOwner(org)).toBe(true);
    expect(isUserSecurityOwner(org)).toBe(false);
    expect(isOrgSecurityOwner(user)).toBe(false);
    expect(isUserSecurityOwner(user)).toBe(true);
  });

  it('converts each owner into a command owner', () => {
    expect(toSecurityAgentCommandOwner({ organizationId })).toEqual({
      type: 'org',
      id: organizationId,
    });
    expect(toSecurityAgentCommandOwner({ userId: 'user-1' })).toEqual({
      type: 'user',
      id: 'user-1',
    });
  });

  it('throws when no owner identifier is present', () => {
    expect(() => toSecurityAgentCommandOwner({})).toThrow('Invalid Security Agent owner');
  });
});

describe('decideAutoAnalysisEligibility', () => {
  it('treats null severity as low-ranked eligible work at the all threshold', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: null,
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'all',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: true,
      severityRank: 3,
      severityWasUnknown: true,
      boundarySkipped: false,
    });
  });

  it('rejects pre-enable findings while include-existing stays disabled', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T08:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'high',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'high',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: false,
      severityRank: 1,
      severityWasUnknown: false,
      boundarySkipped: true,
    });
  });

  it('rejects eligible-severity findings when automatic analysis config is disabled', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'critical',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: false,
        autoAnalysisMinSeverity: 'critical',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: false,
      severityRank: 0,
      severityWasUnknown: false,
      boundarySkipped: false,
    });
  });

  it('rejects eligible-severity findings when the Security Agent config is disabled', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'critical',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: false,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'critical',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: false,
      severityRank: 0,
      severityWasUnknown: false,
      boundarySkipped: false,
    });
  });

  it('rejects closed findings even when severity and timestamps are eligible', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'fixed',
        findingSeverity: 'critical',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'critical',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: false,
      severityRank: 0,
      severityWasUnknown: false,
      boundarySkipped: false,
    });
  });

  it('requires an auto-analysis enable timestamp before work can launch', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'critical',
        autoAnalysisEnabledAt: null,
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'critical',
        autoAnalysisIncludeExisting: true,
      })
    ).toEqual({
      eligible: false,
      severityRank: 0,
      severityWasUnknown: false,
      boundarySkipped: false,
    });
  });

  it('keeps low-ranked unknown severity below stricter thresholds', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T10:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'unexpected',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'medium',
        autoAnalysisIncludeExisting: false,
      })
    ).toEqual({
      eligible: false,
      severityRank: 3,
      severityWasUnknown: true,
      boundarySkipped: false,
    });
  });

  it('keeps pre-enable findings eligible when include-existing is enabled', () => {
    expect(
      decideAutoAnalysisEligibility({
        findingCreatedAt: '2026-05-18T08:00:00.000Z',
        findingStatus: 'open',
        findingSeverity: 'high',
        autoAnalysisEnabledAt: '2026-05-18T09:00:00.000Z',
        isAgentEnabled: true,
        autoAnalysisEnabled: true,
        autoAnalysisMinSeverity: 'high',
        autoAnalysisIncludeExisting: true,
      })
    ).toEqual({
      eligible: true,
      severityRank: 1,
      severityWasUnknown: false,
      boundarySkipped: false,
    });
  });
});
