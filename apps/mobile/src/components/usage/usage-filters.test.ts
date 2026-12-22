import { describe, expect, it } from 'vitest';

import { type UsageScope } from '@/lib/hooks/use-usage-analytics';

import {
  activeUsageFilters,
  addUsageFilter,
  buildUsageUserLabelMap,
  clearUsageFilters,
  clearUsageUserFilters,
  dimensionsForScope,
  EMPTY_USAGE_FILTERS,
  filterValuesFor,
  hasActiveUsageFilters,
  removeUsageFilter,
  toUsageAnalyticsFilterInput,
  type UsageFilters,
  usageScopeKey,
} from './usage-filters';

const PERSONAL: UsageScope = { kind: 'personal' };
const ORG_SELF: UsageScope = { kind: 'organization', organizationId: 'org-1', orgWide: false };
const ORG_WIDE: UsageScope = { kind: 'organization', organizationId: 'org-1', orgWide: true };

function filledFilters(): UsageFilters {
  return {
    features: ['code-review'],
    excludedFeatures: ['slack'],
    models: ['acme/model'],
    excludedModels: ['acme/beta'],
    modes: ['build'],
    excludedModes: ['chat'],
    userIds: ['user-1'],
    excludedUserIds: ['user-2'],
    providers: ['openrouter'],
    excludedProviders: ['direct'],
    projects: ['project-1'],
    excludedProjects: ['project-2'],
  };
}

describe('toUsageAnalyticsFilterInput', () => {
  it('omits every empty list', () => {
    expect(toUsageAnalyticsFilterInput(clearUsageFilters())).toEqual({});
  });

  it('forwards include and exclude lists for every dimension', () => {
    expect(toUsageAnalyticsFilterInput(filledFilters())).toEqual({
      features: ['code-review'],
      excludedFeatures: ['slack'],
      models: ['acme/model'],
      excludedModels: ['acme/beta'],
      modes: ['build'],
      excludedModes: ['chat'],
      userIds: ['user-1'],
      excludedUserIds: ['user-2'],
      providers: ['openrouter'],
      excludedProviders: ['direct'],
      projects: ['project-1'],
      excludedProjects: ['project-2'],
    });
  });

  it('keeps only the populated lists and does not mutate the state', () => {
    const filters = addUsageFilter(EMPTY_USAGE_FILTERS, 'model', 'include', 'acme/model');
    const populated = addUsageFilter(clearUsageFilters(), 'feature', 'exclude', 'slack');
    expect(toUsageAnalyticsFilterInput(populated)).toEqual({
      excludedFeatures: ['slack'],
    });
    expect(toUsageAnalyticsFilterInput(clearUsageFilters())).toEqual({});
    expect(filters.models).toEqual(['acme/model']);
    expect(EMPTY_USAGE_FILTERS.models).toEqual([]);
  });
});

describe('dimensionsForScope', () => {
  it('offers user filtering only for an organization-wide scope', () => {
    expect(dimensionsForScope(PERSONAL)).toEqual([
      'feature',
      'model',
      'mode',
      'provider',
      'project',
    ]);
    expect(dimensionsForScope(ORG_SELF)).toEqual([
      'feature',
      'model',
      'mode',
      'provider',
      'project',
    ]);
    expect(dimensionsForScope(ORG_WIDE)).toEqual([
      'feature',
      'model',
      'mode',
      'user',
      'provider',
      'project',
    ]);
  });
});

describe('usageScopeKey', () => {
  it('distinguishes personal, org-wide and org-self scopes', () => {
    expect(usageScopeKey(PERSONAL)).toBe('personal');
    expect(usageScopeKey(ORG_SELF)).toBe('organization:org-1:self');
    expect(usageScopeKey(ORG_WIDE)).toBe('organization:org-1:all');
  });
});

describe('filter state helpers', () => {
  it('drops only user filters and reuses the state when there are none', () => {
    const filters = filledFilters();
    const withoutUsers = clearUsageUserFilters(filters);
    expect(withoutUsers.userIds).toEqual([]);
    expect(withoutUsers.excludedUserIds).toEqual([]);
    expect(withoutUsers.models).toEqual(['acme/model']);
    expect(withoutUsers).not.toBe(filters);
    expect(clearUsageUserFilters(withoutUsers)).toBe(withoutUsers);
  });

  it('adds without duplicates and removes one value at a time', () => {
    const once = addUsageFilter(clearUsageFilters(), 'provider', 'include', 'openrouter');
    const twice = addUsageFilter(once, 'provider', 'include', 'openrouter');
    expect(twice).toBe(once);
    const both = addUsageFilter(twice, 'provider', 'include', 'direct');
    expect(filterValuesFor(both, 'provider', 'include')).toEqual(['openrouter', 'direct']);
    expect(hasActiveUsageFilters(both)).toBe(true);
    const removed = removeUsageFilter(both, 'provider', 'include', 'openrouter');
    expect(removeUsageFilter(removed, 'provider', 'include', 'missing')).toBe(removed);
    expect(filterValuesFor(removed, 'provider', 'include')).toEqual(['direct']);
  });

  it('lists active filters in dimension, include-before-exclude order', () => {
    let filters = clearUsageFilters();
    filters = addUsageFilter(filters, 'user', 'exclude', 'user-2');
    filters = addUsageFilter(filters, 'feature', 'exclude', 'slack');
    filters = addUsageFilter(filters, 'model', 'include', 'acme/model');
    filters = addUsageFilter(filters, 'user', 'include', 'user-1');
    expect(activeUsageFilters(filters)).toEqual([
      { dimension: 'feature', direction: 'exclude', value: 'slack' },
      { dimension: 'model', direction: 'include', value: 'acme/model' },
      { dimension: 'user', direction: 'include', value: 'user-1' },
      { dimension: 'user', direction: 'exclude', value: 'user-2' },
    ]);
  });

  it('clears to a fresh empty state', () => {
    const filters = filledFilters();
    expect(hasActiveUsageFilters(filters)).toBe(true);
    const cleared = clearUsageFilters();
    expect(cleared).toEqual(EMPTY_USAGE_FILTERS);
    expect(hasActiveUsageFilters(cleared)).toBe(false);
    expect(cleared).not.toBe(EMPTY_USAGE_FILTERS);
  });
});

describe('buildUsageUserLabelMap', () => {
  it('prefers email, falls back to name and ignores invited members', () => {
    const labels = buildUsageUserLabelMap([
      { id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' },
      { id: 'user-2', status: 'active', email: '', name: 'Grace' },
      { id: 'invite-1', status: 'invited', email: 'invited@example.com' },
      { id: null, status: 'active', email: 'nobody@example.com' },
    ]);
    expect(labels.get('user-1')).toBe('ada@example.com');
    expect(labels.get('user-2')).toBe('Grace');
    expect(labels.has('invite-1')).toBe(false);
    expect(labels.size).toBe(2);
  });
});
