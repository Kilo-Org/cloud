import { USAGE_TABLE_ROW_LIMIT } from '@kilocode/app-shared/utils';
import {
  AutoRoutingBreakdownInputSchema,
  AutoRoutingTableInputSchema,
  DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT,
} from '@/routers/auto-routing-analytics-schemas';
import {
  BreakdownInputSchema,
  DEFAULT_BREAKDOWN_LIMIT,
  DEFAULT_DASHBOARD_BREAKDOWN_LIMITS,
  DEFAULT_TABLE_LIMIT,
  DIMENSION_FILTER_FIELDS,
  DashboardInputSchema,
  MAX_BREAKDOWN_LIMIT,
  MAX_TABLE_GROUP_BY,
  MAX_TABLE_LIMIT,
  TableInputSchema,
} from '@/routers/usage-analytics-schemas';
import {
  EMPTY_FILTERS,
  USAGE_BREAKDOWN_LIMITS,
  USAGE_TABLE_DISPLAY_ROWS,
  USAGE_TABLE_EXPORT_ROWS,
  USAGE_TABLE_INITIAL_ROWS,
  accountTypeOf,
  commonFilters,
  filterKeyForDimension,
  personalUsageQueryInputs,
  pickFiltersInput,
  type UsageFilters,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';
import { USAGE_DIMENSIONS, type AccountFilter } from './types';

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

const filters: UsageFilters = {
  ...EMPTY_FILTERS,
  models: ['kilo/model'],
};

describe('filter registry', () => {
  it('derives every UI dimension filter key from the router mapping', () => {
    const expectedKeys = USAGE_DIMENSIONS.flatMap(dimension => {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      return [include, exclude];
    });
    expect(Object.keys(EMPTY_FILTERS).sort()).toEqual([...expectedKeys].sort());

    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      expect(filterKeyForDimension(dimension, 'include')).toBe(include);
      expect(filterKeyForDimension(dimension, 'exclude')).toBe(exclude);
      expect(EMPTY_FILTERS[include]).toEqual([]);
      expect(EMPTY_FILTERS[exclude]).toEqual([]);
    }
  });

  it('picks every non-empty filter under its canonical key', () => {
    const filters: UsageFilters = { ...EMPTY_FILTERS };
    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      filters[include] = [`${dimension}-included`];
      filters[exclude] = [`${dimension}-excluded`];
    }

    const picked = pickFiltersInput(filters);

    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      expect(picked[include]).toEqual([`${dimension}-included`]);
      expect(picked[exclude]).toEqual([`${dimension}-excluded`]);
    }

    const emptyPicked = pickFiltersInput(EMPTY_FILTERS);
    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      expect(emptyPicked[include]).toBeUndefined();
      expect(emptyPicked[exclude]).toBeUndefined();
    }
  });
});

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

describe('shared usage analytics limits and defaults', () => {
  const sharedBase = commonFilters({
    organizationId: '00000000-0000-4000-8000-000000000001',
    organizationIds: null,
    dateRange,
    granularity: 'day',
    costSource: 'cost',
    filters,
    viewAs: 'org-wide',
  });

  it('keeps the shared constants at their published values', () => {
    expect(MAX_BREAKDOWN_LIMIT).toBe(100);
    expect(DEFAULT_BREAKDOWN_LIMIT).toBe(15);
    expect(MAX_TABLE_GROUP_BY).toBe(3);
    expect(USAGE_TABLE_ROW_LIMIT).toBe(10_000);
    expect(MAX_TABLE_LIMIT).toBe(USAGE_TABLE_ROW_LIMIT);
    expect(DEFAULT_TABLE_LIMIT).toBe(1_000);
    expect(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS).toEqual({
      feature: 20,
      model: 10,
      project: 10,
      user: 10,
    });
  });

  it('derives client query helpers from the shared constants', () => {
    expect(USAGE_TABLE_EXPORT_ROWS).toBe(MAX_TABLE_LIMIT);
    expect(USAGE_BREAKDOWN_LIMITS).toEqual({
      ...DEFAULT_DASHBOARD_BREAKDOWN_LIMITS,
      table: USAGE_TABLE_INITIAL_ROWS + 1,
    });
  });

  it('derives breakdown, table, and dashboard schema bounds and defaults from the shared constants', () => {
    const breakdown = BreakdownInputSchema.parse({
      ...sharedBase,
      dimension: 'model',
      metric: 'cost',
    });
    expect(breakdown.limit).toBe(DEFAULT_BREAKDOWN_LIMIT);

    const table = TableInputSchema.parse({
      ...sharedBase,
      groupBy: Array.from({ length: MAX_TABLE_GROUP_BY }, () => 'model'),
      limit: MAX_TABLE_LIMIT,
    });
    expect(table.limit).toBe(MAX_TABLE_LIMIT);
    expect(
      TableInputSchema.safeParse({
        ...sharedBase,
        groupBy: Array.from({ length: MAX_TABLE_GROUP_BY + 1 }, () => 'model'),
      }).success
    ).toBe(false);
    expect(
      TableInputSchema.safeParse({ ...sharedBase, groupBy: [], limit: MAX_TABLE_LIMIT + 1 }).success
    ).toBe(false);

    const dashboard = DashboardInputSchema.parse({
      ...sharedBase,
      featureLimit: MAX_BREAKDOWN_LIMIT,
      modelLimit: MAX_BREAKDOWN_LIMIT,
      projectLimit: MAX_BREAKDOWN_LIMIT,
      userLimit: MAX_BREAKDOWN_LIMIT,
      tableLimit: MAX_TABLE_LIMIT,
      tableGroupBy: Array.from({ length: MAX_TABLE_GROUP_BY }, () => 'model'),
    });
    expect(dashboard.tableLimit).toBe(MAX_TABLE_LIMIT);
    expect(dashboard.featureLimit).toBe(MAX_BREAKDOWN_LIMIT);

    const dashboardDefaults = DashboardInputSchema.parse(sharedBase);
    expect(dashboardDefaults.featureLimit).toBe(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.feature);
    expect(dashboardDefaults.modelLimit).toBe(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.model);
    expect(dashboardDefaults.projectLimit).toBe(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.project);
    expect(dashboardDefaults.userLimit).toBe(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.user);
    expect(dashboardDefaults.tableLimit).toBe(DEFAULT_TABLE_LIMIT);

    expect(
      DashboardInputSchema.safeParse({ ...sharedBase, featureLimit: MAX_BREAKDOWN_LIMIT + 1 })
        .success
    ).toBe(false);
    expect(
      DashboardInputSchema.safeParse({
        ...sharedBase,
        tableGroupBy: Array.from({ length: MAX_TABLE_GROUP_BY + 1 }, () => 'model'),
      }).success
    ).toBe(false);
  });

  it('derives auto-routing schema bounds and defaults from the shared constants', () => {
    expect(DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT).toBe(MAX_BREAKDOWN_LIMIT);

    const breakdown = AutoRoutingBreakdownInputSchema.parse({
      ...sharedBase,
      dimension: 'model',
      metric: 'cost',
    });
    expect(breakdown.limit).toBe(DEFAULT_AUTO_ROUTING_BREAKDOWN_LIMIT);
    expect(
      AutoRoutingBreakdownInputSchema.safeParse({
        ...sharedBase,
        dimension: 'model',
        metric: 'cost',
        limit: MAX_BREAKDOWN_LIMIT + 1,
      }).success
    ).toBe(false);

    const table = AutoRoutingTableInputSchema.parse({
      ...sharedBase,
      groupBy: Array.from({ length: MAX_TABLE_GROUP_BY }, () => 'model'),
      limit: MAX_TABLE_LIMIT,
    });
    expect(table.limit).toBe(MAX_TABLE_LIMIT);
    expect(
      AutoRoutingTableInputSchema.safeParse({
        ...sharedBase,
        groupBy: [],
        limit: MAX_TABLE_LIMIT + 1,
      }).success
    ).toBe(false);
    expect(
      AutoRoutingTableInputSchema.safeParse({
        ...sharedBase,
        groupBy: Array.from({ length: MAX_TABLE_GROUP_BY + 1 }, () => 'model'),
      }).success
    ).toBe(false);
  });
});

