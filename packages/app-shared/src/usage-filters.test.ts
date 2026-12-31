import { describe, expect, it } from 'vitest';

import {
  EMPTY_USAGE_FILTERS,
  USAGE_DIMENSION_FILTER_FIELDS,
  USAGE_FILTER_KEYS,
  USAGE_UI_DIMENSIONS,
  createEmptyUsageFilters,
  pickUsageFiltersInput,
  usageFilterKeyFor,
  MAX_USAGE_TABLE_LIMIT,
  type UsageFilters,
} from './usage-filters';
import { MAX_USAGE_TABLE_LIMIT as RE_EXPORTED_MAX_USAGE_TABLE_LIMIT } from './utils';

const ROUTER_DIMENSIONS = [
  'feature',
  'model',
  'autoModel',
  'mode',
  'provider',
  'inferenceProvider',
  'project',
  'user',
] as const;

describe('usage table row limit', () => {
  it('exposes the canonical 10_000 row cap to server and client consumers', () => {
    expect(MAX_USAGE_TABLE_LIMIT).toBe(10_000);
    expect(RE_EXPORTED_MAX_USAGE_TABLE_LIMIT).toBe(MAX_USAGE_TABLE_LIMIT);
  });
});

describe('usage dimension filter fields', () => {
  it('maps every router dimension to its include and exclude filter keys', () => {
    expect(Object.keys(USAGE_DIMENSION_FILTER_FIELDS).sort()).toEqual(
      [...ROUTER_DIMENSIONS].sort()
    );
    expect(USAGE_DIMENSION_FILTER_FIELDS).toEqual({
      feature: { include: 'features', exclude: 'excludedFeatures' },
      model: { include: 'models', exclude: 'excludedModels' },
      autoModel: { include: 'autoModels', exclude: 'excludedAutoModels' },
      mode: { include: 'modes', exclude: 'excludedModes' },
      provider: { include: 'providers', exclude: 'excludedProviders' },
      inferenceProvider: {
        include: 'inferenceProviders',
        exclude: 'excludedInferenceProviders',
      },
      project: { include: 'projects', exclude: 'excludedProjects' },
      user: { include: 'userIds', exclude: 'excludedUserIds' },
    });
  });

  it('derives the twelve UI filter keys in canonical dimension order', () => {
    expect(USAGE_UI_DIMENSIONS).toEqual([
      'feature',
      'model',
      'mode',
      'user',
      'inferenceProvider',
      'project',
    ]);
    expect(USAGE_FILTER_KEYS).toEqual([
      'features',
      'excludedFeatures',
      'models',
      'excludedModels',
      'modes',
      'excludedModes',
      'userIds',
      'excludedUserIds',
      'inferenceProviders',
      'excludedInferenceProviders',
      'projects',
      'excludedProjects',
    ]);
    for (const dimension of USAGE_UI_DIMENSIONS) {
      expect(usageFilterKeyFor(dimension, 'include')).toBe(
        USAGE_DIMENSION_FILTER_FIELDS[dimension].include
      );
      expect(usageFilterKeyFor(dimension, 'exclude')).toBe(
        USAGE_DIMENSION_FILTER_FIELDS[dimension].exclude
      );
    }
  });

  it('keeps include and exclude keys distinct and unique across UI dimensions', () => {
    expect(new Set(USAGE_FILTER_KEYS).size).toBe(USAGE_FILTER_KEYS.length);
    for (const dimension of USAGE_UI_DIMENSIONS) {
      expect(usageFilterKeyFor(dimension, 'include')).not.toBe(
        usageFilterKeyFor(dimension, 'exclude')
      );
    }
  });
});

describe('usage filter state', () => {
  it('creates fresh empty lists for every UI filter key on each call', () => {
    const first = createEmptyUsageFilters();
    const second = createEmptyUsageFilters();
    expect(first).toEqual(EMPTY_USAGE_FILTERS);
    expect(first).not.toBe(second);
    for (const key of USAGE_FILTER_KEYS) {
      expect(first[key]).toEqual([]);
      expect(first[key]).not.toBe(second[key]);
      expect(first[key]).not.toBe(EMPTY_USAGE_FILTERS[key]);
    }
    first.models.push('acme/model');
    expect(second.models).toEqual([]);
    expect(EMPTY_USAGE_FILTERS.models).toEqual([]);
  });

  it('picks non-empty lists under the canonical keys', () => {
    const filters: UsageFilters = {
      ...createEmptyUsageFilters(),
      models: ['acme/model'],
      excludedInferenceProviders: ['openai'],
    };
    const picked = pickUsageFiltersInput(filters);
    expect(picked).toStrictEqual({
      models: ['acme/model'],
      excludedInferenceProviders: ['openai'],
    });
    expect(Object.keys(picked).sort()).toStrictEqual(['excludedInferenceProviders', 'models']);
  });

  it('omits empty filter keys instead of emitting undefined-valued properties', () => {
    const empty = pickUsageFiltersInput(createEmptyUsageFilters());
    expect(empty).toStrictEqual({});
    expect(Object.keys(empty)).toStrictEqual([]);
  });
});
