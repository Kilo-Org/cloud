import { describe, expect, it } from 'vitest';

import {
  OpenRouterClientCatalogModelSchema,
  OpenRouterClientModelsResponseSchema,
} from './model-catalog-schemas';

describe('OpenRouterClientCatalogModelSchema', () => {
  it('parses a minimal { id, name } entry and strips unknown fields', () => {
    expect(
      OpenRouterClientCatalogModelSchema.parse({ id: 'a', name: 'A', someUnknown: true })
    ).toEqual({ id: 'a', name: 'A' });
  });

  it('keeps client-facing catalog fields', () => {
    const entry = {
      id: 'a',
      name: 'A',
      preferredIndex: 2,
      isFree: true,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: true,
      context_length: 128000,
      pricing: { prompt: '0.000001', completion: '0.000002' },
      supported_parameters: ['tools'],
      architecture: { input_modalities: ['text', 'image'] },
      retires_on: '2026-07-01',
    };
    expect(OpenRouterClientCatalogModelSchema.parse(entry)).toEqual(entry);
  });

  it('keeps reasoning_options and ai_sdk_provider, including unknown entries', () => {
    const opencode = {
      ai_sdk_provider: 'anthropic',
      reasoning_options: [{ type: 'effort', values: ['low'] }, { type: 'future' }, 'odd'],
    };
    expect(
      OpenRouterClientCatalogModelSchema.parse({ id: 'a', name: 'A', opencode }).opencode
    ).toEqual(opencode);
  });

  it('drops malformed reasoning_options and ai_sdk_provider instead of rejecting', () => {
    const parsed = OpenRouterClientCatalogModelSchema.parse({
      id: 'a',
      name: 'A',
      opencode: { reasoning_options: 'nope', ai_sdk_provider: 7, variants: { high: {} } },
    });
    expect(parsed.opencode).toEqual({ variants: { high: {} } });
  });

  it('drops malformed opencode.variants instead of rejecting', () => {
    expect(
      OpenRouterClientCatalogModelSchema.parse({
        id: 'a',
        name: 'A',
        opencode: { variants: null },
      }).opencode
    ).toEqual({});
    expect(
      OpenRouterClientCatalogModelSchema.parse({
        id: 'a',
        name: 'A',
        opencode: { variants: 'nope' },
      }).opencode
    ).toEqual({});
    expect(
      OpenRouterClientCatalogModelSchema.parse({
        id: 'a',
        name: 'A',
        opencode: { variants: { high: {} } },
      }).opencode
    ).toEqual({ variants: { high: {} } });
  });

  it('drops a non-string retires_on instead of rejecting the catalog', () => {
    expect(
      OpenRouterClientCatalogModelSchema.parse({ id: 'a', name: 'A', retires_on: null }).retires_on
    ).toBeUndefined();
    expect(
      OpenRouterClientCatalogModelSchema.parse({ id: 'a', name: 'A', retires_on: 42 }).retires_on
    ).toBeUndefined();
    expect(
      OpenRouterClientCatalogModelSchema.parse({ id: 'a', name: 'A', retires_on: '2026-07-01' })
        .retires_on
    ).toBe('2026-07-01');
  });

  it('keeps a valid alias_target and drops malformed values without rejecting', () => {
    expect(
      OpenRouterClientCatalogModelSchema.parse({
        id: '~vendor/latest',
        name: 'Latest',
        alias_target: 'vendor/current',
      }).alias_target
    ).toBe('vendor/current');

    for (const alias_target of [{ name: 'Current', slug: 'vendor/current' }, null, 42, '', '   ']) {
      expect(
        OpenRouterClientCatalogModelSchema.parse({
          id: '~vendor/latest',
          name: 'Latest',
          alias_target,
        }).alias_target
      ).toBeUndefined();
    }

    const catalog = OpenRouterClientModelsResponseSchema.parse({
      data: [
        { id: '~vendor/latest', name: 'Latest', alias_target: { slug: 'vendor/current' } },
        { id: 'vendor/current', name: 'Current' },
      ],
    });
    expect(catalog.data.map(entry => entry.id)).toEqual(['~vendor/latest', 'vendor/current']);
    expect(catalog.data[0]?.alias_target).toBeUndefined();
  });
});

describe('OpenRouterClientModelsResponseSchema', () => {
  it('requires the data array and each entry id/name', () => {
    expect(() => OpenRouterClientModelsResponseSchema.parse({})).toThrow();
    expect(() =>
      OpenRouterClientModelsResponseSchema.parse({ data: [{ name: 'Noid' }] })
    ).toThrow();
    expect(() => OpenRouterClientModelsResponseSchema.parse({ data: [{ id: 'a' }] })).toThrow();
  });
});
