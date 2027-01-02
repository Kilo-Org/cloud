import { describe, expect, it, vi } from 'vitest';

import { type UsageScope } from '@/lib/hooks/use-usage-analytics';

import { foldForSearch } from '../../i18n/fold-for-search';
import {
  activeUsageFilters,
  addUsageFilter,
  buildUsageSuggestionIndex,
  buildUsageUserLabelMap,
  clearUsageFilters,
  clearUsageUserFilters,
  dimensionsForScope,
  EMPTY_USAGE_FILTERS,
  filterUsageSuggestions,
  filterValuesFor,
  hasActiveUsageFilters,
  removeUsageFilter,
  toUsageAnalyticsFilterInput,
  usageDimensionLabelKey,
  type UsageFilters,
  usageFilterValueLabel,
  usageScopeKey,
} from './usage-filters';

vi.mock('../../i18n/fold-for-search', async () => {
  const actual = await vi.importActual<{ foldForSearch: (value: string) => string }>(
    '../../i18n/fold-for-search'
  );
  return { foldForSearch: vi.fn(actual.foldForSearch) };
});

const PERSONAL: UsageScope = { kind: 'personal' };
const PERSONAL_ALL_USAGE: UsageScope = { kind: 'personal', includeOrgs: true };
const PERSONAL_ORG: UsageScope = {
  kind: 'personal',
  includeOrgs: true,
  organizationId: 'org-1',
};
const ALL_ORGS: UsageScope = {
  kind: 'all-organizations',
  organizationIds: ['org-2', 'org-1'],
};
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
    inferenceProviders: ['bedrock'],
    excludedInferenceProviders: ['openai'],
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
      inferenceProviders: ['bedrock'],
      excludedInferenceProviders: ['openai'],
      projects: ['project-1'],
      excludedProjects: ['project-2'],
    });
  });

  it('forwards preserved legacy gateway provider filters alongside canonical filters', () => {
    expect(
      toUsageAnalyticsFilterInput({
        ...clearUsageFilters(),
        providers: ['vercel'],
        excludedProviders: ['baseten'],
      })
    ).toEqual({
      providers: ['vercel'],
      excludedProviders: ['baseten'],
    });
    expect(
      toUsageAnalyticsFilterInput({
        ...clearUsageFilters(),
        providers: [],
        excludedProviders: [],
      })
    ).toEqual({});
    expect(
      toUsageAnalyticsFilterInput({
        ...clearUsageFilters(),
        providers: ['vercel'],
      })
    ).toEqual({ providers: ['vercel'] });
    expect(
      toUsageAnalyticsFilterInput({
        ...clearUsageFilters(),
        excludedProviders: ['baseten'],
      })
    ).toEqual({ excludedProviders: ['baseten'] });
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
      'inferenceProvider',
      'project',
    ]);
    expect(dimensionsForScope(ORG_SELF)).toEqual([
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    expect(dimensionsForScope(ORG_WIDE)).toEqual([
      'feature',
      'model',
      'mode',
      'user',
      'inferenceProvider',
      'project',
    ]);
    expect(dimensionsForScope(PERSONAL_ALL_USAGE)).toEqual([
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    expect(dimensionsForScope(PERSONAL_ORG)).toEqual([
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    expect(dimensionsForScope(ALL_ORGS)).toEqual([
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
  });
});

describe('usageScopeKey', () => {
  it('distinguishes personal, org-wide and org-self scopes', () => {
    expect(usageScopeKey(PERSONAL)).toBe('personal');
    expect(usageScopeKey(PERSONAL_ALL_USAGE)).toBe('personal:all-usage');
    expect(usageScopeKey(PERSONAL_ORG)).toBe('personal:org:org-1');
    expect(usageScopeKey(ALL_ORGS)).toBe('all-organizations:org-1,org-2');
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
    const once = addUsageFilter(clearUsageFilters(), 'inferenceProvider', 'include', 'bedrock');
    const twice = addUsageFilter(once, 'inferenceProvider', 'include', 'bedrock');
    expect(twice).toBe(once);
    const both = addUsageFilter(twice, 'inferenceProvider', 'include', 'openai');
    expect(filterValuesFor(both, 'inferenceProvider', 'include')).toEqual(['bedrock', 'openai']);
    expect(hasActiveUsageFilters(both)).toBe(true);
    const removed = removeUsageFilter(both, 'inferenceProvider', 'include', 'bedrock');
    expect(removeUsageFilter(removed, 'inferenceProvider', 'include', 'missing')).toBe(removed);
    expect(filterValuesFor(removed, 'inferenceProvider', 'include')).toEqual(['openai']);
  });

  it('removes only the matching excluded value and preserves include lists', () => {
    let filters = addUsageFilter(clearUsageFilters(), 'model', 'include', 'acme/alpha');
    filters = addUsageFilter(filters, 'model', 'include', 'acme/beta');
    filters = addUsageFilter(filters, 'model', 'exclude', 'acme/alpha');
    filters = addUsageFilter(filters, 'model', 'exclude', 'acme/gamma');

    const withoutExcluded = removeUsageFilter(filters, 'model', 'exclude', 'acme/alpha');
    expect(filterValuesFor(withoutExcluded, 'model', 'exclude')).toEqual(['acme/gamma']);
    expect(filterValuesFor(withoutExcluded, 'model', 'include')).toEqual([
      'acme/alpha',
      'acme/beta',
    ]);
    expect(withoutExcluded).not.toBe(filters);

    expect(removeUsageFilter(filters, 'model', 'exclude', 'acme/missing')).toBe(filters);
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

  it('shows and removes preserved gateway provider filters without relabeling them', () => {
    const filters: UsageFilters = {
      ...clearUsageFilters(),
      providers: ['vercel'],
      excludedProviders: ['baseten'],
    };
    expect(hasActiveUsageFilters(filters)).toBe(true);
    expect(activeUsageFilters(filters)).toEqual([
      { dimension: 'provider', direction: 'include', value: 'vercel' },
      { dimension: 'provider', direction: 'exclude', value: 'baseten' },
    ]);
    expect(usageDimensionLabelKey('provider')).toBe(usageDimensionLabelKey('inferenceProvider'));
    expect(usageFilterValueLabel('provider', 'vercel', value => value)).toBe('vercel');
    const remaining = removeUsageFilter(filters, 'provider', 'include', 'vercel');
    expect(remaining.providers).toEqual([]);
    expect(remaining.excludedProviders).toEqual(['baseten']);
    expect(removeUsageFilter(remaining, 'provider', 'include', 'missing')).toBe(remaining);
    const withoutExcluded = removeUsageFilter(remaining, 'provider', 'exclude', 'baseten');
    expect(withoutExcluded.providers).toEqual([]);
    expect(withoutExcluded.excludedProviders).toEqual([]);
  });

  it('treats excluded legacy gateway provider filters as active on their own', () => {
    const filters: UsageFilters = {
      ...clearUsageFilters(),
      excludedProviders: ['baseten'],
    };
    expect(hasActiveUsageFilters(filters)).toBe(true);
  });

  it('ignores removing legacy gateway provider filters when the state has none', () => {
    const filters = clearUsageFilters();
    expect(removeUsageFilter(filters, 'provider', 'include', 'vercel')).toBe(filters);
    expect(removeUsageFilter(filters, 'provider', 'exclude', 'baseten')).toBe(filters);
    expect(filters).not.toHaveProperty('providers');
    expect(filters).not.toHaveProperty('excludedProviders');
  });

  it('keeps legacy gateway and inference provider filters independent', () => {
    const filters: UsageFilters = {
      ...clearUsageFilters(),
      providers: ['vercel'],
      excludedProviders: ['baseten'],
      inferenceProviders: ['bedrock'],
      excludedInferenceProviders: ['openai'],
    };
    expect(activeUsageFilters(filters)).toEqual([
      { dimension: 'provider', direction: 'include', value: 'vercel' },
      { dimension: 'provider', direction: 'exclude', value: 'baseten' },
      { dimension: 'inferenceProvider', direction: 'include', value: 'bedrock' },
      { dimension: 'inferenceProvider', direction: 'exclude', value: 'openai' },
    ]);
    const withoutLegacy = removeUsageFilter(filters, 'provider', 'include', 'vercel');
    expect(withoutLegacy.providers).toEqual([]);
    expect(withoutLegacy.excludedProviders).toEqual(['baseten']);
    expect(withoutLegacy.inferenceProviders).toEqual(['bedrock']);
    expect(withoutLegacy.excludedInferenceProviders).toEqual(['openai']);
    const withoutLegacyExcluded = removeUsageFilter(filters, 'provider', 'exclude', 'baseten');
    expect(withoutLegacyExcluded.providers).toEqual(['vercel']);
    expect(withoutLegacyExcluded.excludedProviders).toEqual([]);
    expect(withoutLegacyExcluded.inferenceProviders).toEqual(['bedrock']);
    expect(withoutLegacyExcluded.excludedInferenceProviders).toEqual(['openai']);
    const withoutInference = removeUsageFilter(filters, 'inferenceProvider', 'exclude', 'openai');
    expect(withoutInference.providers).toEqual(['vercel']);
    expect(withoutInference.excludedProviders).toEqual(['baseten']);
    expect(withoutInference.inferenceProviders).toEqual(['bedrock']);
    expect(withoutInference.excludedInferenceProviders).toEqual([]);
  });

  it('clears to a fresh empty state', () => {
    const filters = filledFilters();
    expect(hasActiveUsageFilters(filters)).toBe(true);
    const cleared = clearUsageFilters();
    expect(cleared).toEqual(EMPTY_USAGE_FILTERS);
    expect(hasActiveUsageFilters(cleared)).toBe(false);
    expect(cleared).not.toBe(EMPTY_USAGE_FILTERS);
  });

  it('reads include and exclude values from their own filter lists', () => {
    const filters = filledFilters();
    expect(filterValuesFor(filters, 'inferenceProvider', 'include')).toEqual(['bedrock']);
    expect(filterValuesFor(filters, 'inferenceProvider', 'exclude')).toEqual(['openai']);
  });
});

describe('usageFilterValueLabel', () => {
  it('names users and providers and keeps other values', () => {
    const userLabel = (id: string) => (id === 'user-1' ? 'ada@example.com' : id);
    expect(usageFilterValueLabel('user', 'user-1', userLabel)).toBe('ada@example.com');
    expect(usageFilterValueLabel('inferenceProvider', 'bedrock', userLabel)).toBe('Amazon Bedrock');
    expect(usageFilterValueLabel('model', 'acme/model', userLabel)).toBe('acme/model');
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

describe('usage suggestion indexing', () => {
  it('resolves labels, folds each field once and skips empty keys', () => {
    const fold = vi.mocked(foldForSearch);
    fold.mockClear();
    const userLabels = new Map([['user-1', 'Ada Lovelace']]);
    const rows = buildUsageSuggestionIndex(
      ['', 'user-1', 'plain'],
      'user',
      userId => userLabels.get(userId) ?? userId
    );
    expect(rows).toEqual([
      {
        key: 'user-1',
        label: 'Ada Lovelace',
        foldedKey: 'user-1',
        foldedLabel: 'ada lovelace',
      },
      {
        key: 'plain',
        label: 'plain',
        foldedKey: 'plain',
        foldedLabel: 'plain',
      },
    ]);
    expect(fold.mock.calls.map(([value]) => value)).toEqual(['user-1', 'Ada Lovelace', 'plain']);
  });

  it('matches folded labels and keys against a folded search', () => {
    const rows = buildUsageSuggestionIndex(
      ['bedrock', 'wandb', 'custom-provider'],
      'inferenceProvider',
      userId => userId
    );
    expect(filterUsageSuggestions(rows, foldForSearch('amazon')).map(row => row.key)).toEqual([
      'bedrock',
    ]);
    expect(filterUsageSuggestions(rows, foldForSearch('wandb')).map(row => row.key)).toEqual([
      'wandb',
    ]);
    expect(filterUsageSuggestions(rows, '')).toBe(rows);
  });
});
