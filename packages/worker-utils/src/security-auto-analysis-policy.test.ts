import { describe, expect, it } from 'vitest';
import {
  MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR,
  MANUAL_ANALYSIS_START_ROUTE_PATH,
  QUEUE_STATUS_FINDING_PROJECTION,
  SECURITY_ANALYSIS_QUEUE_STATUS,
  SecurityFindingAnalysisStatus,
  decideAutoAnalysisEligibility,
  projectFindingAnalysisStatus,
  resolveLegacyAnalysisDrift,
  resolveSecurityAnalysisLifecycle,
} from './security-auto-analysis-policy.js';

describe('manual analysis start wire contract', () => {
  it('publishes the canonical manual analysis route path and disabled-routing message', () => {
    expect(MANUAL_ANALYSIS_START_ROUTE_PATH).toBe('/internal/manual-analysis-start');
    expect(MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR).toBe(
      'Manual analysis Worker routing is disabled'
    );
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

  it('projects the canonical queue status onto the finding status contract', () => {
    expect(QUEUE_STATUS_FINDING_PROJECTION).toMatchObject({
      queued: { type: 'preserve' },
      pending: { type: 'set', status: SecurityFindingAnalysisStatus.PENDING },
      running: { type: 'set', status: SecurityFindingAnalysisStatus.RUNNING },
      completed: { type: 'set', status: SecurityFindingAnalysisStatus.COMPLETED },
      failed: { type: 'set', status: SecurityFindingAnalysisStatus.FAILED },
    });
    expect(projectFindingAnalysisStatus('start-sandbox-running')).toEqual({
      type: 'set',
      status: SecurityFindingAnalysisStatus.RUNNING,
    });
    expect(projectFindingAnalysisStatus('callback-completed')).toEqual({
      type: 'set',
      status: SecurityFindingAnalysisStatus.COMPLETED,
    });
    expect(projectFindingAnalysisStatus('callback-failed')).toEqual({
      type: 'set',
      status: SecurityFindingAnalysisStatus.FAILED,
    });
    expect(projectFindingAnalysisStatus('start-failed-retryable')).toEqual({ type: 'clear' });
    expect(projectFindingAnalysisStatus('reopen-queued')).toEqual({ type: 'clear-pending' });
    expect(projectFindingAnalysisStatus('prelaunch-skip')).toEqual({ type: 'clear-pending' });
    expect(projectFindingAnalysisStatus('stale-requeue')).toEqual({ type: 'clear' });
  });

  it('legacy terminal finding state wins over a stale active queue row', () => {
    expect(
      resolveSecurityAnalysisLifecycle({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.RUNNING,
      })
    ).toMatchObject({
      effectiveStatus: 'running',
      isActive: true,
      isInflight: true,
      callbackAttemptState: 'running',
      legacyTerminalOverride: false,
    });
    expect(
      resolveSecurityAnalysisLifecycle({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.PENDING,
      })
    ).toMatchObject({
      effectiveStatus: 'pending',
      isActive: true,
      isInflight: true,
      callbackAttemptState: 'not-yet-running',
    });
    expect(
      resolveSecurityAnalysisLifecycle({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.PENDING,
      })
    ).toMatchObject({ effectiveStatus: 'running', callbackAttemptState: 'inactive' });
    expect(
      resolveSecurityAnalysisLifecycle({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.COMPLETED,
      })
    ).toMatchObject({
      effectiveStatus: 'completed',
      isActive: false,
      isTerminal: true,
      callbackAttemptState: 'inactive',
      legacyTerminalOverride: true,
    });
    expect(
      resolveSecurityAnalysisLifecycle({
        queueStatus: null,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.FAILED,
      })
    ).toMatchObject({
      effectiveStatus: 'failed',
      isActive: false,
      isTerminal: true,
      legacyTerminalOverride: false,
    });
  });

  it('converges legacy drifted queue rows without downgrading terminal findings', () => {
    expect(
      resolveLegacyAnalysisDrift({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.PENDING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.COMPLETED,
      })
    ).toEqual({
      queueStatus: 'pending',
      proposedQueueStatus: 'completed',
      findingAnalysisStatus: 'completed',
      drifted: true,
    });
    expect(
      resolveLegacyAnalysisDrift({
        queueStatus: SECURITY_ANALYSIS_QUEUE_STATUS.RUNNING,
        findingAnalysisStatus: SecurityFindingAnalysisStatus.RUNNING,
      })
    ).toEqual({
      queueStatus: 'running',
      proposedQueueStatus: 'running',
      findingAnalysisStatus: 'running',
      drifted: false,
    });
  });
});
