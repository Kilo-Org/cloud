import { describe, expect, it } from 'vitest';
import {
  AUTO_ANALYSIS_FAILURE_CODES,
  AutoAnalysisFailureCodeSchema,
  AutoAnalysisOwnerMessageSchema,
  DEFAULT_SECURITY_AGENT_CONFIG,
  resolveSecurityAgentModels,
} from './types.js';
import type { SecurityFindingAnalysis } from './types.js';

describe('AutoAnalysisFailureCodeSchema', () => {
  const expectedCodes = [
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
  ];

  it('accepts the shared ordered failure codes and rejects unknown codes', () => {
    expect([...AUTO_ANALYSIS_FAILURE_CODES]).toEqual(expectedCodes);
    expect(AutoAnalysisFailureCodeSchema.options).toEqual(expectedCodes);
    for (const code of expectedCodes) {
      expect(AutoAnalysisFailureCodeSchema.parse(code)).toBe(code);
    }
    expect(AutoAnalysisFailureCodeSchema.safeParse('UNKNOWN_CODE').success).toBe(false);
  });

  it('keeps the stored analysis contract compatible with the shared JSONB type', () => {
    const analysis: SecurityFindingAnalysis = {
      analyzedAt: '2026-02-26T00:00:00.000Z',
      manualTriageCommandId: 'cmd_123',
    };
    expect(analysis.manualTriageCommandId).toBe('cmd_123');
  });
});

describe('AutoAnalysisOwnerMessageSchema', () => {
  it('accepts valid owner messages', () => {
    const parsed = AutoAnalysisOwnerMessageSchema.parse({
      ownerType: 'org',
      ownerId: 'org_123',
      dispatchId: 'dispatch_123',
      enqueuedAt: '2026-02-26T00:00:00.000Z',
    });

    expect(parsed.ownerType).toBe('org');
    expect(parsed.ownerId).toBe('org_123');
  });

  it('rejects messages with missing ownerId', () => {
    const result = AutoAnalysisOwnerMessageSchema.safeParse({
      ownerType: 'user',
      ownerId: '',
      dispatchId: 'dispatch_123',
      enqueuedAt: '2026-02-26T00:00:00.000Z',
    });

    expect(result.success).toBe(false);
  });
});

describe('DEFAULT_SECURITY_AGENT_CONFIG', () => {
  it('defaults to auto analysis mode and high threshold', () => {
    expect(DEFAULT_SECURITY_AGENT_CONFIG.analysis_mode).toBe('auto');
    expect(DEFAULT_SECURITY_AGENT_CONFIG.auto_analysis_min_severity).toBe('high');
  });

  it('defaults auto-remediation approval to not required', () => {
    expect(DEFAULT_SECURITY_AGENT_CONFIG.auto_remediation_require_approval).toBe(false);
  });
});

describe('resolveSecurityAgentModels', () => {
  it('prefers explicit triage and analysis model slugs independently', () => {
    expect(
      resolveSecurityAgentModels({
        model_slug: 'legacy/model',
        triage_model_slug: 'triage/model',
        analysis_model_slug: 'analysis/model',
      })
    ).toEqual({
      triageModel: 'triage/model',
      analysisModel: 'analysis/model',
      remediationModel: 'kilo-auto/efficient',
    });
  });

  it('uses legacy model_slug as fallback for triage and analysis without affecting remediation', () => {
    expect(resolveSecurityAgentModels({ model_slug: 'legacy/model' })).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: 'kilo-auto/efficient',
    });
  });
});
