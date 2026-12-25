import { DIMENSION_FILTER_FIELDS } from '@/routers/usage-analytics-schemas';
import {
  deserializeFiltersFromParams,
  parseDashboardStateFromParams,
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
