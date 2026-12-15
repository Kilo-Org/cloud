import { describe, expect, test } from '@jest/globals';
import {
  buildModelProvidersIndex,
  canonicalizeProviderAllowList,
  computeAllProviderSlugsWithEndpoints,
  computeEnabledProviderSlugs,
  deriveProviderAllowListFromLegacyDenyList,
  toggleProviderEnabled,
} from '@/components/organizations/providers-and-models/allowLists.domain';

describe('allowLists.domain', () => {
  test('provider allow list excludes newly synced providers', () => {
    const enabled = computeEnabledProviderSlugs(['a'], ['a', 'b']);
    expect([...enabled].sort()).toEqual(['a']);
  });

  test('empty provider allow list means no providers enabled', () => {
    const enabled = computeEnabledProviderSlugs([], ['a', 'b']);
    expect([...enabled]).toEqual([]);
  });

  test('computeAllProviderSlugsWithEndpoints returns the canonical form of a mixed-case slug', () => {
    const slugs = computeAllProviderSlugsWithEndpoints([
      { slug: 'OpenAI', models: [{ slug: 'openai/gpt-4.1', endpoint: 'chat' }] },
      { slug: 'anthropic', models: [{ slug: 'anthropic/claude-3-opus' }] },
    ]);

    expect(slugs).toEqual(['openai']);
  });

  test('computeAllProviderSlugsWithEndpoints collapses rows that canonicalize to one slug', () => {
    const slugs = computeAllProviderSlugsWithEndpoints([
      { slug: 'OpenAI', models: [{ slug: 'openai/gpt-4.1', endpoint: 'chat' }] },
      { slug: 'openai', models: [{ slug: 'openai/gpt-4o', endpoint: 'chat' }] },
    ]);

    expect(slugs).toEqual(['openai']);
  });

  test('computeEnabledProviderSlugs matches a legacy mixed-case draft value to the canonical catalog slug', () => {
    const enabled = computeEnabledProviderSlugs(['OpenAI'], ['openai', 'anthropic']);
    expect([...enabled]).toEqual(['openai']);
  });

  test('computeEnabledProviderSlugs matches a canonical draft value to a mixed-case catalog slug', () => {
    const enabled = computeEnabledProviderSlugs(['openai'], ['OpenAI', 'anthropic']);
    expect([...enabled]).toEqual(['openai']);
  });

  test('buildModelProvidersIndex keys the model to the canonical provider slug', () => {
    const index = buildModelProvidersIndex([
      { slug: 'OpenAI', models: [{ slug: 'openai/gpt-4.1', endpoint: 'chat' }] },
      { slug: 'openai', models: [{ slug: 'openai/gpt-4o', endpoint: 'chat' }] },
    ]);

    expect(index.get('openai/gpt-4.1')).toEqual(new Set(['openai']));
    expect(index.get('openai/gpt-4o')).toEqual(new Set(['openai']));
  });

  test('toggleProviderEnabled(enable) replaces a legacy mixed-case entry instead of duplicating it', () => {
    const next = toggleProviderEnabled({
      providerSlug: 'openai',
      nextEnabled: true,
      draftProviderAllowList: ['OpenAI', 'anthropic'],
    });
    expect(next).toEqual(['anthropic', 'openai']);
  });

  test('canonicalize provider allow list dedupes and sorts providers', () => {
    expect(canonicalizeProviderAllowList(['openai', 'openai', 'anthropic'])).toEqual([
      'anthropic',
      'openai',
    ]);
  });

  test('canonicalize provider allow list matches a stored mixed-case slug to the catalog slug', () => {
    expect(canonicalizeProviderAllowList(['OpenAI', ' anthropic/vertex ', ''])).toEqual([
      'anthropic',
      'openai',
    ]);
  });

  test('legacy provider deny list can be inverted into an allow list snapshot', () => {
    const allowed = deriveProviderAllowListFromLegacyDenyList(['openai'], ['anthropic', 'openai']);
    expect(allowed).toEqual(['anthropic']);
  });

  test('toggleProviderEnabled(disable) removes provider from allow list', () => {
    const next = toggleProviderEnabled({
      providerSlug: 'openai',
      nextEnabled: false,
      draftProviderAllowList: ['openai', 'anthropic'],
    });
    expect(next).toEqual(['anthropic']);
  });

  test('toggleProviderEnabled(enable) adds provider to allow list', () => {
    const next = toggleProviderEnabled({
      providerSlug: 'openai',
      nextEnabled: true,
      draftProviderAllowList: ['anthropic'],
    });
    expect(next).toEqual(['anthropic', 'openai']);
  });
});
