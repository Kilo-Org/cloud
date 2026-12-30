import { DIMENSION_FILTER_FIELDS } from '@/routers/usage-analytics-schemas';
import {
  deserializeFiltersFromParams,
  parseDashboardStateFromParams,
  serializeDashboardStateToParams,
  serializeFiltersToParams,
} from './dashboard-state';
import { EMPTY_FILTERS, type UsageFilters } from './usage-query-inputs';
import { USAGE_DIMENSIONS } from './types';

describe('inferenceProvider filter URL persistence', () => {
  it('serializes inferenceProvider include and exclude filters as comma-separated params', () => {
    const params = new URLSearchParams();
    const filters: UsageFilters = {
      ...EMPTY_FILTERS,
      inferenceProviders: ['provider-a', 'provider-b'],
      excludedInferenceProviders: ['provider-c'],
    };

    serializeFiltersToParams(params, filters);

    expect(params.get('filter.include.inferenceProvider')).toBe('provider-a,provider-b');
    expect(params.get('filter.exclude.inferenceProvider')).toBe('provider-c');
  });

  it('omits inferenceProvider params when both lists are empty', () => {
    const params = new URLSearchParams();

    serializeFiltersToParams(params, EMPTY_FILTERS);

    expect(params.has('filter.include.inferenceProvider')).toBe(false);
    expect(params.has('filter.exclude.inferenceProvider')).toBe(false);
  });

  it('clears stale inferenceProvider params when filters are cleared', () => {
    const params = new URLSearchParams(
      'filter.include.inferenceProvider=provider-a&filter.exclude.inferenceProvider=provider-b&period=30d&group=model'
    );

    serializeFiltersToParams(params, EMPTY_FILTERS);

    expect(params.has('filter.include.inferenceProvider')).toBe(false);
    expect(params.has('filter.exclude.inferenceProvider')).toBe(false);
    expect(params.get('period')).toBe('30d');
    expect(params.get('group')).toBe('model');
  });

  it('deserializes inferenceProvider include and exclude filters', () => {
    const params = new URLSearchParams(
      'filter.include.inferenceProvider=provider-a,provider-b&filter.exclude.inferenceProvider=provider-c'
    );

    const filters = deserializeFiltersFromParams(params);

    expect(filters.inferenceProviders).toEqual(['provider-a', 'provider-b']);
    expect(filters.excludedInferenceProviders).toEqual(['provider-c']);
  });

  it('ignores empty segments and deprecated provider param keys', () => {
    const params = new URLSearchParams(
      'filter.include.inferenceProvider=,provider-a,,provider-b&filter.exclude.inferenceProvider=&filter.include.provider=provider-c&filter.exclude.provider=provider-d'
    );

    const filters = deserializeFiltersFromParams(params);

    expect(filters.inferenceProviders).toEqual(['provider-a', 'provider-b']);
    expect(filters.excludedInferenceProviders).toEqual([]);
  });

  it('parses inferenceProvider filters through parseDashboardStateFromParams', () => {
    const params = new URLSearchParams(
      'filter.include.inferenceProvider=provider-a&filter.exclude.inferenceProvider=provider-b'
    );

    const state = parseDashboardStateFromParams(params);

    expect(state.filters.inferenceProviders).toEqual(['provider-a']);
    expect(state.filters.excludedInferenceProviders).toEqual(['provider-b']);
  });

  it('round-trips every UI dimension filter through URL params', () => {
    const original: UsageFilters = { ...EMPTY_FILTERS };
    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      original[include] = [`${dimension}-included`];
      original[exclude] = [`${dimension}-excluded`];
    }
    const params = new URLSearchParams();

    serializeFiltersToParams(params, original);
    for (const dimension of USAGE_DIMENSIONS) {
      const { include, exclude } = DIMENSION_FILTER_FIELDS[dimension];
      expect(params.get(`filter.include.${dimension}`)).toBe(original[include].join(','));
      expect(params.get(`filter.exclude.${dimension}`)).toBe(original[exclude].join(','));
    }
    expect(deserializeFiltersFromParams(params)).toEqual(original);
  });

  it('round-trips inferenceProvider filters alone and combined with other dimensions', () => {
    const original: UsageFilters = {
      ...EMPTY_FILTERS,
      features: ['feature-a'],
      models: ['model-a'],
      inferenceProviders: ['provider-a', 'provider-b'],
      excludedInferenceProviders: ['provider-c'],
      excludedProjects: ['project-a'],
    };
    const params = new URLSearchParams();

    serializeFiltersToParams(params, original);
    const restored = deserializeFiltersFromParams(params);

    expect(restored).toEqual(original);
    expect(parseDashboardStateFromParams(params).filters).toEqual(original);
    expect(EMPTY_FILTERS).toEqual({
      features: [],
      excludedFeatures: [],
      models: [],
      excludedModels: [],
      modes: [],
      excludedModes: [],
      userIds: [],
      excludedUserIds: [],
      inferenceProviders: [],
      excludedInferenceProviders: [],
      projects: [],
      excludedProjects: [],
    });
  });
});

describe('serializeDashboardStateToParams', () => {
  it('omits defaults and legacy viewAs params while round-tripping explicit state', () => {
    const defaults = parseDashboardStateFromParams(new URLSearchParams());
    const cleared = new URLSearchParams(
      'period=30d&granularity=day&metric=tokens&group=model&costSource=market&accounts=bots&personalView=all-usage&scope=org-1&view=ai-usage&viewAs=all'
    );

    serializeDashboardStateToParams(cleared, defaults, 'self');

    expect(cleared.toString()).toBe('period=7d&granularity=hour&metric=cost&group=none');
    expect(parseDashboardStateFromParams(cleared, { orgScope: 'self' })).toEqual(defaults);

    const explicit = parseDashboardStateFromParams(
      new URLSearchParams(
        'period=30d&granularity=day&costSource=market&metric=tokens&group=model&personalView=all-usage&scope=self&accounts=bots&view=ai-usage&filter.include.model=model-a'
      )
    );
    const params = new URLSearchParams('viewAs=all');

    serializeDashboardStateToParams(params, explicit, 'org-1');

    expect(params.get('period')).toBe('30d');
    expect(params.get('costSource')).toBe('market');
    expect(params.get('accounts')).toBe('bots');
    expect(params.get('personalView')).toBe('all-usage');
    expect(params.get('scope')).toBe('self');
    expect(params.get('view')).toBe('ai-usage');
    expect(params.get('filter.include.model')).toBe('model-a');
    expect(params.has('viewAs')).toBe(false);
    expect(parseDashboardStateFromParams(params, { orgScope: 'org-1' })).toEqual(explicit);
  });
});
