import { describe, expect, it } from 'vitest';

import {
  buildGroupModelAccessPolicy,
  catalogModelRows,
  catalogProviderRows,
  groupModelAccessDraft,
  groupModelPolicyChange,
  isVirtualProviderAlone,
  type ModelAccessCatalog,
  type OrgGroupModelAccessPolicy,
  toggleGroupModelAllowList,
  toggleGroupProviderAllowList,
  unlistedSelectionCounts,
} from './group-model-access-model';

const CATALOG: ModelAccessCatalog = {
  providers: [
    {
      slug: 'openai',
      displayName: 'OpenAI',
      models: [
        { slug: 'openai/gpt-4o', name: 'GPT-4o', endpoint: {} },
        { slug: 'openai/gpt-4o:free', name: 'GPT-4o free', endpoint: {} },
        { slug: 'openai/disabled-model', name: 'Disabled', endpoint: null },
      ],
    },
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      models: [{ slug: 'anthropic/claude-sonnet', name: 'Claude Sonnet', endpoint: {} }],
    },
    {
      slug: 'virtual',
      displayName: 'Virtual',
      models: [{ slug: 'kilo-auto/free', name: 'Auto', endpoint: {} }],
    },
  ],
};

describe('buildGroupModelAccessPolicy', () => {
  it('serializes a selected policy with normalized, deduplicated allow lists', () => {
    expect(
      buildGroupModelAccessPolicy({
        mode: 'selected',
        modelAllowList: ['openai/gpt-4o:free', 'openai/gpt-4o', 'legacy/model'],
        providerAllowList: ['OpenAI', 'openai/extra', 'legacy-provider'],
      })
    ).toEqual({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['legacy/model', 'openai/gpt-4o'],
        provider_allow_list: ['legacy-provider', 'openai'],
      },
    });
  });

  it('serializes all and none policies and removes the default mode', () => {
    expect(
      buildGroupModelAccessPolicy({ mode: 'all', modelAllowList: [], providerAllowList: [] })
    ).toEqual({ type: 'model_access', data: { mode: 'all' } });
    expect(
      buildGroupModelAccessPolicy({ mode: 'none', modelAllowList: [], providerAllowList: [] })
    ).toEqual({ type: 'model_access', data: { mode: 'none' } });
    expect(
      buildGroupModelAccessPolicy({
        mode: 'default',
        modelAllowList: ['openai/gpt-4o'],
        providerAllowList: ['openai'],
      })
    ).toBeNull();
  });
});

describe('groupModelPolicyChange', () => {
  const selected: OrgGroupModelAccessPolicy = {
    type: 'model_access',
    data: {
      mode: 'selected',
      model_allow_list: ['openai/gpt-4o'],
      provider_allow_list: ['openai'],
    },
  };

  it('omits an unchanged draft', () => {
    expect(groupModelPolicyChange(selected, groupModelAccessDraft(selected))).toBeUndefined();
  });

  it('returns the normalized policy for a changed selection', () => {
    expect(
      groupModelPolicyChange(selected, {
        mode: 'selected',
        modelAllowList: ['openai/gpt-4o', 'anthropic/claude-sonnet'],
        providerAllowList: ['openai'],
      })
    ).toEqual({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['anthropic/claude-sonnet', 'openai/gpt-4o'],
        provider_allow_list: ['openai'],
      },
    });
  });

  it('returns null when the policy should be removed', () => {
    expect(
      groupModelPolicyChange(selected, {
        mode: 'default',
        modelAllowList: [],
        providerAllowList: [],
      })
    ).toBeNull();
  });
});

describe('allow-list toggles preserve saved entries outside the catalog', () => {
  it('keeps unlisted models and providers when another entry moves', () => {
    const draft = {
      mode: 'selected',
      modelAllowList: ['legacy/retired-model'],
      providerAllowList: ['retired-provider'],
    } as const;
    const withModel = toggleGroupModelAllowList(draft, 'openai/gpt-4o', true);
    const withProvider = toggleGroupProviderAllowList(withModel, 'openai', true);
    expect(withProvider.modelAllowList).toEqual(['legacy/retired-model', 'openai/gpt-4o']);
    expect(withProvider.providerAllowList).toEqual(['openai', 'retired-provider']);
    expect(buildGroupModelAccessPolicy(withProvider)).toEqual({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['legacy/retired-model', 'openai/gpt-4o'],
        provider_allow_list: ['openai', 'retired-provider'],
      },
    });
  });

  it('counts selections the current catalog no longer lists', () => {
    expect(
      unlistedSelectionCounts(
        {
          mode: 'selected',
          modelAllowList: ['openai/gpt-4o', 'legacy/retired-model'],
          providerAllowList: ['retired-provider'],
        },
        CATALOG
      )
    ).toEqual({ models: 1, providers: 1 });
  });
});

describe('catalog rows', () => {
  it('deduplicates models across variants and ignores endpoint-less entries', () => {
    expect(catalogModelRows(CATALOG)).toEqual([
      { id: 'anthropic/claude-sonnet', name: 'Claude Sonnet' },
      { id: 'kilo-auto/free', name: 'Auto' },
      { id: 'openai/gpt-4o', name: 'GPT-4o' },
    ]);
  });

  it('lists unique providers with their display names', () => {
    expect(catalogProviderRows(CATALOG)).toEqual([
      { slug: 'anthropic', name: 'Anthropic' },
      { slug: 'openai', name: 'OpenAI' },
      { slug: 'virtual', name: 'Virtual' },
    ]);
  });

  it('flags only the virtual provider when it is the sole selection', () => {
    expect(isVirtualProviderAlone(['virtual'])).toBe(true);
    expect(isVirtualProviderAlone(['virtual', 'openai'])).toBe(false);
    expect(isVirtualProviderAlone(['openai'])).toBe(false);
  });
});
