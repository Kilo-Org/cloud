import { beforeEach, describe, expect, test } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type { EnabledByokProvider } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getEnabledByokProviders } from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  findCustomRouter,
  listCustomRouters,
} from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import {
  getDirectByokCatalogModelId,
  getDirectByokModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  getAllowedDirectByokCatalogModelIds,
  modelsServedByOrganizationInferenceProviderUserByok,
} from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import { isModelAllowedForProviderKey } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import type { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getOrganizationAutoTargetProviderLookup,
  preloadOrganizationAutoTargetValidationContext,
  validateOrganizationAutoTarget,
} from './organization-auto-model';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  findCustomRouter: jest.fn(),
  listCustomRouters: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  isCustomLlm: jest.fn(async () => false),
  findCustomLlm: jest.fn(async () => null),
  getPublicCustomLlmInferenceProviders: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getProviderSlugsForModel: jest.fn(async () => new Set(['moonshotai'])),
    getProviderSlugsForModels: jest.fn(
      async (modelIds: string[]) =>
        new Map(modelIds.map(modelId => [modelId, new Set(['moonshotai'])]))
    ),
  })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  getEnabledByokProviders: jest.fn(async () => []),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok',
  () => ({
    getAllowedDirectByokCatalogModelIds: jest.fn(async () => new Set()),
    modelsServedByOrganizationInferenceProviderUserByok: jest.fn(async () => []),
  })
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  formatDirectByokModelId: (provider: { id: string }, model: { id: string }) =>
    `${provider.id}/${model.id}`.toLowerCase(),
  getDirectByokModel: jest.fn(async () => null),
  getDirectByokCatalogModelId: jest.fn(),
  getDirectByokModelChatApis: () => ['chat_completions'],
  getDirectByokKeyLabel: (provider: { id: string }) => `${provider.id} key`,
  getByokPrivateProviders: (keys: { providerId: string; privateProvider?: unknown }[]) =>
    keys.flatMap(key => (key.privateProvider ? [{ id: key.providerId }] : [])),
  supportsCatalogMode: (provider: { id: string }) => provider.id === 'synthetic',
  servesModelInCatalogMode: (key: { serveCatalogModels: boolean }, provider: { id: string }) =>
    key.serveCatalogModels && provider.id === 'synthetic',
}));

const mockedPolicyContext = jest.fn();
jest.mock(
  '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server',
  () => ({
    getOrganizationGroupPolicyContext: (...args: unknown[]) => mockedPolicyContext(...args),
  })
);

function policyContext(defaultPolicies: unknown[] = []) {
  return {
    organization: { id: 'org-1', plan: 'enterprise', settings: {} },
    defaultPolicies,
    groups: [],
    policyRevision: 1,
  };
}

const mockedGetDirectByokModel = jest.mocked(getDirectByokModel);
const mockedGetCatalogModelId = jest.mocked(getDirectByokCatalogModelId);
const mockedGetEnabledByokProviders = jest.mocked(getEnabledByokProviders);

function organization(settings: Organization['settings'] = {}) {
  return { id: 'org-1', plan: 'enterprise' as const, settings };
}

function key(serveCatalogModels: boolean): EnabledByokProvider {
  return { providerId: 'synthetic', serveCatalogModels };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(getProviderSlugsForModels)
    .mockImplementation(
      async modelIds => new Map(modelIds.map(modelId => [modelId, new Set(['moonshotai'])]))
    );
  jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['moonshotai']));
  jest.mocked(modelsServedByOrganizationInferenceProviderUserByok).mockResolvedValue([]);
  mockedPolicyContext.mockResolvedValue(policyContext());
  mockedGetDirectByokModel.mockImplementation(async modelId =>
    modelId.startsWith('synthetic/')
      ? {
          provider: { id: 'synthetic' } as never,
          model: { id: modelId.slice('synthetic/'.length) } as never,
        }
      : null
  );
  jest.mocked(getEnhancedOpenRouterModels).mockResolvedValue({
    data: [{ id: 'moonshotai/kimi-k2.6' }],
  } as never);
});

