import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import { kiloRoutesExhaustedFor } from '@kilocode/web-shared/lib/ai-gateway/kilo-routes-exhausted';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { resolveByokOnlyProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import type * as ByokOnlyProvidersModule from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { getByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => ({
  getByokOnlyProvidersConfig: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers', () => {
  const actual = jest.requireActual<typeof ByokOnlyProvidersModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers'
  );
  return { ...actual, resolveByokOnlyProviders: jest.fn(actual.resolveByokOnlyProviders) };
});

const mockedGetConfig = jest.mocked(getByokOnlyProvidersConfig);
const mockedIsCustomLlm = jest.mocked(isCustomLlm);
const mockedResolveByokOnlyProviders = jest.mocked(resolveByokOnlyProviders);

function model(
  id: string,
  overrides: Partial<
    Pick<OpenRouterCatalogModel, 'inference_provider_ids' | 'hasUserByokAvailable'>
  > = {}
): OpenRouterCatalogModel {
  return {
    id,
    inference_provider_ids: ['openai'],
    hasUserByokAvailable: false,
    ...overrides,
  } as unknown as OpenRouterCatalogModel;
}

function rules(...entries: ByokOnlyProvidersConfig['rules']): ByokOnlyProvidersConfig {
  return { rules: entries };
}

describe('withoutUnservableByokOnlyModels', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetConfig.mockResolvedValue({ rules: [] });
    mockedIsCustomLlm.mockResolvedValue(false);
  });

  it('does not load the config for empty, BYOK-tagged, missing-provider, or virtual-only catalogs', async () => {
    const revisionParts: unknown[] = [];
    const models = [
      model('openai/gpt-5', { hasUserByokAvailable: true }),
      model('openai/no-providers', { inference_provider_ids: undefined }),
      model('openai/empty-providers', { inference_provider_ids: [] }),
      model('openai/virtual-only', { inference_provider_ids: ['virtual'] }),
    ];

    await expect(withoutUnservableByokOnlyModels([], undefined, revisionParts)).resolves.toEqual(
      []
    );
    await expect(
      withoutUnservableByokOnlyModels(models, undefined, revisionParts)
    ).resolves.toEqual(models);
    expect(mockedGetConfig).not.toHaveBeenCalled();
    expect(revisionParts).toEqual([]);
    expect(mockedIsCustomLlm).not.toHaveBeenCalled();
  });

  it('loads empty rules once, reports the revision once, and returns a shallow copy unchanged', async () => {
    const config = { rules: [] };
    mockedGetConfig.mockResolvedValue(config);
    const models = [
      model('openai/gpt-5', { inference_provider_ids: ['openai'] }),
      model('anthropic/claude-sonnet', { inference_provider_ids: ['anthropic', 'azure'] }),
    ];
    const revisionParts: unknown[] = [];

    const visible = await withoutUnservableByokOnlyModels(models, undefined, revisionParts);

    expect(visible).toEqual(models);
    expect(visible).not.toBe(models);
    expect(mockedGetConfig).toHaveBeenCalledTimes(1);
    expect(revisionParts).toEqual([config]);
    expect(mockedIsCustomLlm).not.toHaveBeenCalled();
  });

  it('compiles the rules once per catalog instead of resolving them per model', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const models = Array.from({ length: 10 }, (_, index) =>
      model(`anthropic/claude-${index}`, { inference_provider_ids: ['anthropic'] })
    );

    await withoutUnservableByokOnlyModels(models, undefined, []);

    expect(mockedGetConfig).toHaveBeenCalledTimes(1);
    expect(mockedResolveByokOnlyProviders).not.toHaveBeenCalled();
    expect(mockedIsCustomLlm).toHaveBeenCalledTimes(models.length);
  });

  it('hides a model whose every normalized provider is blocked by the rules', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const blocked = model('anthropic/claude-sonnet', { inference_provider_ids: ['Anthropic'] });
    const partiallyBlocked = model('anthropic/claude-sonnet', {
      inference_provider_ids: ['anthropic', 'azure'],
    });

    const visible = await withoutUnservableByokOnlyModels(
      [blocked, partiallyBlocked],
      undefined,
      []
    );

    expect(visible).toEqual([partiallyBlocked]);
  });

  it('combines providers from every matching rule and honors rule excludes', async () => {
    mockedGetConfig.mockResolvedValue(
      rules(
        {
          includes: ['claude'],
          excludes: ['haiku'],
          providers: ['anthropic'],
          includePaidEnterprise: false,
        },
        { includes: ['claude'], providers: ['azure'], includePaidEnterprise: false }
      )
    );
    const blocked = model('anthropic/claude-sonnet', {
      inference_provider_ids: ['anthropic', 'azure'],
    });
    const excludedFromOneRule = model('anthropic/claude-haiku', {
      inference_provider_ids: ['anthropic', 'azure'],
    });

    const visible = await withoutUnservableByokOnlyModels(
      [blocked, excludedFromOneRule],
      undefined,
      []
    );

    expect(visible).toEqual([excludedFromOneRule]);
  });

  it('uses organization allowedProvidersByModel in place of catalog provider metadata', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['openai'], providers: ['openai'], includePaidEnterprise: false })
    );
    const modelWithOpenAiCatalogProviders = model('openai/gpt-5', {
      inference_provider_ids: ['openai'],
    });
    const organization = {
      allowedProvidersByModel: new Map<string, ReadonlySet<string>>([
        [modelWithOpenAiCatalogProviders.id, new Set(['anthropic'])],
      ]),
      isNonTrialEnterprise: async () => false,
    };

    const visible = await withoutUnservableByokOnlyModels(
      [modelWithOpenAiCatalogProviders],
      organization,
      []
    );

    expect(visible).toEqual([modelWithOpenAiCatalogProviders]);
  });

  it('keeps custom LLMs visible and does not consult enterprise status for them', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    mockedIsCustomLlm.mockResolvedValue(true);
    const isNonTrialEnterprise = jest.fn(async () => false);
    const custom = model('anthropic/claude-custom', { inference_provider_ids: ['anthropic'] });

    const visible = await withoutUnservableByokOnlyModels(
      [custom],
      {
        allowedProvidersByModel: new Map(),
        isNonTrialEnterprise,
      },
      []
    );

    expect(visible).toEqual([custom]);
    expect(mockedIsCustomLlm).toHaveBeenCalledWith(custom.id);
    expect(isNonTrialEnterprise).not.toHaveBeenCalled();
  });

  it('invokes custom LLM and enterprise checks only for models exhausted by non-enterprise rules', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const isNonTrialEnterprise = jest.fn(async () => false);
    const allowed = model('openai/gpt-5', { inference_provider_ids: ['openai'] });
    const blocked = model('anthropic/claude-sonnet', { inference_provider_ids: ['anthropic'] });

    const visible = await withoutUnservableByokOnlyModels(
      [allowed, blocked],
      {
        allowedProvidersByModel: new Map(),
        isNonTrialEnterprise,
      },
      []
    );

    expect(visible).toEqual([allowed]);
    expect(mockedIsCustomLlm).toHaveBeenCalledTimes(1);
    expect(mockedIsCustomLlm).toHaveBeenCalledWith(blocked.id);
    expect(isNonTrialEnterprise).toHaveBeenCalledTimes(1);
  });

  it('exempts non-trial enterprises from rules that do not include paid enterprise', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const blocked = model('anthropic/claude-sonnet', { inference_provider_ids: ['anthropic'] });
    const first = model('anthropic/claude-opus', { inference_provider_ids: ['anthropic'] });
    const isNonTrialEnterprise = jest.fn(async () => true);

    const visible = await withoutUnservableByokOnlyModels(
      [blocked, first],
      {
        allowedProvidersByModel: new Map(),
        isNonTrialEnterprise,
      },
      []
    );

    expect(visible).toEqual([blocked, first]);
    expect(isNonTrialEnterprise).toHaveBeenCalledTimes(1);
  });

  it('hides non-trial enterprises when an included rule covers every provider', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: true })
    );
    const blocked = model('anthropic/claude-sonnet', { inference_provider_ids: ['anthropic'] });
    const isNonTrialEnterprise = jest.fn(async () => true);

    const visible = await withoutUnservableByokOnlyModels(
      [blocked],
      {
        allowedProvidersByModel: new Map(),
        isNonTrialEnterprise,
      },
      []
    );

    expect(visible).toEqual([]);
    expect(isNonTrialEnterprise).not.toHaveBeenCalled();
  });

  it('normalizes provider IDs configured in BYOK-only rules', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['Anthropic'], includePaidEnterprise: false })
    );
    const blocked = model('anthropic/claude-sonnet', { inference_provider_ids: ['anthropic'] });

    const visible = await withoutUnservableByokOnlyModels([blocked], undefined, []);

    expect(visible).toEqual([]);
  });
});

