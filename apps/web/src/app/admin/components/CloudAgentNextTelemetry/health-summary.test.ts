import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_FAILURE_RESPONSIBILITY_FILTER,
  failureReasonLabel,
  getObservedHealthStats,
  getOperationalFailureStats,
  hasExhaustiveFailureReasonLabels,
} from './health-summary';
import { CLOUD_AGENT_FAILURE_REASONS } from '@kilocode/worker-utils/cloud-agent-failure';

describe('getOperationalFailureStats', () => {
  it('reports run and setup failure rates over their own populations', () => {
    const stats = getOperationalFailureStats({
      completedRuns: 90,
      failedRuns: 7,
      setupFailures: 3,
      interruptedRuns: 25,
      sessionsObserved: 60,
    });

    expect(stats.runOutcomes).toBe(97);
    expect(stats.runFailureRatePercent).toBeCloseTo((7 / 97) * 100);
    expect(stats.sessionsObserved).toBe(60);
    expect(stats.setupFailureRatePercent).toBeCloseTo((3 / 60) * 100);
  });

  it('does not report a percentage when no operational outcomes were assessed', () => {
    expect(
      getOperationalFailureStats({
        completedRuns: 0,
        failedRuns: 0,
        setupFailures: 0,
        interruptedRuns: 4,
        sessionsObserved: 0,
      })
    ).toEqual({
      runOutcomes: 0,
      runFailureRatePercent: null,
      sessionsObserved: 0,
      setupFailureRatePercent: null,
    });
  });
});

describe('failure responsibility summary', () => {
  it('defaults the operational table to platform failures', () => {
    expect(DEFAULT_FAILURE_RESPONSIBILITY_FILTER).toBe('platform');
  });

  it('uses all observed outcomes as the shared percentage denominator', () => {
    const stats = getObservedHealthStats({
      completedRuns: 16,
      failedRuns: 21,
      setupFailures: 3,
      interruptedRuns: 2,
      sessionsObserved: 20,
      platformFailures: 9,
      providerFailures: 4,
      userFailures: 6,
      unknownFailures: 5,
    });

    expect(stats.observedOutcomes).toBe(42);
    expect(stats.observedRuns).toBe(39);
    expect(stats.setupFailures).toBe(3);
    expect(stats.outcomes.map(outcome => [outcome.kind, outcome.count])).toEqual([
      ['completed', 16],
      ['interrupted', 2],
      ['user', 6],
      ['platform', 9],
      ['provider', 4],
      ['unknown', 5],
    ]);
    expect(stats.outcomes.some(outcome => outcome.kind === 'provider')).toBe(true);
    expect(
      stats.outcomes.reduce((total, outcome) => total + (outcome.sharePercent ?? 0), 0)
    ).toBeCloseTo(100);
    expect(stats.outcomes.find(outcome => outcome.kind === 'platform')?.sharePercent).toBeCloseTo(
      (9 / 42) * 100
    );
  });

  it('does not manufacture percentages when no outcomes were observed', () => {
    const stats = getObservedHealthStats({
      completedRuns: 0,
      failedRuns: 0,
      setupFailures: 0,
      interruptedRuns: 0,
      sessionsObserved: 0,
      platformFailures: 0,
      providerFailures: 0,
      userFailures: 0,
      unknownFailures: 0,
    });

    expect(stats.observedOutcomes).toBe(0);
    expect(stats.observedRuns).toBe(0);
    expect(stats.outcomes.every(outcome => outcome.sharePercent === null)).toBe(true);
  });

  it('has a human-readable label for every shared reason', () => {
    expect(hasExhaustiveFailureReasonLabels()).toBe(true);
    expect(CLOUD_AGENT_FAILURE_REASONS.map(failureReasonLabel)).not.toContain('');
    expect(CLOUD_AGENT_FAILURE_REASONS.map(failureReasonLabel)).not.toContain(undefined);
    expect(failureReasonLabel('unclassified')).toBe('Unclassified');
  });

  it.each([
    ['context_limit', 'Context limit'],
    ['output_limit', 'Output limit'],
    ['content_filter', 'Content filter'],
    ['structured_output', 'Invalid structured output'],
    ['invalid_request', 'Model request rejected'],
    ['assistant_invalid_request', 'Assistant invalid request'],
    ['assistant_context_limit', 'Assistant context limit'],
    ['assistant_output_limit', 'Assistant output limit'],
    ['assistant_content_filter', 'Assistant content filter'],
    ['assistant_structured_output', 'Assistant structured output'],
    ['provider_ownership_unknown', 'Unknown provider ownership'],
    ['user_interrupt', 'User interrupt'],
    ['container_shutdown', 'Container shutdown'],
    ['container_limit_reached', 'Container limit reached'],
    ['compute_account_limit_reached', 'Compute account limit reached'],
    ['admission_capacity', 'Admission queue full'],
    ['system_interrupt', 'System interrupt'],
    ['wrapper_disconnected', 'Wrapper disconnected'],
    ['wrapper_startup', 'Wrapper startup failure'],
    ['wrapper_crash', 'Wrapper crash after activity'],
    ['assistant_no_reply', 'Assistant no reply'],
  ] as const)('labels %s as %s', (reason, label) => {
    expect(failureReasonLabel(reason)).toBe(label);
  });
});
