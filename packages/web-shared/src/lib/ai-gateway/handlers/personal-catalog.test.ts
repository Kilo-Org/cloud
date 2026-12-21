import { beforeEach, describe, expect, it } from '@jest/globals';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.fn((models: unknown[]) => models),
  addUserByokAvailability: jest.fn(async (models: unknown[]) => models),
  getEnabledByokProviders: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/catalog-visibility', () => ({
  withoutUnservableByokOnlyModels: jest.fn(async (models: unknown[]) => models),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  prepareClaudeBillingByokEligibility: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  prepareOpenAiChatGptByokEligibility: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
  getDirectByokModels: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: jest.fn(async (models: unknown[]) => models),
  addCustomRouterModels: jest.fn((models: unknown[]) => models),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/local-fake-llm', () => ({
  appendLocalFakeDeterministicCatalogModels: jest.fn((models: unknown[]) => models),
}));
jest.mock('./organization-catalog', () => ({
  usableCustomRouters: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));

import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getEnabledByokProviders,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { prepareClaudeBillingByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { prepareOpenAiChatGptByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { tagPersonalByokAvailability } from './personal-catalog';

const models = [{ id: 'openai/gpt-5' }] as unknown as OpenRouterCatalogModel[];

describe('tagPersonalByokAvailability', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getEnabledByokProviders).mockResolvedValue([]);
    jest.mocked(addUserByokAvailability).mockImplementation(async input => input);
    jest.mocked(addDirectByokCatalogAvailability).mockImplementation(input => input);
    jest.mocked(prepareOpenAiChatGptByokEligibility).mockResolvedValue({ kind: 'inactive' });
    jest.mocked(prepareClaudeBillingByokEligibility).mockResolvedValue({ kind: 'inactive' });
  });

  it('starts BYOK key, ChatGPT, and Claude lookups concurrently', async () => {
    const keys = Promise.withResolvers<never[]>();
    jest.mocked(getEnabledByokProviders).mockReturnValue(keys.promise);

    const pending = tagPersonalByokAvailability('user-1', models);
    await Promise.resolve();

    expect(prepareOpenAiChatGptByokEligibility).toHaveBeenCalledTimes(1);
    expect(prepareClaudeBillingByokEligibility).toHaveBeenCalledTimes(1);

    keys.resolve([]);
    await pending;
  });

  it('applies BYOK key, direct, ChatGPT, then Claude tags in order', async () => {
    const order: string[] = [];
    jest.mocked(addUserByokAvailability).mockImplementation(async input => {
      order.push('keys');
      return input.map(model => ({ ...model, tags: ['keys'] }));
    });
    jest.mocked(addDirectByokCatalogAvailability).mockImplementation(input => {
      order.push('direct');
      return input;
    });
    jest.mocked(prepareOpenAiChatGptByokEligibility).mockResolvedValue({
      kind: 'active',
      servedModelIds: async () => new Set<string>(),
      tagModels: async <T extends { id: string }>(input: T[]) => {
        order.push('chatgpt');
        return input;
      },
    } as never);
    jest.mocked(prepareClaudeBillingByokEligibility).mockResolvedValue({
      kind: 'active',
      tagModels: async <T extends { id: string }>(input: T[]) => {
        order.push('claude');
        return input;
      },
    } as never);

    const result = await tagPersonalByokAvailability('user-1', models);

    expect(order).toEqual(['keys', 'direct', 'chatgpt', 'claude']);
    expect(result).toEqual([{ ...models[0], tags: ['keys'] }]);
  });
});
