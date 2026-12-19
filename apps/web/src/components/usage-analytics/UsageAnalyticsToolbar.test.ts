import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UsageAnalyticsMobileFilterBar, UsageAnalyticsToolbar } from './UsageAnalyticsToolbar';
import {
  PERSONAL_VIEW_PERSONAL_ONLY,
  type UsageAnalyticsSidebarProps,
} from './UsageAnalyticsSidebar';
import { EMPTY_FILTERS } from './hooks';

jest.mock('./FilterGeneratorPopover', () => ({
  FilterGeneratorPopover: () => null,
}));

(globalThis as { React?: typeof React }).React = React;

const { parseHTML } = createRequire(__filename)('linkedom') as {
  parseHTML: (html: string) => { document: Document };
};

function selectValueLabels(markup: string): string[] {
  const { document } = parseHTML(`<html><body>${markup}</body></html>`);
  return Array.from(
    document.querySelectorAll('[data-slot="select-value"]'),
    element => element.textContent?.trim() ?? ''
  );
}

const pageOrgId = 'org-parent';
const childOrg = { organizationId: 'org-child', organizationName: 'Child Org' };

function baseProps(
  overrides: Partial<UsageAnalyticsSidebarProps> = {}
): UsageAnalyticsSidebarProps {
  return {
    context: 'organization',
    organizationId: pageOrgId,
    organizationIds: [pageOrgId],
    dateRange: { startDate: '2026-12-11', endDate: '2026-12-18' },
    personalScope: 'personal-only',
    personalView: PERSONAL_VIEW_PERSONAL_ONLY,
    onPersonalViewChange: () => {},
    organizations: [],
    viewAs: 'org-wide',
    orgScope: pageOrgId,
    onOrgScopeChange: () => {},
    pageOrganizationId: pageOrgId,
    pageOrganizationName: 'Parent Org',
    childOrganizations: [childOrg],
    isParentOrg: true,
    canViewAllOrgUsers: true,
    isOrgWideView: true,
    period: '7d',
    onPeriodChange: () => {},
    showUsageControls: true,
    coverage: null,
    granularity: 'hour',
    onGranularityChange: () => {},
    granularityOptions: ['hour', 'day'],
    costSource: 'cost',
    onCostSourceChange: () => {},
    chartMetric: 'requests',
    onChartMetricChange: () => {},
    metricOptions: ['cost', 'requests', 'tokens'],
    groupBy: 'none',
    onGroupByChange: () => {},
    filters: EMPTY_FILTERS,
    activeFilters: [],
    onAddFilter: () => {},
    onRemoveFilter: () => {},
    onClearAllFilters: () => {},
    labelForDimensionValue: (_dim, value) => value,
    ...overrides,
  };
}

describe('UsageAnalyticsToolbar', () => {
  it('renders labeled desktop controls with disambiguated cost selectors', () => {
    const markup = renderToStaticMarkup(React.createElement(UsageAnalyticsToolbar, baseProps()));

    expect(markup).toContain('Cost Basis');
    expect(markup).toContain('Trend Metric');
    expect(markup).toContain('Group By');
    expect(markup).toContain('for="usage-toolbar-cost-basis"');
    expect(markup).toContain('for="usage-toolbar-trend-metric"');
    expect(markup).toContain('for="usage-toolbar-group-by"');
    expect(markup).not.toContain('w-80');
    expect(selectValueLabels(markup)).toEqual([
      'Parent Org',
      'Past Week',
      'Hour',
      'Billed Cost',
      'Requests',
      'Date',
    ]);
  });

  it('keeps Market Estimate and Estimated Market Cost distinct in the same toolbar', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsToolbar,
        baseProps({ costSource: 'market', chartMetric: 'cost' })
      )
    );

    expect(selectValueLabels(markup)).toEqual([
      'Parent Org',
      'Past Week',
      'Hour',
      'Market Estimate',
      'Estimated Market Cost',
      'Date',
    ]);
  });

  it('renders active filter chips with specific remove labels on desktop', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsToolbar,
        baseProps({
          activeFilters: [{ dimension: 'feature', direction: 'include', value: 'chat' }],
          labelForDimensionValue: (_dim, value) => (value === 'chat' ? 'Chat' : value),
        })
      )
    );

    expect(markup).toContain('Active filters');
    expect(markup).toContain('data-usage-active-filter="true"');
    expect(markup).toContain('aria-label="Remove Feature filter Chat"');
    expect(markup).toContain('Clear all');
  });

  it('caps active filter chips to the toolbar width so long values truncate', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsToolbar,
        baseProps({
          activeFilters: [{ dimension: 'project', direction: 'include', value: 'project-1' }],
          labelForDimensionValue: () => 'An extraordinarily long project label that must truncate',
        })
      )
    );

    const { document } = parseHTML(`<html><body>${markup}</body></html>`);
    const chip = document.querySelector('[data-usage-active-filter="true"]');
    expect(chip?.classList.contains('max-w-full')).toBe(true);
    expect(chip?.classList.contains('min-w-0')).toBe(true);
    const valueSpan = Array.from(chip?.querySelectorAll('span') ?? []).find(span =>
      span.textContent?.includes('extraordinarily long project')
    );
    expect(valueSpan?.classList.contains('min-w-0')).toBe(true);
    expect(valueSpan?.classList.contains('truncate')).toBe(true);
  });
});