describe('Organization Auto tier eligibility', () => {
  test.each([
    { name: 'explicitly empty list', settings: { model_allow_list: [] }, allowed: false },
    {
      name: 'new models disabled before the first sync',
      settings: { disable_new_models: true, model_allow_list: ['a/x'] },
      allowed: false,
    },
    {
      name: 'uninitialized legacy restriction',
      settings: { model_deny_list: ['a/x'] },
      allowed: false,
    },
    {
      name: 'normalized overlap',
      settings: { model_allow_list: ['a/x:free'], model_deny_list: ['a/x'] },
      allowed: true,
    },
    { name: 'pending catalog additions', settings: { model_allow_list: ['a/x'] }, allowed: true },
    {
      name: 'known exclusion',
      settings: { model_allow_list: ['a/x'], model_deny_list: ['b/y'] },
      allowed: false,
    },
    { name: 'provider ceiling', settings: { provider_allow_list: [] }, allowed: false },
  ])('$name', async ({ settings, allowed }) => {
    const result = await validateOrganizationAutoTarget(
      organization(settings),
      'kilo-auto/balanced'
    );
    expect(result.kind).toBe(allowed ? 'ok' : 'error');
    expect(getEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });
});

describe('validateOrganizationAutoTarget catalog load client', () => {
  const mockedCatalog = getEnhancedOpenRouterModels as unknown as jest.Mock<
    (options: { countryCode: string | null; fromDb?: object }) => Promise<unknown>
  >;

  test('reads the catalog through the replica client the seam names', async () => {
    const replica = { select: jest.fn() } as unknown as ModelStatsLoadClient;

    await expect(
      validateOrganizationAutoTarget(organization(), 'moonshotai/kimi-k2.6', {
        read: { fromDb: replica as typeof readDb },
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedCatalog).toHaveBeenCalledWith({ countryCode: null, fromDb: replica });
  });

  test('keeps the primary default inside a transaction', async () => {
    const tx = { select: jest.fn() } as never;

    await expect(
      validateOrganizationAutoTarget(organization(), 'moonshotai/kimi-k2.6', {
        read: { tx },
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedCatalog).toHaveBeenCalledWith({ countryCode: null, fromDb: undefined });
  });

  test('keeps the catalog primary default when no options are passed', async () => {
    await expect(
      validateOrganizationAutoTarget(organization(), 'moonshotai/kimi-k2.6')
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedCatalog).toHaveBeenCalledWith({ countryCode: null, fromDb: undefined });
  });

  test('propagates the client through a catalog-id recursion', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(true)]);
    mockedGetCatalogModelId.mockResolvedValue('moonshotai/kimi-k2.6');
    const replica = { select: jest.fn() } as unknown as ModelStatsLoadClient;

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6', {
        read: { fromDb: replica as typeof readDb },
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedCatalog).toHaveBeenCalledWith({ countryCode: null, fromDb: replica });
  });
});

describe('validateOrganizationAutoTarget with direct BYOK targets', () => {
  test('keeps a bespoke target of a key outside catalog mode', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(false)]);

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6')
    ).resolves.toEqual({ kind: 'ok', modelId: 'synthetic/hf:moonshotai/kimi-k2.6' });
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledWith(expect.anything(), {
      type: 'organization',
      id: 'org-1',
    });
  });

  test('validates without decrypting any key', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(false)]);

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6', {
        apiKind: 'chat_completions',
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'synthetic/hf:moonshotai/kimi-k2.6' });
  });

  test('rejects a target when the organization has no enabled key for its provider', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([]);

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6')
    ).resolves.toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'synthetic/hf:moonshotai/kimi-k2.6' is unavailable because this organization does not have an enabled BYOK credential for synthetic.",
    });
  });

  test('resolves a bespoke target of a catalog-mode key to its catalog id', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(true)]);
    mockedGetCatalogModelId.mockResolvedValue('moonshotai/kimi-k2.6');

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6')
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
  });

  test('checks API support of the key before resolving the catalog id', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(true)]);
    mockedGetCatalogModelId.mockResolvedValue('moonshotai/kimi-k2.6');

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:moonshotai/kimi-k2.6', {
        apiKind: 'messages',
      })
    ).resolves.toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'synthetic/hf:moonshotai/kimi-k2.6' does not support the messages API.",
    });
  });

  test('applies the model policy to the catalog id', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(true)]);
    mockedGetCatalogModelId.mockResolvedValue('moonshotai/kimi-k2.6');

    await expect(
      validateOrganizationAutoTarget(
        organization({ model_deny_list: ['moonshotai/kimi-k2.6'] }),
        'synthetic/hf:moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'moonshotai/kimi-k2.6' is not allowed by the organization's model policy.",
    });
  });

  test('rejects a bespoke target without a catalog id when the key serves catalog ids', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([key(true)]);
    mockedGetCatalogModelId.mockResolvedValue(null);

    await expect(
      validateOrganizationAutoTarget(organization(), 'synthetic/hf:example/finetune')
    ).resolves.toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'synthetic/hf:example/finetune' is unavailable because this organization's synthetic key uses Kilo catalog model IDs and this model has no catalog ID.",
    });
  });
});

