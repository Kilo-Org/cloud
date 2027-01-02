import { describe, expect, jest, test } from '@jest/globals';
import {
  BYOK_PROVIDERS,
  DIRECT_BYOK_PROVIDERS_LIST,
  getByokProviderDisplayName,
} from './provider-names';
import type * as ProviderNamesModule from './provider-names';

describe('BYOK provider lists', () => {
  test('names every row and lists each id once', () => {
    const allRows = [...BYOK_PROVIDERS, ...DIRECT_BYOK_PROVIDERS_LIST];
    for (const provider of allRows) {
      expect(provider.name.length).toBeGreaterThan(0);
    }
    const ids = BYOK_PROVIDERS.map(provider => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('sorts every provider by name', () => {
    const sorted = [...BYOK_PROVIDERS].sort((a, b) => a.name.localeCompare(b.name));
    expect(BYOK_PROVIDERS).toEqual(sorted);
  });

  test('loads and stays sorted without Array.prototype.toSorted', () => {
    const original = Object.getOwnPropertyDescriptor(Array.prototype, 'toSorted');
    try {
      delete (Array.prototype as { toSorted?: unknown }).toSorted;
      jest.resetModules();
      const loaded = jest.requireActual<typeof ProviderNamesModule>('./provider-names');
      const sorted = [...loaded.BYOK_PROVIDERS].sort((a, b) => a.name.localeCompare(b.name));
      expect(loaded.BYOK_PROVIDERS).toEqual(sorted);
      expect(loaded.BYOK_PROVIDERS.map(provider => provider.id)).toEqual(
        BYOK_PROVIDERS.map(provider => provider.id)
      );
    } finally {
      if (original) {
        Object.defineProperty(Array.prototype, 'toSorted', original);
      }
      jest.resetModules();
    }
  });

  test('resolves a display name and falls back to the id itself', () => {
    expect(getByokProviderDisplayName('anthropic')).toBe('Anthropic');
    expect(getByokProviderDisplayName('not-a-provider')).toBe('not-a-provider');
  });

  test('names a stored-only key the lists never offer', () => {
    // The ChatGPT connection is stored under its own provider id and its card
    // owns it, so no picker lists it. A reader who is shown the stored row
    // still has to get a name instead of the raw id.
    expect(getByokProviderDisplayName('openai-chatgpt')).toBe('OpenAI (Sign in with ChatGPT)');
    expect(
      BYOK_PROVIDERS.filter(provider => provider.name === 'OpenAI (Sign in with ChatGPT)')
    ).toEqual([]);
  });

  test.each([
    ['gmicloud', 'GMI Cloud (no longer supported)'],
    ['perplexity', 'Perplexity (no longer supported)'],
  ])('names a stored key of the removed %s provider without offering it', (providerId, name) => {
    expect(getByokProviderDisplayName(providerId)).toBe(name);
    expect(BYOK_PROVIDERS.map(provider => provider.id as string)).not.toContain(providerId);
  });

  test('names a stored key of the removed Codestral provider without offering it', () => {
    expect(getByokProviderDisplayName('codestral')).toBe('Codestral (no longer supported)');
    expect(BYOK_PROVIDERS.map(provider => provider.id as string)).not.toContain('codestral');
  });

  test('falls back to the id for a name inherited from the object prototype', () => {
    // A stored provider id is an unconstrained string, so an id like
    // "constructor" must reach the id itself and never an inherited member.
    expect(getByokProviderDisplayName('constructor')).toBe('constructor');
    expect(getByokProviderDisplayName('toString')).toBe('toString');
  });
});
