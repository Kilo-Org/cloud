import { beforeEach, describe, expect, test } from '@jest/globals';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { preparePersonalModelList, tagPersonalByokAvailability } from './personal-catalog';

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
  tagClaudeBillingByokModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing', () => ({
  prepareOpenAiChatGptByokEligibility: jest.fn(),
  tagOpenAiChatGptByokModels: jest.fn(),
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
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-small-model-override', () => ({
  getAutoSmallModelOverrideForCatalog: jest.fn(async () => ({
    override: null,
    lookupSucceeded: true,
  })),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/local-fake-llm', () => ({
  appendLocalFakeDeterministicCatalogModels: jest.fn((models: unknown[]) => models),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('./organization-catalog', () => ({
  usableCustomRouters: jest.fn(async () => []),
}));

const { tagOpenAiChatGptByokModels, prepareOpenAiChatGptByokEligibility } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing'
);
const { tagClaudeBillingByokModels, prepareClaudeBillingByokEligibility } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models'
);
const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);

const { addAutoRoutingModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-models'
);
const { getAutoSmallModelOverrideForCatalog } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override'
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function model(id: string): OpenRouterCatalogModel {
  return { id, name: id, hasUserByokAvailable: false, isFree: true } as OpenRouterCatalogModel;
}

function marked<T extends { id: string }>(item: T) {
  return { ...item, hasUserByokAvailable: true as const, isFree: false as const };
}

describe('tagPersonalByokAvailability', () => {
  beforeEach(() => {
    jest.mocked(tagOpenAiChatGptByokModels).mockReset();
    jest.mocked(tagClaudeBillingByokModels).mockReset();
  });

  test('starts Claude tagging while ChatGPT tagging is still pending', async () => {
    const base = [model('openai/gpt-5'), model('anthropic/claude-sonnet')];
    const chatGpt = deferred<OpenRouterCatalogModel[]>();
    const claude = deferred<OpenRouterCatalogModel[]>();
    jest.mocked(tagOpenAiChatGptByokModels).mockReturnValue(chatGpt.promise);
    jest.mocked(tagClaudeBillingByokModels).mockReturnValue(claude.promise);

    const pending = tagPersonalByokAvailability('user-1', base, []);
    await new Promise(resolve => setImmediate(resolve));

    expect(tagOpenAiChatGptByokModels).toHaveBeenCalledTimes(1);
    expect(tagClaudeBillingByokModels).toHaveBeenCalledTimes(1);

    chatGpt.resolve([marked(base[0]), base[1]]);
    claude.resolve([base[0], marked(base[1])]);

    const result = await pending;
    expect(result.map(item => [item.id, item.hasUserByokAvailable, item.isFree])).toEqual([
      ['openai/gpt-5', true, false],
      ['anthropic/claude-sonnet', true, false],
    ]);
  });

  test('returns the changing pass result directly when the other pass is unchanged', async () => {
    const base = [model('openai/gpt-5')];
    const claudeResult = [marked(base[0])];
    jest
      .mocked(tagOpenAiChatGptByokModels)
      .mockImplementation(async (_owner: unknown, models: OpenRouterCatalogModel[]) => models);
    jest.mocked(tagClaudeBillingByokModels).mockResolvedValue(claudeResult);

    await expect(tagPersonalByokAvailability('user-1', base, [])).resolves.toBe(claudeResult);
  });
});

describe('preparePersonalModelList', () => {
  beforeEach(() => {
    jest.mocked(prepareOpenAiChatGptByokEligibility).mockReset();
    jest.mocked(prepareClaudeBillingByokEligibility).mockReset();
    jest.mocked(getEnhancedOpenRouterModels).mockReset();
  });

  // Only an unpersonalized catalog may come from the body cache that users share.
  test.each([
    { override: null, lookupSucceeded: true, kind: 'unpersonalized' },
    { override: 'vendor/chosen', lookupSucceeded: true, kind: 'personalized' },
    { override: null, lookupSucceeded: false, kind: 'personalized' },
  ])('is $kind for small override $override (read: $lookupSucceeded)', async row => {
    const base = [model('vendor/chosen')];
    jest.mocked(getEnhancedOpenRouterModels).mockResolvedValue({ data: base } as never);
    jest.mocked(prepareOpenAiChatGptByokEligibility).mockResolvedValue({ kind: 'inactive' });
    jest.mocked(prepareClaudeBillingByokEligibility).mockResolvedValue({ kind: 'inactive' });
    jest.mocked(getAutoSmallModelOverrideForCatalog).mockResolvedValueOnce({
      override: row.override,
      lookupSucceeded: row.lookupSucceeded,
    });
    jest.mocked(addAutoRoutingModels).mockClear();

    const prepared = await preparePersonalModelList({ user: { id: 'user-1' }, countryCode: null });

    expect(prepared.kind).toBe(row.kind);
    expect(getAutoSmallModelOverrideForCatalog).toHaveBeenLastCalledWith({
      userId: 'user-1',
      organizationId: null,
    });
    expect(jest.mocked(addAutoRoutingModels).mock.calls[0]?.[2] ?? null).toBe(row.override);
  });

  test('starts both active connection tagging passes concurrently and merges their badges', async () => {
    const base = [model('openai/gpt-5'), model('anthropic/claude-sonnet')];
    const chatGpt = deferred<OpenRouterCatalogModel[]>();
    const claude = deferred<OpenRouterCatalogModel[]>();
    const chatGptTagModels = jest.fn(() => chatGpt.promise);
    const claudeTagModels = jest.fn(() => claude.promise);
    jest.mocked(getEnhancedOpenRouterModels).mockResolvedValue({ data: base } as never);
    jest.mocked(prepareOpenAiChatGptByokEligibility).mockResolvedValue({
      kind: 'active',
      tagModels: chatGptTagModels,
    });
    jest.mocked(prepareClaudeBillingByokEligibility).mockResolvedValue({
      kind: 'active',
      tagModels: claudeTagModels,
    });

    const pending = preparePersonalModelList({ user: { id: 'user-1' }, countryCode: null });
    await new Promise(resolve => setImmediate(resolve));

    expect(chatGptTagModels).toHaveBeenCalledTimes(1);
    expect(claudeTagModels).toHaveBeenCalledTimes(1);

    chatGpt.resolve([marked(base[0]), base[1]]);
    claude.resolve([base[0], marked(base[1])]);

    const prepared = await pending;
    expect(prepared.kind).toBe('personalized');
    if (prepared.kind !== 'personalized') throw new Error('expected personalized catalog');
    expect(prepared.models.map(item => [item.id, item.hasUserByokAvailable, item.isFree])).toEqual([
      ['openai/gpt-5', true, false],
      ['anthropic/claude-sonnet', true, false],
    ]);
  });
});
