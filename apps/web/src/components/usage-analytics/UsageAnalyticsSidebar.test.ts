import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  resolvePersonalView,
  UsageAnalyticsSidebar,
} from './UsageAnalyticsSidebar';
import { EMPTY_FILTERS } from './hooks';
import { ORG_SCOPE_SELF } from './useUsageDashboardState';

// The filter popover queries tRPC, which is outside the scope of these SSR
// selector-label assertions.
jest.mock('./FilterGeneratorPopover', () => ({
  FilterGeneratorPopover: () => null,
}));
type UsageAnalyticsSidebarProps = React.ComponentProps<typeof UsageAnalyticsSidebar>;

// The web Jest transform compiles JSX with the classic runtime, so components
// without an explicit React import resolve `React` as a free variable.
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
    metricOptions: ['cost', 'requests'],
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

describe('UsageAnalyticsSidebar selected labels', () => {
  it('renders resolved selected labels in SSR markup for every org-context filter', () => {
    const markup = renderToStaticMarkup(React.createElement(UsageAnalyticsSidebar, baseProps()));

    expect(selectValueLabels(markup)).toEqual([
      'Parent Org',
      'Past Week',
      'Hour',
      'Billed Cost',
      'Requests',
      'Date',
    ]);
    expect(markup).toContain('Cost Basis');
    expect(markup).toContain('Trend Metric');
    expect(markup).toContain('Group By');
  });

  it('renders the selected child org and self scope labels', () => {
    const childMarkup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsSidebar, baseProps({ orgScope: childOrg.organizationId }))
    );
    expect(selectValueLabels(childMarkup)[0]).toBe('Child Org');

    const selfMarkup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsSidebar, baseProps({ orgScope: ORG_SCOPE_SELF }))
    );
    expect(selectValueLabels(selfMarkup)[0]).toBe('My Usage');
  });

  it('does not label an unresolved child org scope as the parent organization', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsSidebar,
        baseProps({
          orgScope: childOrg.organizationId,
          childOrganizations: [],
        })
      )
    );

    expect(selectValueLabels(markup)[0]).toBe('Organization');
  });

  it('renders personal scope and advanced filter selections', () => {
    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsSidebar,
        baseProps({
          context: 'personal',
          organizationId: null,
          organizations: [{ organizationId: 'org-1', organizationName: 'Acme' }],
          personalView: PERSONAL_VIEW_ALL_USAGE,
          costSource: 'market',
          chartMetric: 'cost',
          groupBy: 'model',
          period: '30d',
          granularity: 'day',
        })
      )
    );

    expect(selectValueLabels(markup)).toEqual([
      'All Usage',
      'Past Month',
      'Day',
      'Market Estimate',
      'Estimated Market Cost',
      'Model',
    ]);

    const personalOnlyMarkup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsSidebar,
        baseProps({
          context: 'personal',
          organizationId: null,
          organizations: [{ organizationId: 'org-1', organizationName: 'Acme' }],
          personalView: PERSONAL_VIEW_PERSONAL_ONLY,
        })
      )
    );
    expect(selectValueLabels(personalOnlyMarkup)[0]).toBe('Personal');

    const orgViewMarkup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsSidebar,
        baseProps({
          context: 'personal',
          organizationId: null,
          organizations: [{ organizationId: 'org-1', organizationName: 'Acme' }],
          personalView: 'org-1',
        })
      )
    );
    expect(selectValueLabels(orgViewMarkup)[0]).toBe('Acme');
  });

  it('clamps an unknown personal-view organization to personal only', () => {
    const organizations = [{ organizationId: 'org-1', organizationName: 'Acme' }];
    expect(resolvePersonalView('missing-org', organizations)).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
    expect(resolvePersonalView('org-1', organizations)).toBe('org-1');

    const markup = renderToStaticMarkup(
      React.createElement(
        UsageAnalyticsSidebar,
        baseProps({
          context: 'personal',
          organizationId: null,
          organizations,
          personalView: 'missing-org',
        })
      )
    );
    expect(selectValueLabels(markup)[0]).toBe('Personal');
  });
});
