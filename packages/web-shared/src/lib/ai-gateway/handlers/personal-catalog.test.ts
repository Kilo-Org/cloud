jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.fn((models: unknown[]) => models),
  addUserByokAvailability: jest.fn(async (models: unknown[]) => models),
  getEnabledByokProviders: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  tagOpenAiChatGptByokModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models', () => ({
  tagClaudeBillingByokModels: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { tagOpenAiChatGptByokModels } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import {
  addUserByokAvailability,
  getEnabledByokProviders,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getDirectByokCatalogServingForKeys } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  clearClaudeBillingByokAvailabilityCache,
  getCachedClaudeBillingByokAvailability,
  invalidateClaudeBillingByokAvailability,
} from '@kilocode/web-shared/lib/ai-gateway/catalog-billing-cache';
import { tagPersonalByokAvailability } from './personal-catalog';

type CatalogModel = { id: string; hasUserByokAvailable?: boolean; isFree?: boolean };

function catalog(models: CatalogModel[]): OpenRouterCatalogModel[] {
  return models as unknown as OpenRouterCatalogModel[];
}

function plain(models: OpenRouterCatalogModel[]): CatalogModel[] {
  return models as unknown as CatalogModel[];
}

const mockedTagChatGpt = tagOpenAiChatGptByokModels as unknown as jest.MockedFunction<
  (owner: unknown, models: OpenRouterCatalogModel[]) => Promise<OpenRouterCatalogModel[]>
>;
const mockedTagClaude = tagClaudeBillingByokModels as unknown as jest.MockedFunction<
  (owner: unknown, models: OpenRouterCatalogModel[]) => Promise<OpenRouterCatalogModel[]>
>;
const mockedAddUserByok = addUserByokAvailability as unknown as jest.MockedFunction<
  (
    models: OpenRouterCatalogModel[],
    providerIds: readonly string[]
  ) => Promise<OpenRouterCatalogModel[]>
>;
const mockedEnabledKeys = getEnabledByokProviders as unknown as jest.MockedFunction<
  () => Promise<EnabledByokProvider[]>
>;
const mockedDirectServing = getDirectByokCatalogServingForKeys as unknown as jest.MockedFunction<
  (keys: readonly EnabledByokProvider[]) => Promise<Map<string, unknown>>
>;

beforeEach(() => {
  clearClaudeBillingByokAvailabilityCache();
  mockedTagChatGpt.mockReset();
  mockedTagClaude.mockReset();
  mockedAddUserByok.mockReset().mockImplementation(async models => models);
  mockedEnabledKeys.mockReset().mockResolvedValue([]);
  mockedDirectServing.mockReset().mockResolvedValue(new Map());
});

describe('tagPersonalByokAvailability', () => {
  it('runs the ChatGPT and Claude taggers concurrently on the same catalog', async () => {
    const models = catalog([{ id: 'openai/gpt-5' }, { id: 'anthropic/claude-sonnet' }]);
    let resolveChat!: () => void;
    mockedTagChatGpt.mockImplementation(
      (_owner, input) =>
        new Promise<OpenRouterCatalogModel[]>(resolve => {
          resolveChat = () => resolve(input);
        })
    );
    mockedTagClaude.mockImplementation(async (_owner, input) => input);

    const result = tagPersonalByokAvailability('user-1', models, []);
    await new Promise(resolve => setImmediate(resolve));

    expect(mockedTagChatGpt).toHaveBeenCalledTimes(1);
    expect(mockedTagClaude).toHaveBeenCalledTimes(1);
    expect(mockedTagChatGpt.mock.calls[0][1]).toBe(mockedTagClaude.mock.calls[0][1]);

    resolveChat();
    await expect(result).resolves.toBe(models);
  });

  it('preserves every reference when neither tagger changes the catalog', async () => {
    const models = catalog([{ id: 'openai/gpt-5' }, { id: 'anthropic/claude-sonnet' }]);
    mockedTagChatGpt.mockImplementation(async (_owner, input) => input);
    mockedTagClaude.mockImplementation(async (_owner, input) => input);

    const result = await tagPersonalByokAvailability('user-1', models, []);

    expect(result).toBe(models);
    expect(plain(result)[0]).toBe(plain(models)[0]);
    expect(plain(result)[1]).toBe(plain(models)[1]);
  });

  it('returns the single tagger result unchanged when only that tagger modifies models', async () => {
    const models = catalog([{ id: 'openai/gpt-5' }, { id: 'anthropic/claude-sonnet' }]);
    const marked = { id: 'openai/gpt-5', hasUserByokAvailable: true, isFree: false };
    const chatResult = catalog([marked, plain(models)[1]]);
    mockedTagChatGpt.mockImplementation(async () => chatResult);
    mockedTagClaude.mockImplementation(async (_owner, input) => input);

    const result = await tagPersonalByokAvailability('user-1', models, []);

    expect(result).toBe(chatResult);
    expect(plain(result)[0]).toBe(marked);
    expect(plain(result)[1]).toBe(plain(models)[1]);
    expect(plain(models)[0]).toEqual({ id: 'openai/gpt-5' });
  });

  it('reuses the cached per-owner connection availability until invalidated', async () => {
    const owner = { kind: 'personal' as const, kiloUserId: 'user-1' };
    let loads = 0;
    const load = async () => {
      loads++;
      return true;
    };

    await getCachedClaudeBillingByokAvailability(owner, load);
    await getCachedClaudeBillingByokAvailability(owner, load);
    expect(loads).toBe(1);

    invalidateClaudeBillingByokAvailability(owner);
    await getCachedClaudeBillingByokAvailability(owner, load);
    expect(loads).toBe(2);
  });

  it('merges disjoint per-model updates from both taggers without mutating the input', async () => {
    const models = catalog([{ id: 'openai/gpt-5' }, { id: 'anthropic/claude-sonnet' }]);
    const chatMarked = { id: 'openai/gpt-5', hasUserByokAvailable: true, isFree: false };
    const claudeMarked = {
      id: 'anthropic/claude-sonnet',
      hasUserByokAvailable: true,
      isFree: false,
    };
    const chatResult = catalog([chatMarked, plain(models)[1]]);
    const claudeResult = catalog([plain(models)[0], claudeMarked]);
    mockedTagChatGpt.mockImplementation(async () => chatResult);
    mockedTagClaude.mockImplementation(async () => claudeResult);

    const result = await tagPersonalByokAvailability('user-1', models, []);

    expect(plain(result)[0]).toBe(chatMarked);
    expect(plain(result)[1]).toBe(claudeMarked);
    expect(plain(models)[0]).toEqual({ id: 'openai/gpt-5' });
    expect(plain(models)[1]).toEqual({ id: 'anthropic/claude-sonnet' });
  });
});
