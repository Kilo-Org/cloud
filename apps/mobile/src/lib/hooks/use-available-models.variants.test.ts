import { describe, expect, it, vi } from 'vitest';

import { OpenRouterModelsResponseSchema, toModelOptions } from './use-available-models';

vi.mock('expo-secure-store', () => ({}));
vi.mock('@tanstack/react-query', () => ({}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  AUTH_TOKEN_KEY: 'mock-token',
  ORGANIZATION_STORAGE_KEY: 'organization',
}));

describe('toModelOptions variants', () => {
  it('derives variants and their efforts from reasoning_options alone', () => {
    const [option] = toModelOptions(
      {
        data: [
          {
            id: 'a/model',
            name: 'A',
            opencode: {
              ai_sdk_provider: 'anthropic',
              reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
            },
          },
        ],
      },
      'en'
    );
    expect(option?.variants).toEqual(['low', 'high']);
    expect(option?.variantEfforts).toEqual({ low: 'low', high: 'high' });
  });

  it('derives instant and thinking from a lone toggle option', () => {
    const [option] = toModelOptions(
      {
        data: [{ id: 'a/model', name: 'A', opencode: { reasoning_options: [{ type: 'toggle' }] } }],
      },
      'en'
    );
    expect(option?.variants).toEqual(['instant', 'thinking']);
    expect(option?.variantEfforts).toEqual({ instant: 'none', thinking: 'high' });
  });

  it('prefers explicit variants over reasoning_options', () => {
    const [option] = toModelOptions(
      {
        data: [
          {
            id: 'a/model',
            name: 'A',
            opencode: {
              reasoning_options: [{ type: 'effort', values: ['medium'] }],
              variants: { deep: { reasoning: { effort: 'low' } } },
            },
          },
        ],
      },
      'en'
    );
    expect(option?.variants).toEqual(['deep']);
    expect(option?.variantEfforts).toEqual({ deep: 'low' });
  });

  it('keeps the efforts of explicit variants when a model has no reasoning_options', () => {
    const [option] = toModelOptions(
      {
        data: [
          {
            id: 'a/model',
            name: 'A',
            opencode: { variants: { deep: { reasoning: { effort: 'xhigh' } }, odd: {} } },
          },
        ],
      },
      'en'
    );
    expect(option?.variants).toEqual(['deep', 'odd']);
    expect(option?.variantEfforts).toEqual({ deep: 'xhigh' });
  });
});

describe('OpenRouterModelsResponseSchema reasoning options', () => {
  it('keeps reasoning_options and ai_sdk_provider, including unknown entries', () => {
    const opencode = {
      ai_sdk_provider: 'anthropic',
      reasoning_options: [{ type: 'effort', values: ['low'] }, { type: 'future' }, 'odd'],
    };
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [{ id: 'a', name: 'A', opencode }],
    });
    expect(parsed.data[0]?.opencode).toEqual(opencode);
  });

  it('drops malformed reasoning_options and ai_sdk_provider instead of rejecting the catalog', () => {
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [
        {
          id: 'a',
          name: 'A',
          opencode: { reasoning_options: 'nope', ai_sdk_provider: 7, variants: { high: {} } },
        },
      ],
    });
    expect(parsed.data[0]?.opencode).toEqual({ variants: { high: {} } });
  });
});
