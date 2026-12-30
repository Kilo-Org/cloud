import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_FAILURE_RESPONSIBILITY_FILTER,
  failureReasonLabel,
  getObservedHealthStats,
  hasExhaustiveFailureReasonLabels,
} from './health-summary';
import { CLOUD_AGENT_FAILURE_REASONS } from '@kilocode/worker-utils/cloud-agent-failure';

const mockSummaryData = {
  completedRuns: 1,
  failedRuns: 1,
  interruptedRuns: 0,
  sessionsObserved: 2,
  setupFailures: 0,
  platformFailures: 1,
  providerFailures: 0,
  userFailures: 0,
  unknownFailures: 0,
  runFailureRate: 0.5,
  setupFailureRate: 0,
};
const mockTopErrorsData = {
  topErrors: [
    {
      source: 'run' as const,
      stage: 'pre_dispatch',
      code: 'sandbox_connect_failed',
      responsibility: 'platform' as const,
      reason: 'context_limit' as const,
      count: 1,
      affectedSessions: 1,
      knownSandboxes: 1,
      sessionsWithoutSandbox: 0,
      latestDiagnostic: null,
    },
  ],
  errorTotals: { groups: 1, events: 1 },
};
const mockSummaryHook = jest.fn((..._args: unknown[]) => ({
  data: mockSummaryData,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: jest.fn(),
}));
const mockTopErrorsHook = jest.fn((..._args: unknown[]) => ({
  data: mockTopErrorsData,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: jest.fn(),
}));

jest.mock('@/app/admin/api/cloud-agent-next/hooks', () => ({
  useCloudAgentNextHealthSummary: mockSummaryHook,
  useCloudAgentNextHealthTopErrors: mockTopErrorsHook,
  useCloudAgentNextHealthErrorSessions: () => ({
    data: { rows: [] },
    isLoading: false,
  }),
}));
jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/select', () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

describe('failure responsibility summary', () => {
  const reactGlobal = globalThis as typeof globalThis & { React?: typeof React };
  let hadReact = false;

  beforeEach(() => {
    hadReact = 'React' in reactGlobal;
    reactGlobal.React = React;
  });

  afterEach(() => {
    if (hadReact) reactGlobal.React = React;
    else Reflect.deleteProperty(reactGlobal, 'React');
  });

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

  it('keeps the filter-independent summary query decoupled from responsibility selection', async () => {
    const reactGlobal = globalThis as typeof globalThis & { React?: typeof React };
    const previousReact = reactGlobal.React;
    reactGlobal.React = React;
    try {
      const { default: CloudAgentNextOutcomesPage } = await import('./CloudAgentNextOutcomesPage');
      mockSummaryHook.mockClear();
      mockTopErrorsHook.mockClear();

      renderToStaticMarkup(createElement(CloudAgentNextOutcomesPage));

      expect(mockSummaryHook).toHaveBeenCalledTimes(1);
      const summaryCall = mockSummaryHook.mock.calls[0] ?? [];
      expect(summaryCall).toHaveLength(2);
      expect(summaryCall[0]).not.toHaveProperty('responsibility');
      expect(summaryCall[1]).toBe(false);
      expect(mockTopErrorsHook).toHaveBeenCalledTimes(1);
      const topErrorsCall = mockTopErrorsHook.mock.calls[0] ?? [];
      expect(topErrorsCall).toHaveLength(3);
      expect(topErrorsCall[0]).not.toHaveProperty('responsibility');
      expect(topErrorsCall[1]).toBe(false);
      expect(topErrorsCall[2]).toBe('platform');
    } finally {
      if (previousReact) reactGlobal.React = previousReact;
      else Reflect.deleteProperty(reactGlobal, 'React');
    }
  });

  it('renders an error state instead of an indefinite skeleton when top errors fail', async () => {
    const { TopErrorsSection } = await import('./CloudAgentNextOutcomesPage');
    const html = renderToStaticMarkup(
      createElement(TopErrorsSection, {
        isLoading: false,
        data: undefined,
        error: new Error('boom'),
        interval: {
          startDate: '2035-01-10T09:34:56.789Z',
          endDate: '2035-01-10T12:34:56.789Z',
        },
        responsibility: 'platform',
        summary: mockSummaryData as never,
        onResponsibilityChange: () => {},
      })
    );

    expect(html).toContain('Could not load Cloud Agent top errors. Use Refresh to try again.');
    expect(html).not.toContain('Loading Cloud Agent top errors');
  });

  it('renders the top-errors skeleton only while the query is loading', async () => {
    const { TopErrorsSection } = await import('./CloudAgentNextOutcomesPage');
    const html = renderToStaticMarkup(
      createElement(TopErrorsSection, {
        isLoading: true,
        data: undefined,
        error: null,
        interval: {
          startDate: '2035-01-10T09:34:56.789Z',
          endDate: '2035-01-10T12:34:56.789Z',
        },
        responsibility: 'platform',
        summary: mockSummaryData as never,
        onResponsibilityChange: () => {},
      })
    );

    expect(html).toContain('Loading Cloud Agent top errors');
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