describe('validateOrganizationAutoTarget with private provider targets', () => {
  const PRIVATE_MODEL = 'private-a1b2c3d4e5/acme/coder';

  beforeEach(() => {
    mockedGetDirectByokModel.mockImplementation(async (modelId, providers) => {
      const provider = providers?.find(candidate => modelId.startsWith(`${candidate.id}/`));
      return provider
        ? { provider, model: { id: modelId.slice(provider.id.length + 1) } as never }
        : null;
    });
  });

  test("keeps a bespoke target of the organization's private provider", async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([
      { providerId: 'private-a1b2c3d4e5', serveCatalogModels: false, privateProvider: {} as never },
    ]);

    await expect(validateOrganizationAutoTarget(organization(), PRIVATE_MODEL)).resolves.toEqual({
      kind: 'ok',
      modelId: PRIVATE_MODEL,
    });
  });

  test('rejects a target no enabled private provider of the organization serves', async () => {
    mockedGetEnabledByokProviders.mockResolvedValue([]);

    await expect(validateOrganizationAutoTarget(organization(), PRIVATE_MODEL)).resolves.toEqual({
      kind: 'error',
      message: `Organization Auto route target '${PRIVATE_MODEL}' is unavailable because no enabled private provider of this organization serves it.`,
    });
  });
});

