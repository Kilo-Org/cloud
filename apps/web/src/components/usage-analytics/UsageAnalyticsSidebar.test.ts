import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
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

    expect(markup).toContain('Parent Org');
    expect(markup).toContain('Past Week');
    expect(markup).toContain('Hour');
    expect(markup).toContain('Cost');
    expect(markup).toContain('Requests');
    expect(markup).toContain('Date');
  });

  it('renders the selected child org and self scope labels', () => {
    const childMarkup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsSidebar, baseProps({ orgScope: childOrg.organizationId }))
    );
    expect(childMarkup).toContain('Child Org');

    const selfMarkup = renderToStaticMarkup(
      React.createElement(UsageAnalyticsSidebar, baseProps({ orgScope: ORG_SCOPE_SELF }))
    );
    expect(selfMarkup).toContain('My Usage');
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

    expect(markup).toContain('All Usage');
    expect(markup).toContain('Past Month');
    expect(markup).toContain('Day');
    expect(markup).toContain('Estimated Market Cost');
    expect(markup).toContain('Model');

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
    expect(personalOnlyMarkup).toContain('Personal');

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
    expect(orgViewMarkup).toContain('Acme');
  });
});