describe('UsageAnalyticsMobileFilterBar', () => {
  it('summarizes non-default selections and active filter chips beside the Filters button', () => {
    const markup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsMobileFilterBar, {
        ...baseProps({
          costSource: 'market',
          chartMetric: 'tokens',
          groupBy: 'model',
          activeFilters: [{ dimension: 'feature', direction: 'exclude', value: 'chat' }],
          labelForDimensionValue: (_dim, value) => (value === 'chat' ? 'Chat' : value),
        }),
        onOpenFilters: () => {},
      })
    );

    expect(markup).toContain('>Filters<');
    expect(markup).toContain('Scope: Parent Org');
    expect(markup).toContain('Period: Past Week');
    expect(markup).toContain('Granularity: Hour');
    expect(markup).toContain('Cost Basis: Market Estimate');
    expect(markup).toContain('Trend Metric: Tokens');
    expect(markup).toContain('Group By: Model');
    expect(markup).toContain('data-usage-active-filter="true"');
    expect(markup).toContain('aria-label="Remove excluded Feature filter Chat"');
    expect(markup).toContain('Clear all');
  });

  it('omits default metric and grouping summary chips and shows the count badge', () => {
    const markup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsMobileFilterBar, {
        ...baseProps({
          chartMetric: 'cost',
          groupBy: 'none',
          activeFilters: [
            { dimension: 'feature', direction: 'include', value: 'chat' },
            { dimension: 'model', direction: 'include', value: 'gpt' },
          ],
        }),
        onOpenFilters: () => {},
      })
    );

    expect(markup).not.toContain('Trend Metric:');
    expect(markup).not.toContain('Group By:');
    expect(markup).toContain('2 active dimension filters');
  });

  it('hides the count badge and filter chips when usage controls are off', () => {
    const markup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsMobileFilterBar, {
        ...baseProps({
          showUsageControls: false,
          activeFilters: [{ dimension: 'feature', direction: 'include', value: 'chat' }],
        }),
        onOpenFilters: () => {},
      })
    );

    expect(markup).toContain('>Filters<');
    expect(markup).not.toContain('active dimension filters');
    expect(markup).not.toContain('data-usage-active-filter="true"');
    expect(markup).not.toContain('Clear all');
  });

  it('caps summary and active filter chips to the bar width so wrapped chips truncate', () => {
    const markup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsMobileFilterBar, {
        ...baseProps({
          activeFilters: [{ dimension: 'model', direction: 'include', value: 'model-1' }],
          labelForDimensionValue: () => 'A very long model value that exceeds a narrow column',
        }),
        onOpenFilters: () => {},
      })
    );

    const { document } = parseHTML(`<html><body>${markup}</body></html>`);
    const summaryChip = document.querySelector('[data-usage-summary-chip="true"]');
    expect(summaryChip?.classList.contains('max-w-full')).toBe(true);
    expect(summaryChip?.classList.contains('min-w-0')).toBe(true);
    const summaryLabel = summaryChip?.querySelector('span');
    expect(summaryLabel?.classList.contains('min-w-0')).toBe(true);
    expect(summaryLabel?.classList.contains('truncate')).toBe(true);

    const activeChip = document.querySelector('[data-usage-active-filter="true"]');
    expect(activeChip?.classList.contains('max-w-full')).toBe(true);
    expect(activeChip?.classList.contains('min-w-0')).toBe(true);
    const activeValue = Array.from(activeChip?.querySelectorAll('span') ?? []).find(span =>
      span.textContent?.includes('very long model value')
    );
    expect(activeValue?.classList.contains('min-w-0')).toBe(true);
    expect(activeValue?.classList.contains('truncate')).toBe(true);
  });
});