describe('kiloRoutesExhaustedFor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetConfig.mockResolvedValue({ rules: [] });
    mockedIsCustomLlm.mockResolvedValue(false);
  });

  it('evaluates a single-pass provider iterable without exhausting it', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const routes = new Set(['anthropic']).values();
    const exhausted = kiloRoutesExhaustedFor(async () => false);

    await expect(exhausted('anthropic/claude-sonnet', routes)).resolves.toBe(true);
  });

  it('does not misclassify servable models from a single-pass provider iterable', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: false })
    );
    const routes = ['anthropic', 'openai'].values();
    const exhausted = kiloRoutesExhaustedFor(async () => false);

    await expect(exhausted('anthropic/claude-sonnet', routes)).resolves.toBe(false);
  });

  it('honors enterprise exemptions with a single-pass provider iterable', async () => {
    mockedGetConfig.mockResolvedValue(
      rules({ includes: ['claude'], providers: ['anthropic'], includePaidEnterprise: true })
    );
    const routes = new Set(['anthropic']).values();
    const isNonTrialEnterprise = jest.fn(async () => true);
    const exhausted = kiloRoutesExhaustedFor(isNonTrialEnterprise);

    await expect(exhausted('anthropic/claude-sonnet', routes)).resolves.toBe(true);
    expect(isNonTrialEnterprise).not.toHaveBeenCalled();
  });
});