describe('usage table row limits', () => {
  it('bounds the initial table query to the initial display rows plus one truncation sentinel', () => {
    expect(USAGE_TABLE_INITIAL_ROWS).toBe(100);
    expect(USAGE_TABLE_DISPLAY_ROWS).toBe(500);
    expect(USAGE_TABLE_EXPORT_ROWS).toBe(10_000);
    expect(USAGE_BREAKDOWN_LIMITS.table).toBe(101);

    const inputs = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'cost',
      groupBy: 'none',
      personalScope: 'personal-only',
    });

    expect(inputs.dashboard.tableLimit).toBe(101);
  });
});

describe('personalUsageQueryInputs', () => {
  it('consolidates metric and grouping into the single dashboard query input', () => {
    const inputs = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'requests',
      groupBy: 'model',
      personalScope: 'personal-only',
    });

    expect(inputs.dashboard).toMatchObject({
      metric: 'requests',
      splitBy: 'model',
      tableGroupBy: ['model'],
      tableLimit: USAGE_BREAKDOWN_LIMITS.table,
    });
    expect(Object.keys(inputs)).toEqual(['dashboard']);
  });

  it('omits splitBy while keeping an empty table group for groupBy none', () => {
    const inputs = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'cost',
      groupBy: 'none',
      personalScope: 'personal-only',
    });

    expect(inputs.dashboard.splitBy).toBeUndefined();
    expect(inputs.dashboard.tableGroupBy).toEqual([]);
  });

  it('omits accountType across every personal dashboard query input', () => {
    const inputs = personalUsageQueryInputs({
      dateRange,
      granularity: 'day',
      costSource: 'cost',
      filters,
      chartMetric: 'cost',
      groupBy: 'model',
      personalScope: 'personal-only',
    });

    for (const [name, input] of Object.entries(inputs)) {
      expect({ name, accountType: input.accountType }).toEqual({
        name,
        accountType: undefined,
      });
    }
  });

  it('forwards inference provider filters to every personal dashboard query input', () => {
    const inputs = personalUsageQueryInputs({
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
    });

    for (const [name, input] of Object.entries(inputs)) {
      expect({
        name,
        inferenceProviders: input.inferenceProviders,
        excludedInferenceProviders: input.excludedInferenceProviders,
      }).toEqual({
        name,
        inferenceProviders: ['provider-a'],
        excludedInferenceProviders: ['provider-b'],
      });
    }
  });

  it('omits empty inference provider filters across every personal dashboard query input', () => {
    const inputs = personalUsageQueryInputs({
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
    });

    for (const [name, input] of Object.entries(inputs)) {
      expect({
        name,
        inferenceProviders: input.inferenceProviders,
        excludedInferenceProviders: input.excludedInferenceProviders,
      }).toEqual({
        name,
        inferenceProviders: undefined,
        excludedInferenceProviders: undefined,
      });
    }
  });
});