describe('preloaded organization auto target validation context', () => {
  test('reuses one preloaded catalog, BYOK, policy, and provider lookup across targets', async () => {
    jest.mocked(getEnhancedOpenRouterModels).mockResolvedValue({
      data: [{ id: 'moonshotai/kimi-k2.6' }, { id: 'openai/gpt-4o' }],
    } as never);
    jest
      .mocked(modelsServedByOrganizationInferenceProviderUserByok)
      .mockResolvedValue(['moonshotai/kimi-k2.6', 'openai/gpt-4o']);
    const org = organization({ provider_allow_list: ['anthropic'] });

    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: org.id,
      targetModelIds: ['moonshotai/kimi-k2.6', 'openai/gpt-4o'],
    });
    const results = await Promise.all([
      validateOrganizationAutoTarget(org, 'moonshotai/kimi-k2.6', { context }),
      validateOrganizationAutoTarget(org, 'openai/gpt-4o', { context }),
    ]);

    expect(results).toEqual([
      { kind: 'ok', modelId: 'moonshotai/kimi-k2.6' },
      { kind: 'ok', modelId: 'openai/gpt-4o' },
    ]);
    expect(getEnhancedOpenRouterModels).toHaveBeenCalledTimes(1);
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledTimes(1);
    expect(mockedPolicyContext).toHaveBeenCalledTimes(1);
    expect(modelsServedByOrganizationInferenceProviderUserByok).toHaveBeenCalledTimes(1);
    expect(getProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(getAllowedDirectByokCatalogModelIds).toHaveBeenCalledTimes(1);
  });

  test('falls back to a memoized lookup for a target absent from the preloaded snapshot', async () => {
    jest.mocked(findCustomRouter).mockResolvedValue({ slug: 'new' } as never);
    const tx = { select: jest.fn() } as never;
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['moonshotai/kimi-k2.6'],
    });

    await expect(
      validateOrganizationAutoTarget(organization(), 'kilo-auto/custom/org/new', {
        read: { tx },
        context,
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'kilo-auto/custom/org/new' });
    await expect(
      validateOrganizationAutoTarget(organization(), 'kilo-auto/custom/org/new', {
        read: { tx },
        context,
      })
    ).resolves.toEqual({ kind: 'ok', modelId: 'kilo-auto/custom/org/new' });
    expect(listCustomRouters).toHaveBeenCalledTimes(1);
    expect(findCustomRouter).toHaveBeenCalledTimes(1);
    expect(findCustomRouter).toHaveBeenCalledWith({ type: 'org', id: 'org-1' }, 'new', tx);
  });

  test('does not answer a variant provider lookup from the preloaded base model', async () => {
    const mockedSlugsForModels = jest.mocked(getProviderSlugsForModels);
    const mockedSlugForModel = jest.mocked(getProviderSlugsForModel);
    mockedSlugsForModels.mockImplementation(async modelIds => {
      const providers = new Map<string, ReadonlySet<string>>();
      for (const modelId of modelIds) {
        providers.set(modelId, new Set(['openai']));
      }
      return providers;
    });
    mockedSlugForModel.mockResolvedValue(new Set(['variant-only']));
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['openai/gpt-4o'],
    });
    const lookup = getOrganizationAutoTargetProviderLookup('org-1', context);

    await expect(lookup('openai/gpt-4o')).resolves.toEqual(new Set(['openai']));
    await expect(lookup('openai/gpt-4o:free')).resolves.toEqual(new Set(['variant-only']));
    expect(mockedSlugForModel).toHaveBeenCalledWith('openai/gpt-4o:free');
  });

  test('provider-only preload skips auto-target catalog, BYOK, router, and policy lookups', async () => {
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['openai/gpt-4o'],
      includeAutoTargetLookups: false,
    });
    const lookup = getOrganizationAutoTargetProviderLookup('org-1', context);

    await expect(lookup('openai/gpt-4o')).resolves.toEqual(new Set(['moonshotai']));
    expect(getEnhancedOpenRouterModels).not.toHaveBeenCalled();
    expect(mockedGetEnabledByokProviders).not.toHaveBeenCalled();
    expect(listCustomRouters).not.toHaveBeenCalled();
    expect(mockedPolicyContext).not.toHaveBeenCalled();
    expect(modelsServedByOrganizationInferenceProviderUserByok).not.toHaveBeenCalled();
    expect(getProviderSlugsForModels).toHaveBeenCalledTimes(1);
  });

  test('provider-only preload does not cache false inference-provider BYOK availability', async () => {
    jest
      .mocked(modelsServedByOrganizationInferenceProviderUserByok)
      .mockResolvedValueOnce(['moonshotai/kimi-k2.6']);
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['moonshotai/kimi-k2.6'],
      includeAutoTargetLookups: false,
    });

    await expect(
      validateOrganizationAutoTarget(
        organization({ provider_allow_list: ['anthropic'] }),
        'moonshotai/kimi-k2.6',
        { context }
      )
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(modelsServedByOrganizationInferenceProviderUserByok).toHaveBeenCalledTimes(1);
  });

  test('re-verifies preloaded BYOK keys against the transaction connection', async () => {
    mockedGetEnabledByokProviders.mockResolvedValueOnce([key(false)]).mockResolvedValueOnce([]);
    const tx = {} as never;
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['synthetic/foo'],
    });

    const result = await validateOrganizationAutoTarget(organization(), 'synthetic/foo', {
      read: { tx },
      context,
    });
    expect(result).toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'synthetic/foo' is unavailable because this organization does not have an enabled BYOK credential for synthetic.",
    });
    expect(mockedGetEnabledByokProviders).toHaveBeenCalledTimes(2);
    expect(mockedGetEnabledByokProviders).toHaveBeenNthCalledWith(2, tx, {
      type: 'organization',
      id: 'org-1',
    });
  });

  test('re-verifies preloaded custom routers against the transaction connection', async () => {
    jest.mocked(listCustomRouters).mockResolvedValueOnce([{ slug: 'old' }] as never);
    const tx = {} as never;
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['moonshotai/kimi-k2.6'],
    });

    await expect(
      validateOrganizationAutoTarget(organization(), 'kilo-auto/custom/org/old', {
        read: { tx },
        context,
      })
    ).resolves.toEqual({
      kind: 'error',
      message:
        "Organization Auto route target 'kilo-auto/custom/org/old' is not a custom router of this organization.",
    });
    expect(listCustomRouters).toHaveBeenCalledTimes(2);
    expect(listCustomRouters).toHaveBeenNthCalledWith(2, [{ type: 'org', id: 'org-1' }], tx);
  });

  test('does not refetch the catalog for an unknown target when the preloaded catalog succeeded', async () => {
    const tx = {} as never;
    const context = await preloadOrganizationAutoTargetValidationContext({
      organizationId: 'org-1',
      targetModelIds: ['moonshotai/kimi-k2.6'],
    });

    await expect(
      validateOrganizationAutoTarget(organization(), 'missing/model', {
        read: { tx },
        context,
      })
    ).resolves.toEqual({
      kind: 'error',
      message: "Organization Auto route target 'missing/model' is unavailable.",
    });
    expect(getEnhancedOpenRouterModels).toHaveBeenCalledTimes(1);
  });
});

