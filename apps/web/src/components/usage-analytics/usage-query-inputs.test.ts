import {
  DIMENSION_FILTER_KEYS,
  EMPTY_FILTERS,
  accountTypeOf,
  commonFilters,
  filterKeyFor,
  personalUsageQueryInputs,
  type UsageFilters,
  type UsageQueryCommonArgs,
} from './usage-query-inputs';
import { VALID_DIMENSIONS, type AccountFilter, type FilterDirection } from './types';

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

const filters: UsageFilters = {
  ...EMPTY_FILTERS,
  models: ['kilo/model'],
};

describe('DIMENSION_FILTER_KEYS', () => {
  it('covers every canonical dimension and direction with a UsageFilters key', () => {
    const directions: readonly FilterDirection[] = ['include', 'exclude'];
    const keys = new Set<string>();

    expect(Object.keys(DIMENSION_FILTER_KEYS)).toEqual([...VALID_DIMENSIONS]);
    for (const dimension of VALID_DIMENSIONS) {
      for (const direction of directions) {
        const key = filterKeyFor(dimension, direction);
        expect(key).toBe(DIMENSION_FILTER_KEYS[dimension][direction]);
        expect(Object.keys(EMPTY_FILTERS)).toContain(key);
        keys.add(key);
      }
    }

    expect(keys.size).toBe(Object.keys(EMPTY_FILTERS).length);
  });

  it('maps include and exclude directions to distinct keys for each dimension', () => {
    for (const dimension of VALID_DIMENSIONS) {
      expect(filterKeyFor(dimension, 'include')).not.toBe(filterKeyFor(dimension, 'exclude'));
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

describe('personalUsageQueryInputs', () => {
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
