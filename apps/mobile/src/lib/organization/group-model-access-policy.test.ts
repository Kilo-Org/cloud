import { describe, expect, it } from 'vitest';

import {
  applyPolicyListDraft,
  changePolicyMode,
  type GroupModelAccessPolicyDraft,
  isPolicyCatalogEmpty,
  isVirtualProviderAlone,
  type PolicyCatalog,
  policyCatalogRows,
  policyDraftFromPolicy,
  policyDraftsEqual,
  policyFromDraft,
  rebasePolicyDraft,
  unlistedPolicyCounts,
} from './group-model-access-policy';

const ENDPOINT = {
  provider_display_name: 'Test Provider',
  is_free: false,
  pricing: { prompt: '0', completion: '0' },
};

const CATALOG: PolicyCatalog = {
  providers: [
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      name: 'Anthropic',
      models: [
        { slug: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', endpoint: ENDPOINT },
        { slug: 'anthropic/claude-opus-4', name: 'Claude Opus 4', endpoint: ENDPOINT },
      ],
    },
    {
      slug: 'openai',
      displayName: '',
      name: 'OpenAI',
      models: [{ slug: 'openai/gpt-5', name: 'GPT-5', endpoint: ENDPOINT }],
    },
    {
      slug: 'unrouted',
      displayName: 'Unrouted',
      name: 'Unrouted',
      models: [{ slug: 'unrouted/model', name: 'Unrouted Model', endpoint: null }],
    },
  ],
};

describe('policyDraftFromPolicy', () => {
  it('models an absent policy as the default mode', () => {
    expect(policyDraftFromPolicy(undefined)).toEqual({ mode: 'default' });
  });

  it('keeps all and none policies as their own modes', () => {
    expect(policyDraftFromPolicy({ type: 'model_access', data: { mode: 'all' } })).toEqual({
      mode: 'all',
    });
    expect(policyDraftFromPolicy({ type: 'model_access', data: { mode: 'none' } })).toEqual({
      mode: 'none',
    });
  });

  it('canonicalizes saved selected lists without dropping entries outside the catalog', () => {
    expect(
      policyDraftFromPolicy({
        type: 'model_access',
        data: {
          mode: 'selected',
          model_allow_list: [
            'vendor/missing:free',
            'anthropic/claude-opus-4',
            'anthropic/claude-opus-4',
          ],
          provider_allow_list: ['OpenAI', 'anthropic'],
        },
      })
    ).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'vendor/missing'],
      providerAllowList: ['anthropic', 'openai'],
    });
  });
});

describe('policyFromDraft', () => {
  it('removes the policy for the default mode', () => {
    expect(policyFromDraft({ mode: 'default' })).toBeNull();
  });

  it('writes all and none modes as policy payloads', () => {
    expect(policyFromDraft({ mode: 'all' })).toEqual({
      type: 'model_access',
      data: { mode: 'all' },
    });
    expect(policyFromDraft({ mode: 'none' })).toEqual({
      type: 'model_access',
      data: { mode: 'none' },
    });
  });

  it('preserves saved entries outside the catalog when the selection is edited and saved', () => {
    const saved: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'vendor/missing'],
      providerAllowList: ['anthropic', 'saved-provider'],
    };
    const toggled = applyPolicyListDraft(saved, {
      modelAllowList: [...saved.modelAllowList, 'anthropic/claude-sonnet-4'],
      providerAllowList: saved.providerAllowList,
    });
    expect(toggled).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4', 'vendor/missing'],
      providerAllowList: ['anthropic', 'saved-provider'],
    });
    expect(policyFromDraft(toggled)).toEqual({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: [
          'anthropic/claude-opus-4',
          'anthropic/claude-sonnet-4',
          'vendor/missing',
        ],
        provider_allow_list: ['anthropic', 'saved-provider'],
      },
    });
  });

  it('updates providers and bulk model selections through the selected mode', () => {
    const selected = changePolicyMode({ mode: 'all' }, 'selected', {
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'vendor/missing'],
      providerAllowList: ['saved-provider'],
    });
    expect(selected).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'vendor/missing'],
      providerAllowList: ['saved-provider'],
    });
    expect(
      applyPolicyListDraft(selected, {
        modelAllowList: selected.mode === 'selected' ? selected.modelAllowList : [],
        providerAllowList: ['OpenAI', 'saved-provider'],
      })
    ).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'vendor/missing'],
      providerAllowList: ['openai', 'saved-provider'],
    });
    expect(
      applyPolicyListDraft(selected, {
        modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4', 'vendor/missing'],
        providerAllowList: ['saved-provider'],
      })
    ).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4', 'vendor/missing'],
      providerAllowList: ['saved-provider'],
    });
  });
});