describe('validateOrganizationAutoTarget with organization inference provider keys', () => {
  const mockedServedModels = jest.mocked(modelsServedByOrganizationInferenceProviderUserByok);
  const notAllowed = {
    kind: 'error',
    message:
      "Organization Auto route target 'moonshotai/kimi-k2.6' is not allowed by the organization's model policy.",
  };

  beforeEach(() => {
    mockedServedModels.mockReset().mockResolvedValue([]);
  });

  test('accepts a model outside the provider allow-list that an inference provider key serves', async () => {
    mockedServedModels.mockResolvedValue(['moonshotai/kimi-k2.6']);

    await expect(
      validateOrganizationAutoTarget(
        organization({ provider_allow_list: ['anthropic'] }),
        'moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedServedModels).toHaveBeenCalledWith('org-1', ['moonshotai/kimi-k2.6']);
  });

  test('accepts a model outside the provider allow-list that the default policy explicitly grants', async () => {
    mockedPolicyContext.mockResolvedValue(
      policyContext([
        {
          type: 'model_access',
          data: {
            mode: 'selected',
            model_allow_list: ['moonshotai/kimi-k2.6'],
            provider_allow_list: [],
          },
        },
      ])
    );

    await expect(
      validateOrganizationAutoTarget(
        organization({ provider_allow_list: ['anthropic'] }),
        'moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
    expect(mockedPolicyContext).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', subject: { type: 'defaultAccess' } })
    );
  });

  test('evaluates the default policy against the settings being validated', async () => {
    mockedPolicyContext.mockResolvedValue(
      policyContext([{ type: 'model_access', data: { mode: 'all' } }])
    );

    await expect(
      validateOrganizationAutoTarget(
        organization({ provider_allow_list: ['anthropic'] }),
        'moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual(notAllowed);
  });

  test('rejects a model outside the provider allow-list without such a key', async () => {
    await expect(
      validateOrganizationAutoTarget(
        organization({ provider_allow_list: ['anthropic'] }),
        'moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual(notAllowed);
  });

  test('keeps the model deny list for models such a key serves', async () => {
    mockedServedModels.mockResolvedValue(['moonshotai/kimi-k2.6']);

    await expect(
      validateOrganizationAutoTarget(
        organization({
          provider_allow_list: ['anthropic'],
          model_deny_list: ['moonshotai/kimi-k2.6'],
        }),
        'moonshotai/kimi-k2.6'
      )
    ).resolves.toEqual(notAllowed);
    expect(mockedServedModels).not.toHaveBeenCalled();
  });

  describe('with a catalog-mode direct BYOK key serving the model through Z.AI', () => {
    beforeEach(() => {
      jest
        .mocked(getAllowedDirectByokCatalogModelIds)
        .mockImplementation(
          async (_organizationId, policy) =>
            new Set(
              (await isModelAllowedForProviderKey(policy, 'moonshotai/kimi-k2.6', 'z-ai'))
                ? ['moonshotai/kimi-k2.6']
                : []
            )
        );
    });

    test('accepts the model when the provider allow-list names the key provider', async () => {
      await expect(
        validateOrganizationAutoTarget(
          organization({ provider_allow_list: ['anthropic', 'z-ai'] }),
          'moonshotai/kimi-k2.6'
        )
      ).resolves.toEqual({ kind: 'ok', modelId: 'moonshotai/kimi-k2.6' });
      expect(getAllowedDirectByokCatalogModelIds).toHaveBeenCalledWith('org-1', expect.anything());
    });

    test('rejects the model when the provider allow-list does not name the key provider', async () => {
      await expect(
        validateOrganizationAutoTarget(
          organization({ provider_allow_list: ['anthropic'] }),
          'moonshotai/kimi-k2.6'
        )
      ).resolves.toEqual(notAllowed);
    });
  });
});
