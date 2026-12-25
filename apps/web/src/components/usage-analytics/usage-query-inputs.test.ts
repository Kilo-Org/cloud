import {
  EMPTY_FILTERS,
  accountTypeOf,
  commonFilters,
  personalUsageQueryInputs,
  usageDashboardQueryInput,
  type UsageFilters,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';
import type { AccountFilter } from './types';

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

const filters: UsageFilters = {
  ...EMPTY_FILTERS,
  models: ['kilo/model'],
};

describe('accountTypeOf', () => {
  it('returns undefined for omitted and "all" filters', () => {
    expect(accountTypeOf(undefined)).toBeUndefined();
    expect(accountTypeOf('all')).toBeUndefined();
  });

  it.each<AccountFilter>(['people', 'bots'])('preserves %s verbatim', filter => {
    expect(accountTypeOf(filter)).toBe(filter);
  });
});

describe('commonFilters', () => {
  it.each<[AccountFilter | undefined, 'people' | 'bots' | undefined]>([
    [undefined, undefined],
    ['all', undefined],
    ['people', 'people'],
    ['bots', 'bots'],
  ])('maps accountFilter %s to accountType %s', (accountFilter, expected) => {
    const input = commonFilters({
      organizationId: 'org-1',
      organizationIds: null,
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      viewAs: 'org-wide',
      accountFilter,
    });

    expect(input.accountType).toBe(expected);
  });

  it('maps accountType consistently across single-org, multi-org, and personal scopes', () => {
    const base: Omit<UsageQueryCommonArgs, 'organizationId' | 'organizationIds' | 'personalScope'> =
      {
        dateRange,
        granularity: 'day',
        costSource: 'cost',
        filters,
        accountFilter: 'bots',
      };

    expect(
      commonFilters({
        ...base,
        organizationId: 'org-1',
        organizationIds: null,
        viewAs: 'org-wide',
      })
    ).toMatchObject({
      organizationId: 'org-1',
      organizationIds: undefined,
      accountType: 'bots',
    });

    expect(
      commonFilters({
        ...base,
        organizationId: null,
        organizationIds: ['org-1', 'org-2'],
        viewAs: 'org-wide',
      })
    ).toMatchObject({
      organizationId: undefined,
      organizationIds: ['org-1', 'org-2'],
      accountType: 'bots',
    });

    expect(
      commonFilters({
        ...base,
        organizationId: null,
        organizationIds: null,
        personalScope: 'personal-only',
      })
    ).toMatchObject({
      organizationId: undefined,
      organizationIds: undefined,
      personalScope: 'personal-only',
      accountType: 'bots',
    });

    expect(
      commonFilters({
        ...base,
        accountFilter: 'people',
        organizationId: null,
        organizationIds: null,
        personalScope: 'include-orgs',
      })
    ).toMatchObject({
      personalScope: 'include-orgs',
      accountType: 'people',
    });
  });

  it('omits accountType for an "all" account filter', () => {
    const input = commonFilters({
      organizationId: 'org-1',
      organizationIds: null,
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      viewAs: 'org-wide',
      accountFilter: 'all',
    });

    expect(input.accountType).toBeUndefined();
  });

  it('forwards inference provider filters under their current keys', () => {
    const input = commonFilters({
      organizationId: 'org-1',
      organizationIds: null,
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters: {
        ...filters,
        inferenceProviders: ['provider-a'],
        excludedInferenceProviders: ['provider-b'],
      },
      viewAs: 'org-wide',
    });

    expect(input).toMatchObject({
      inferenceProviders: ['provider-a'],
      excludedInferenceProviders: ['provider-b'],
    });
    expect(input).not.toHaveProperty('providers');
    expect(input).not.toHaveProperty('excludedProviders');
  });

  it('omits empty inference provider filters', () => {
    const input = commonFilters({
      organizationId: 'org-1',
      organizationIds: null,
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters: {
        ...filters,
        inferenceProviders: [],
        excludedInferenceProviders: [],
      },
      viewAs: 'org-wide',
    });

    expect(input.inferenceProviders).toBeUndefined();
    expect(input.excludedInferenceProviders).toBeUndefined();
  });
});

describe('personalUsageQueryInputs', () => {
  it('builds one getDashboard input matching the client dashboard hook shape', () => {
    const inputs = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'cost',
      groupBy: 'model',
      personalScope: 'personal-only',
    });

    expect(Object.keys(inputs)).toEqual(['dashboard']);
    expect(inputs.dashboard).toMatchObject({
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      organizationId: undefined,
      organizationIds: undefined,
      personalScope: 'personal-only',
      viewAs: 'self',
      allowPartialHistory: true,
      accountType: undefined,
      metric: 'cost',
      splitBy: 'model',
      tableGroupBy: ['model'],
      includeUserBreakdown: false,
      models: ['kilo/model'],
      inferenceProviders: undefined,
      excludedInferenceProviders: undefined,
    });
    expect(inputs.dashboard).toEqual(
      usageDashboardQueryInput({
        organizationId: null,
        organizationIds: null,
        dateRange,
        granularity: 'day',
        costSource: 'cost',
        filters,
        personalScope: 'personal-only',
        viewAs: 'self',
        allowPartialHistory: true,
        chartMetric: 'cost',
        groupBy: 'model',
      })
    );
  });

  it('maps groupBy "none" to an omitted split and an ungrouped table', () => {
    const { dashboard } = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'requests',
      groupBy: 'none',
      personalScope: 'personal-only',
    });

    expect(dashboard.splitBy).toBeUndefined();
    expect(dashboard.tableGroupBy).toEqual([]);
    expect(dashboard.metric).toBe('requests');
  });

  it('forwards inference provider filters and omits empty ones', () => {
    const withFilters = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters: {
        ...filters,
        inferenceProviders: ['provider-a'],
        excludedInferenceProviders: ['provider-b'],
      },
      chartMetric: 'cost',
      groupBy: 'model',
      personalScope: 'personal-only',
    }).dashboard;
    expect(withFilters.inferenceProviders).toEqual(['provider-a']);
    expect(withFilters.excludedInferenceProviders).toEqual(['provider-b']);

    const withoutFilters = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters: {
        ...filters,
        inferenceProviders: [],
        excludedInferenceProviders: [],
      },
      chartMetric: 'cost',
      groupBy: 'model',
      personalScope: 'personal-only',
    }).dashboard;
    expect(withoutFilters.inferenceProviders).toBeUndefined();
    expect(withoutFilters.excludedInferenceProviders).toBeUndefined();
  });
});