describe('changePolicyMode', () => {
  it('keeps the current selected lists when returning to selected', () => {
    const selected: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['openai/gpt-5'],
      providerAllowList: ['openai'],
    };
    expect(changePolicyMode(selected, 'all')).toEqual({ mode: 'all' });
    expect(changePolicyMode(selected, 'selected')).toBe(selected);
    expect(changePolicyMode({ mode: 'none' }, 'selected')).toEqual({
      mode: 'selected',
      modelAllowList: [],
      providerAllowList: [],
    });
  });
});

describe('policyCatalogRows', () => {
  it('lists catalog rows and keeps saved entries the catalog omits', () => {
    const rows = policyCatalogRows(CATALOG, {
      mode: 'selected',
      modelAllowList: ['vendor/missing', 'anthropic/claude-opus-4'],
      providerAllowList: ['saved-provider', 'anthropic'],
    });
    expect(rows.providers).toEqual(['anthropic', 'openai', 'saved-provider']);
    expect(rows.providerNames).toEqual({ anthropic: 'Anthropic', openai: 'OpenAI' });
    expect(rows.models.map(model => model.id)).toEqual([
      'anthropic/claude-opus-4',
      'anthropic/claude-sonnet-4',
      'openai/gpt-5',
      'vendor/missing',
    ]);
    expect(rows.models.find(model => model.id === 'vendor/missing')).toEqual({
      id: 'vendor/missing',
      name: 'vendor/missing',
    });
  });

  it('excludes models and providers with no routable endpoint', () => {
    const rows = policyCatalogRows(CATALOG);
    expect(rows.providers).toEqual(['anthropic', 'openai']);
    expect(rows.models.map(model => model.id)).toEqual([
      'anthropic/claude-opus-4',
      'anthropic/claude-sonnet-4',
      'openai/gpt-5',
    ]);
    expect(rows.providerNames).toEqual({ anthropic: 'Anthropic', openai: 'OpenAI' });
  });

  it('counts saved entries outside the catalog and detects an empty catalog', () => {
    expect(
      unlistedPolicyCounts(CATALOG, {
        mode: 'selected',
        modelAllowList: ['vendor/missing', 'anthropic/claude-opus-4'],
        providerAllowList: ['saved-provider', 'anthropic'],
      })
    ).toEqual({ models: 1, providers: 1 });
    expect(unlistedPolicyCounts(CATALOG, { mode: 'all' })).toEqual({ models: 0, providers: 0 });
    expect(isPolicyCatalogEmpty(CATALOG)).toBe(false);
    expect(isPolicyCatalogEmpty({ providers: [] })).toBe(true);
  });
});

describe('policy draft helpers', () => {
  it('compares drafts by mode and selected lists', () => {
    const left: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['openai/gpt-5'],
      providerAllowList: ['openai'],
    };
    expect(policyDraftsEqual(left, { ...left })).toBe(true);
    expect(
      policyDraftsEqual(left, {
        mode: 'selected',
        modelAllowList: ['anthropic/claude-opus-4'],
        providerAllowList: ['openai'],
      })
    ).toBe(false);
    expect(policyDraftsEqual({ mode: 'all' }, { mode: 'none' })).toBe(false);
    expect(policyDraftsEqual({ mode: 'all' }, { mode: 'all' })).toBe(true);
  });

  it('keeps a dirty draft through a rebase while adopting server additions', () => {
    const baseline: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4'],
      providerAllowList: ['anthropic'],
    };
    const draft: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4'],
      providerAllowList: ['anthropic'],
    };
    const nextBaseline: GroupModelAccessPolicyDraft = {
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'openai/gpt-5'],
      providerAllowList: ['anthropic', 'openai'],
    };
    expect(rebasePolicyDraft(baseline, draft, nextBaseline)).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude-opus-4', 'anthropic/claude-sonnet-4', 'openai/gpt-5'],
      providerAllowList: ['anthropic', 'openai'],
    });
    expect(rebasePolicyDraft(baseline, baseline, nextBaseline)).toBe(nextBaseline);
    expect(rebasePolicyDraft(baseline, { mode: 'all' }, nextBaseline)).toEqual({ mode: 'all' });
  });

  it('flags a policy whose only selected provider is the virtual router', () => {
    expect(
      isVirtualProviderAlone({
        mode: 'selected',
        modelAllowList: [],
        providerAllowList: ['virtual'],
      })
    ).toBe(true);
    expect(
      isVirtualProviderAlone({
        mode: 'selected',
        modelAllowList: [],
        providerAllowList: ['virtual', 'openai'],
      })
    ).toBe(false);
    expect(isVirtualProviderAlone({ mode: 'all' })).toBe(false);
  });
});
