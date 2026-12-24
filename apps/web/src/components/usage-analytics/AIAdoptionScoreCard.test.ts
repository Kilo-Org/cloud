import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { DateRange } from './hooks';
import type { AIAdoptionScoreCard as AIAdoptionScoreCardComponent } from './AIAdoptionScoreCard';

// Classic JSX runtime resolution, mirroring the other component tests.
(globalThis as { React?: typeof React }).React = React;

const mockUseOrganizationAIAdoptionTimeseries = jest.fn();
const mockAIAdoptionChart = jest.fn();

type CapturedChartProps = {
  adoption: Record<string, unknown>;
  organizationId: string;
  periodControl?: React.ReactNode;
};

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationAIAdoptionTimeseries: (...args: unknown[]) =>
    mockUseOrganizationAIAdoptionTimeseries(...args),
}));

jest.mock('./AIAdoptionChart', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AIAdoptionChart: (props: CapturedChartProps) => {
      mockAIAdoptionChart(props);
      return ReactActual.createElement('div', { 'data-ai-adoption-chart': 'true' });
    },
  };
});

let AIAdoptionScoreCard: typeof AIAdoptionScoreCardComponent;

beforeAll(async () => {
  ({ AIAdoptionScoreCard } = await import('./AIAdoptionScoreCard'));
});

const ORGANIZATION_ID = 'org-1';
const DATE_RANGE: DateRange = {
  startDate: '2026-01-01',
  endDate: '2026-01-07',
};
const PERIOD_CONTROL = createElement('span', null, 'Period control');
const TIMESERIES = [
  {
    datetime: '2026-01-01T00:00:00.000Z',
    frequency: 40,
    depth: 20,
    coverage: 10,
  },
];

function renderCard(): CapturedChartProps {
  const html = renderToStaticMarkup(
    createElement(AIAdoptionScoreCard, {
      organizationId: ORGANIZATION_ID,
      dateRange: DATE_RANGE,
      periodControl: PERIOD_CONTROL,
    })
  );
  expect(html).toContain('data-ai-adoption-chart="true"');
  expect(mockAIAdoptionChart).toHaveBeenCalledTimes(1);
  return mockAIAdoptionChart.mock.calls[0]![0] as CapturedChartProps;
}

beforeEach(() => {
  mockUseOrganizationAIAdoptionTimeseries.mockReset();
  mockAIAdoptionChart.mockReset();
});

describe('AIAdoptionScoreCard', () => {
  it('marks adoption unavailable when the initial fetch fails without cached timeseries', () => {
    const error = new Error('fetch failed');
    const state = {
      error,
      isLoading: false,
      timeseries: undefined,
      weeklyTrends: { frequency: { change: 2.5, trend: 'up' } },
      userScores: [],
      isNewOrganization: false,
      unavailable: false,
    };
    mockUseOrganizationAIAdoptionTimeseries.mockReturnValue(state);

    const props = renderCard();

    expect(props.adoption).toEqual({ ...state, error, unavailable: true });
    expect(props.adoption).not.toBe(state);
  });

  it('preserves cached timeseries when a refetch fails', () => {
    const state = {
      error: new Error('refetch failed'),
      isLoading: false,
      timeseries: TIMESERIES,
      unavailable: false,
    };
    mockUseOrganizationAIAdoptionTimeseries.mockReturnValue(state);

    const props = renderCard();

    expect(props.adoption).toBe(state);
    expect(props.adoption.timeseries).toBe(TIMESERIES);
    expect(props.adoption.unavailable).not.toBe(true);
  });

  it.each([
    ['loading without timeseries', { isLoading: true, timeseries: undefined }],
    ['loaded timeseries', { isLoading: false, timeseries: TIMESERIES }],
    ['server-reported unavailable', { isLoading: false, timeseries: undefined, unavailable: true }],
  ] as const)('passes adoption through unchanged for %s', (_label, state) => {
    mockUseOrganizationAIAdoptionTimeseries.mockReturnValue(state);

    const props = renderCard();

    expect(props.adoption).toBe(state);
  });

  it('forwards the organization, date range, and period control', () => {
    mockUseOrganizationAIAdoptionTimeseries.mockReturnValue({
      isLoading: false,
      timeseries: TIMESERIES,
    });

    const props = renderCard();

    expect(mockUseOrganizationAIAdoptionTimeseries).toHaveBeenCalledTimes(1);
    expect(mockUseOrganizationAIAdoptionTimeseries).toHaveBeenCalledWith(
      ORGANIZATION_ID,
      DATE_RANGE.startDate,
      DATE_RANGE.endDate
    );
    expect(props.organizationId).toBe(ORGANIZATION_ID);
    expect(props.periodControl).toBe(PERIOD_CONTROL);
  });
});
