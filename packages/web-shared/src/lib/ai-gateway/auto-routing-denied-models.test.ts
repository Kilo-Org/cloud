import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { getCachedRoutingTable } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getModelNonTrainingProviderSlugsIndex,
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import {
  resolveOrganizationDefaultModelPolicy,
  resolveOrganizationMemberModelPolicy,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { ORGANIZATION_BOT_ID } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { getConfiguredUnavailableModelIdSet } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import {
  getModelInferenceUserByokProviders,
  getOrganizationByokProviderIds,
  getStoredByokKeys,
  hasInferenceProviderUserByokForModel,
  type ByokKeyState,
  type StoredByokKeys,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import { isNonTrialEnterpriseOrganization } from '@kilocode/web-shared/lib/organizations/non-trial-enterprise';
import {
  createDirectByokReferenceResolver,
  getDirectByokCatalogModelIds,
  getDirectByokModel,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { gatewaySettingsIneligibleCandidates } from '@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as ByokOnlyProvidersModule from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import {
  candidateModelIdsFromTable,
  collectDataCollectionRequiredAutoRoutingModelIds,
  collectDeniedAutoRoutingModelIds,
  dataCollectionRequiredAutoRoutingCandidates,
  deniedAutoRoutingCandidates,
  deniedAutoRoutingModelIdsForMember,
  policyNeedsCandidateEvaluation,
} from './auto-routing-denied-models';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config', () => {
  const { resolveByokOnlyProviders } = jest.requireActual<typeof ByokOnlyProvidersModule>(
    '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers'
  );
  const { TEST_BYOK_ONLY_PROVIDERS_CONFIG } = jest.requireActual<typeof ByokOnlyProvidersHelper>(
    '@kilocode/web-shared/tests/helpers/byok-only-providers.helper'
  );
  return {
    getByokOnlyProvidersConfig: async () => TEST_BYOK_ONLY_PROVIDERS_CONFIG,
    getByokOnlyProviders: async (modelId: string, isNonTrialEnterprise: boolean) =>
      resolveByokOnlyProviders(TEST_BYOK_ONLY_PROVIDERS_CONFIG, modelId, isNonTrialEnterprise),
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    const getProviderSlugsForModel = jest.fn(async (_modelId: string) => new Set<string>());
    return {
      getModelNonTrainingProviderSlugsIndex: jest.fn(async () => new Map()),
      getProviderSlugsForModel,
      getProviderSlugsForModels: jest.fn(async (ids: readonly string[]) => {
        const entries = await Promise.all(
          ids.map(async id => [id, await getProviderSlugsForModel(id)] as const)
        );
        return new Map(entries);
      }),
    };
  }
);
jest.mock('@kilocode/web-shared/lib/ai-gateway/unavailable-models', () => ({
  getConfiguredUnavailableModelIdSet: jest.fn(async () => new Set()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/byok'),
  getOrganizationByokProviderIds: jest.fn(async () => []),
  getStoredByokKeys: jest.fn(),
  hasInferenceProviderUserByokForModel: jest.fn(async () => false),
  getModelInferenceUserByokProviders: jest.fn(async () => []),
  getModelGatewayUserByokProviders: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'),
  getDirectByokCatalogModelIds: jest.fn(async () => new Set()),
  getDirectByokModel: jest.fn(async () => null),
  supportsCatalogMode: jest.fn(() => false),
  createDirectByokReferenceResolver: jest.fn(() => async (modelId: string) => modelId),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/gateway-settings-candidates', () => ({
  gatewaySettingsIneligibleCandidates: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/organizations/non-trial-enterprise', () => ({
  isNonTrialEnterpriseOrganization: jest.fn(async () => false),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    ...jest.requireActual<object>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    ),
    resolveOrganizationDefaultModelPolicy: jest.fn(),
    resolveOrganizationMemberModelPolicy: jest.fn(),
  })
);

function policy(
  overrides: Partial<EffectiveOrganizationModelPolicy> = {}
): EffectiveOrganizationModelPolicy {
  return {
    requireModelInCurrentSnapshot: false,
    organizationModelDenyList: [],
    memberGrant: { mode: 'unrestricted' },
    policyRevision: 1,
    customLlmGrantee: { organizationId: 'org-1', groupIds: [] },
    ...overrides,
  };
}

describe('policyNeedsCandidateEvaluation', () => {
  it('is false for an unrestricted policy with an inactive baseline deny list', () => {
    expect(
      policyNeedsCandidateEvaluation(policy({ organizationModelDenyList: ['openai/gpt-4o'] }))
    ).toBe(false);
  });

  it('is true when a provider ceiling is set', () => {
    expect(
      policyNeedsCandidateEvaluation(policy({ organizationProviderCeiling: ['anthropic'] }))
    ).toBe(true);
  });

  it('is true for a selected member grant', () => {
    expect(
      policyNeedsCandidateEvaluation(
        policy({
          memberGrant: {
            mode: 'selected',
            includeOrganizationBaseline: false,
            modelAllowList: new Set(['anthropic/claude']),
            providerAllowList: new Set<string>(),
          },
        })
      )
    ).toBe(true);
  });

  it('is true for an organization baseline grant', () => {
    expect(
      policyNeedsCandidateEvaluation(policy({ memberGrant: { mode: 'organization_baseline' } }))
    ).toBe(true);
  });

  it('is true when the current snapshot is required', () => {
    expect(policyNeedsCandidateEvaluation(policy({ requireModelInCurrentSnapshot: true }))).toBe(
      true
    );
  });
});

describe('collectDeniedAutoRoutingModelIds', () => {
  beforeEach(() => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockClear();
  });

  it('returns no denials without loading when the policy cannot deny anything', async () => {
    await expect(collectDeniedAutoRoutingModelIds(policy(), 'efficient')).resolves.toEqual([]);
    expect(getCachedRoutingTable).not.toHaveBeenCalled();
    expect(getModelNonTrainingProviderSlugsIndex).not.toHaveBeenCalled();
  });

  it('prefilters exact catalog variants outside a stale table without overriding the pin', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue({
      routes: {
        'implementation/code_generation': [
          { model: 'openai/gpt-4o:free' },
          { model: 'new/model:free' },
          { model: 'kilo-auto/frontier' },
          { model: 'new/model:free' },
          { model: 'new/model' },
        ],
      },
    } as never);
    jest
      .mocked(getProviderSlugsForModels)
      .mockClear()
      .mockResolvedValueOnce(new Map([['openai/gpt-4o:free', new Set(['openai'])]]));
    jest
      .mocked(getProviderSlugsForModel)
      .mockClear()
      .mockResolvedValue(new Set(['openai']));
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValueOnce(
      nonTrainingIndexOf({
        'new/model:free': [],
        'newer/model': ['provider'],
        'newer/model:free': [],
        'openai/gpt-4o:exacto': ['openai'],
        'kilo-auto/frontier': ['virtual'],
        'private-a1b2c3d4e5/model': ['provider'],
      })
    );
    const baseline = policy({
      memberGrant: { mode: 'organization_baseline' },
      requireModelInCurrentSnapshot: true,
      organizationModelAllowList: new Set(['openai/gpt-4o']),
      organizationModelDenyList: ['openai/gpt-4o', 'unrelated/model'],
    });

    await expect(collectDeniedAutoRoutingModelIds(baseline, 'efficient')).resolves.toEqual([
      'new/model:free',
      'new/model',
      'unrelated/model',
      'newer/model',
      'newer/model:free',
    ]);
    expect(getProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(getProviderSlugsForModels).toHaveBeenCalledWith(
      expect.arrayContaining(['openai/gpt-4o:free'])
    );
    expect(getProviderSlugsForModel).not.toHaveBeenCalled();
  });

  it('prefilters the catalog for an empty pin without a cached table and still checks unknown picks', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue(null);
    jest
      .mocked(getModelNonTrainingProviderSlugsIndex)
      .mockResolvedValueOnce(nonTrainingIndexOf({ 'catalog/model:free': [] }));
    const baseline = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationModelAllowList: new Set(),
      organizationModelDenyList: ['unrelated/model'],
    });
    await expect(collectDeniedAutoRoutingModelIds(baseline, 'frontier')).resolves.toEqual([
      'unrelated/model',
      'catalog/model:free',
      'catalog/model',
    ]);
    await expect(deniedAutoRoutingCandidates(baseline, ['new/model'])).resolves.toEqual([
      'new/model',
    ]);
  });

  it('keeps table and historical exclusions if the catalog lookup fails', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue({
      routes: { 'implementation/code_generation': [{ model: 'table/model:free' }] },
    } as never);
    jest
      .mocked(getModelNonTrainingProviderSlugsIndex)
      .mockRejectedValueOnce(new Error('catalog unavailable'));
    const baseline = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationModelAllowList: new Set(),
      organizationModelDenyList: ['historical/model'],
    });

    await expect(collectDeniedAutoRoutingModelIds(baseline, 'efficient')).resolves.toEqual([
      'table/model:free',
      'historical/model',
    ]);
  });

  it('uses only historical denials outside the table when no pin is stored', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue(null);
    const baseline = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationModelDenyList: ['historical/model'],
    });

    await expect(collectDeniedAutoRoutingModelIds(baseline, 'efficient')).resolves.toEqual([
      'historical/model',
    ]);
    expect(getModelNonTrainingProviderSlugsIndex).not.toHaveBeenCalled();
  });

  it('bounds speculative pin checks without truncating the actual routing table', async () => {
    const table = Array.from({ length: 80 }, (_, i) => `table/model-${i}`);
    jest.mocked(getCachedRoutingTable).mockResolvedValue({
      routes: { 'implementation/code_generation': table.map(model => ({ model })) },
    } as never);
    const catalog = Array.from({ length: 1000 }, (_, i) => `catalog/model-${i}:free`);
    jest
      .mocked(getModelNonTrainingProviderSlugsIndex)
      .mockResolvedValueOnce(new Map(catalog.map(id => [id, new Set<string>()])));
    const getDecision = jest.fn(async () => ({
      allowed: false,
      denialSource: 'organization_model' as const,
    }));
    const denied = await collectDeniedAutoRoutingModelIds(
      policy({
        memberGrant: { mode: 'organization_baseline' },
        organizationModelAllowList: new Set(),
        organizationModelDenyList: ['history/model'],
      }),
      'efficient',
      { getDecision, getDirectByokCatalogModelIds: async () => new Set<string>() }
    );
    expect(denied).toEqual(
      expect.arrayContaining([...table, 'history/model', 'catalog/model-0:free'])
    );
    expect(denied.length).toBeLessThanOrEqual(table.length + 64);
    expect(getDecision).toHaveBeenCalledTimes(denied.length);
  });

  it('prefilters inherited off-table denials without overriding selected model or provider grants', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue(null);
    jest
      .mocked(getProviderSlugsForModel)
      .mockImplementation(async id => new Set([id === 'other/granted' ? 'other' : 'openai']));
    const selected = policy({
      requireModelInCurrentSnapshot: true,
      organizationModelDenyList: ['openai/blocked', 'openai/granted', 'other/granted'],
      memberGrant: {
        mode: 'selected',
        includeOrganizationBaseline: true,
        modelAllowList: new Set(['openai/granted']),
        providerAllowList: new Set(['other']),
      },
    });

    await expect(collectDeniedAutoRoutingModelIds(selected, 'efficient')).resolves.toEqual([
      'openai/blocked',
    ]);
    expect(getModelNonTrainingProviderSlugsIndex).not.toHaveBeenCalled();
  });

  it('checks off-table exclusions for selected grants that inherit the pin', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue(null);
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValueOnce(
      nonTrainingIndexOf({
        'openai/blocked': ['openai'],
        'openai/granted': ['openai'],
        'openai/pinned': ['openai'],
      })
    );
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['openai']));
    const selected = policy({
      requireModelInCurrentSnapshot: true,
      organizationModelAllowList: new Set(['openai/pinned']),
      memberGrant: {
        mode: 'selected',
        includeOrganizationBaseline: true,
        modelAllowList: new Set(['openai/granted']),
        providerAllowList: new Set(),
      },
    });
    await expect(collectDeniedAutoRoutingModelIds(selected, 'efficient')).resolves.toEqual([
      'openai/blocked',
    ]);
  });

  it('denies platform routing-table candidates outside a standalone member grant', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue({
      routes: {
        'implementation/code_generation': [
          { model: 'anthropic/claude-sonnet-4.6' },
          { model: 'openai/gpt-5' },
          { model: 'kilo-auto/balanced' },
        ],
      },
    } as never);

    await expect(
      collectDeniedAutoRoutingModelIds(
        policy({
          organizationModelAllowList: new Set(),
          memberGrant: {
            mode: 'selected',
            includeOrganizationBaseline: false,
            modelAllowList: new Set(['anthropic/claude-sonnet-4.6']),
            providerAllowList: new Set<string>(),
          },
        }),
        'efficient'
      )
    ).resolves.toEqual(['openai/gpt-5']);
    expect(getModelNonTrainingProviderSlugsIndex).not.toHaveBeenCalled();
  });

  it('ignores the organization deny list for an unrestricted grant without loading candidates', async () => {
    jest.mocked(getCachedRoutingTable).mockClear();
    await expect(
      collectDeniedAutoRoutingModelIds(
        policy({ organizationModelDenyList: ['openai/gpt-4o'] }),
        'efficient'
      )
    ).resolves.toEqual([]);
    expect(getCachedRoutingTable).not.toHaveBeenCalled();
  });

  describe('with an organization provider allowlist', () => {
    const providerCeilingPolicy = policy({
      memberGrant: { mode: 'organization_baseline' },
      organizationProviderCeiling: ['anthropic'],
    });

    beforeEach(() => {
      // A non-trial enterprise may route Claude to Anthropic on Kilo's accounts.
      jest.mocked(isNonTrialEnterpriseOrganization).mockResolvedValue(true);
      jest.mocked(getCachedRoutingTable).mockReset();
      jest.mocked(getCachedRoutingTable).mockImplementation(
        async router =>
          (router === 'frontier'
            ? { routes: { 'implementation/code_generation': [{ model: 'openai/gpt-5' }] } }
            : {
                routes: { 'implementation/code_generation': [{ model: 'anthropic/claude' }] },
              }) as never
      );
      jest
        .mocked(getProviderSlugsForModel)
        .mockImplementation(async modelId =>
          modelId.startsWith('openai/') ? new Set(['openai']) : new Set(['anthropic'])
        );
    });

    it('denies a frontier table model blocked by the provider allowlist and absent from the efficient table', async () => {
      await expect(
        collectDeniedAutoRoutingModelIds(providerCeilingPolicy, 'frontier')
      ).resolves.toEqual(['openai/gpt-5']);
      expect(getCachedRoutingTable).toHaveBeenCalledWith('frontier');
      expect(getCachedRoutingTable).not.toHaveBeenCalledWith('efficient');
    });

    it('uses the efficient platform table instead of the frontier table', async () => {
      await expect(
        collectDeniedAutoRoutingModelIds(providerCeilingPolicy, 'efficient')
      ).resolves.toEqual([]);
      expect(getCachedRoutingTable).toHaveBeenCalledWith('efficient');
    });
  });
});

describe('deniedAutoRoutingCandidates with organization inference provider keys', () => {
  // Catalog-mode keys serving Kimi through Moonshot AI and GLM through Z.AI.
  const catalogServingProviders = [
    ['moonshotai/kimi-k2.6', 'moonshotai'],
    ['z-ai/glm-5.2', 'z-ai'],
  ] as const;

  beforeEach(() => {
    // A non-trial enterprise may route Claude to Anthropic on Kilo's accounts.
    jest.mocked(isNonTrialEnterpriseOrganization).mockResolvedValue(true);
    jest.mocked(getOrganizationByokProviderIds).mockClear().mockResolvedValue(['openai']);
    jest
      .mocked(getDirectByokCatalogModelIds)
      .mockClear()
      .mockImplementation(async (_owner, isServingAllowed) => {
        const served = new Set<string>();
        for (const [modelId, providerId] of catalogServingProviders) {
          if (await isServingAllowed?.(modelId, { kind: 'provider', providerSlug: providerId })) {
            served.add(modelId);
          }
        }
        return served;
      });
    jest
      .mocked(hasInferenceProviderUserByokForModel)
      .mockClear()
      .mockImplementation(async modelId => modelId !== 'deepseek/deepseek-v4');
    jest
      .mocked(getProviderSlugsForModel)
      .mockImplementation(async modelId =>
        modelId.startsWith('anthropic/') ? new Set(['anthropic']) : new Set(['other'])
      );
  });

  afterEach(() => {
    jest.mocked(getOrganizationByokProviderIds).mockResolvedValue([]);
    jest.mocked(getDirectByokCatalogModelIds).mockReset().mockResolvedValue(new Set());
    jest.mocked(hasInferenceProviderUserByokForModel).mockResolvedValue(false);
  });

  it('does not look up keys to override a baseline model block, even with an empty allow list', async () => {
    const candidates = ['moonshotai/kimi-k2.6', 'z-ai/glm-5.2', 'openai/gpt-5'];
    await expect(
      deniedAutoRoutingCandidates(
        policy({
          memberGrant: { mode: 'organization_baseline' },
          organizationModelAllowList: new Set(),
        }),
        candidates
      )
    ).resolves.toEqual(candidates);
    expect(getDirectByokCatalogModelIds).not.toHaveBeenCalled();
    expect(getOrganizationByokProviderIds).not.toHaveBeenCalled();
  });

  it('keeps baseline model blocks when other candidates need provider-specific BYOK checks', async () => {
    const allowed = 'z-ai/glm-5.2';
    const blocked = 'moonshotai/kimi-k2.6';
    jest.mocked(getDirectByokCatalogModelIds).mockResolvedValue(new Set([allowed, blocked]));
    jest.mocked(hasInferenceProviderUserByokForModel).mockResolvedValue(false);
    await expect(
      deniedAutoRoutingCandidates(
        policy({
          memberGrant: { mode: 'organization_baseline' },
          organizationModelAllowList: new Set([allowed]),
          organizationModelDenyList: [allowed],
          organizationProviderCeiling: ['z-ai'],
        }),
        [allowed, blocked]
      )
    ).resolves.toEqual([blocked]);
    expect(hasInferenceProviderUserByokForModel).toHaveBeenCalledTimes(1);
    expect(hasInferenceProviderUserByokForModel).toHaveBeenCalledWith(allowed, ['openai']);
  });

  it('honors the model list but not the provider ceiling for a private catalog key', async () => {
    jest.mocked(hasInferenceProviderUserByokForModel).mockResolvedValue(false);
    const served = 'openai/gpt-5';
    jest
      .mocked(getDirectByokCatalogModelIds)
      .mockImplementation(async (_owner, check) =>
        (await check?.(served, { kind: 'private-provider' }))
          ? new Set([served])
          : new Set<string>()
      );
    await expect(
      deniedAutoRoutingCandidates(
        policy({
          memberGrant: { mode: 'organization_baseline' },
          organizationModelAllowList: new Set([served]),
          organizationModelDenyList: [served],
          organizationProviderCeiling: [],
        }),
        [served, 'openai/o3']
      )
    ).resolves.toEqual(['openai/o3']);
  });

  it('admits models outside the provider allow-list that an inference provider key serves', async () => {
    const denied = await deniedAutoRoutingCandidates(
      policy({
        memberGrant: { mode: 'organization_baseline' },
        organizationProviderCeiling: ['anthropic'],
        organizationModelDenyList: ['openai/o3'],
      }),
      ['anthropic/claude', 'openai/gpt-5', 'openai/o3', 'deepseek/deepseek-v4']
    );

    expect(denied.sort()).toEqual(['deepseek/deepseek-v4', 'openai/o3']);
    expect(jest.mocked(getOrganizationByokProviderIds).mock.calls).toEqual([[readDb, 'org-1']]);
    expect(getDirectByokCatalogModelIds).toHaveBeenCalledWith(
      { type: 'organization', id: 'org-1' },
      expect.any(Function)
    );
    expect(
      jest
        .mocked(hasInferenceProviderUserByokForModel)
        .mock.calls.map(([id]) => id)
        .sort()
    ).toEqual(['deepseek/deepseek-v4', 'openai/gpt-5']);
  });

  it('keeps denying models outside the member grant', async () => {
    const denied = await deniedAutoRoutingCandidates(
      policy({
        memberGrant: {
          mode: 'selected',
          includeOrganizationBaseline: false,
          modelAllowList: new Set(['anthropic/claude']),
          providerAllowList: new Set<string>(),
        },
        organizationProviderCeiling: ['anthropic'],
      }),
      ['anthropic/claude', 'openai/gpt-5']
    );

    expect(denied).toEqual(['openai/gpt-5']);
    expect(getOrganizationByokProviderIds).not.toHaveBeenCalled();
  });

  it('admits a catalog model only when the provider allow-list names its key provider', async () => {
    jest.mocked(hasInferenceProviderUserByokForModel).mockResolvedValue(false);

    const denied = await deniedAutoRoutingCandidates(
      policy({
        memberGrant: { mode: 'organization_baseline' },
        organizationProviderCeiling: ['anthropic', 'z-ai'],
      }),
      ['moonshotai/kimi-k2.6', 'z-ai/glm-5.2']
    );

    expect(denied).toEqual(['moonshotai/kimi-k2.6']);
  });

  it.each([false, true])(
    'admits a catalog model via a selected provider grant (include baseline: %s)',
    async includeOrganizationBaseline => {
      const denied = await deniedAutoRoutingCandidates(
        policy({
          organizationModelAllowList: new Set(),
          memberGrant: {
            mode: 'selected',
            includeOrganizationBaseline,
            modelAllowList: new Set<string>(),
            providerAllowList: new Set(['z-ai']),
          },
        }),
        ['moonshotai/kimi-k2.6', 'z-ai/glm-5.2']
      );

      expect(denied).toEqual(['moonshotai/kimi-k2.6']);
      expect(hasInferenceProviderUserByokForModel).not.toHaveBeenCalled();
    }
  );
});

describe('deniedAutoRoutingCandidates with providers Kilo does not route to', () => {
  const GPT = 'openai/gpt-5';
  const CLAUDE = 'anthropic/claude-sonnet-4.6';
  const ceilingPolicy = (organizationProviderCeiling: string[]) =>
    policy({ memberGrant: { mode: 'organization_baseline' }, organizationProviderCeiling });

  function useOrganizationKeys(...providerIds: string[]) {
    jest.mocked(getStoredByokKeys as unknown as () => Promise<StoredByokKeys>).mockResolvedValue({
      keys: providerIds.map(
        providerId => ({ providerId, serveCatalogModels: false, isEnabled: true }) as ByokKeyState
      ),
      decrypt: async () => Promise.reject(new Error('not used')),
    });
  }

  beforeEach(() => {
    jest.mocked(isNonTrialEnterpriseOrganization).mockReset().mockResolvedValue(false);
    jest.mocked(getOrganizationByokProviderIds).mockResolvedValue([]);
    jest.mocked(hasInferenceProviderUserByokForModel).mockReset().mockResolvedValue(false);
    jest.mocked(getStoredByokKeys).mockReset();
    useOrganizationKeys();
    jest
      .mocked(getModelInferenceUserByokProviders)
      .mockImplementation(async modelId =>
        modelId === GPT ? ['openai', 'bedrock'] : ['anthropic', 'bedrock']
      );
    jest
      .mocked(getProviderSlugsForModel)
      .mockImplementation(async modelId =>
        modelId === GPT
          ? new Set(['openai', 'azure', 'amazon-bedrock'])
          : new Set(['anthropic', 'amazon-bedrock', 'google-vertex'])
      );
  });

  afterEach(() => {
    jest.mocked(isNonTrialEnterpriseOrganization).mockReset().mockResolvedValue(false);
    jest.mocked(hasInferenceProviderUserByokForModel).mockReset().mockResolvedValue(false);
    jest.mocked(getModelInferenceUserByokProviders).mockReset().mockResolvedValue([]);
    jest.mocked(getStoredByokKeys).mockReset();
  });

  it('denies an OpenAI model that the provider allow-list admits only through Amazon Bedrock', async () => {
    jest.mocked(isNonTrialEnterpriseOrganization).mockResolvedValue(true);

    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['amazon-bedrock']), [GPT])
    ).resolves.toEqual([GPT]);
    // Amazon Bedrock never serves OpenAI models on Kilo's accounts, whatever the plan.
    expect(isNonTrialEnterpriseOrganization).not.toHaveBeenCalled();
  });

  it('admits that model when the organization’s own Amazon Bedrock key serves it', async () => {
    useOrganizationKeys('bedrock');

    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['amazon-bedrock']), [GPT])
    ).resolves.toEqual([]);
    expect(jest.mocked(getStoredByokKeys).mock.calls).toEqual([
      [readDb, { type: 'organization', id: 'org-1' }],
    ]);
  });

  it('keeps denying it when the organization’s key is for a provider the allow-list excludes', async () => {
    useOrganizationKeys('openai');

    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['amazon-bedrock']), [GPT])
    ).resolves.toEqual([GPT]);
  });

  it('admits Claude allowed only through Anthropic when the organization’s Anthropic key serves it', async () => {
    useOrganizationKeys('anthropic');

    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['anthropic']), [CLAUDE])
    ).resolves.toEqual([]);
  });

  it('admits an OpenAI model that another allowed provider serves', async () => {
    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['amazon-bedrock', 'azure']), [GPT])
    ).resolves.toEqual([]);
    expect(isNonTrialEnterpriseOrganization).not.toHaveBeenCalled();
  });

  it('denies Claude allowed only through Anthropic for an organization that is not a non-trial enterprise', async () => {
    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['anthropic']), [CLAUDE, GPT])
    ).resolves.toEqual([CLAUDE, GPT]);
    expect(jest.mocked(isNonTrialEnterpriseOrganization).mock.calls).toEqual([['org-1', readDb]]);
  });

  it('admits Claude allowed only through Anthropic for a non-trial enterprise', async () => {
    jest.mocked(isNonTrialEnterpriseOrganization).mockResolvedValue(true);

    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['anthropic']), [CLAUDE])
    ).resolves.toEqual([]);
  });

  it('does not read the enterprise status when another allowed provider serves Claude', async () => {
    await expect(
      deniedAutoRoutingCandidates(ceilingPolicy(['anthropic', 'google-vertex']), [CLAUDE])
    ).resolves.toEqual([]);
    expect(isNonTrialEnterpriseOrganization).not.toHaveBeenCalled();
  });
});

function nonTrainingIndexOf(entries: Record<string, string[]>): Map<string, ReadonlySet<string>> {
  return new Map(Object.entries(entries).map(([modelId, slugs]) => [modelId, new Set(slugs)]));
}

describe('collectDataCollectionRequiredAutoRoutingModelIds', () => {
  beforeEach(() => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(new Map());
    jest.mocked(getConfiguredUnavailableModelIdSet).mockResolvedValue(new Set());
    jest.mocked(getDirectByokCatalogModelIds).mockResolvedValue(new Set());
    jest.mocked(getStoredByokKeys).mockResolvedValue({
      keys: [],
      decrypt: jest.fn(),
    } as unknown as StoredByokKeys);
  });

  it('returns routing candidates that cannot be served without data collection', async () => {
    jest.mocked(getCachedRoutingTable).mockResolvedValue({
      routes: {
        'implementation/code_generation': [
          { model: 'meta/muse-spark-1.3-contributor' },
          { model: 'meta/muse-spark-1.3' },
          { model: 'provider/free-model:free' },
          { model: 'kilo-auto/balanced' },
        ],
      },
    } as never);
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'meta/muse-spark-1.3-contributor': [],
        'meta/muse-spark-1.3': ['meta'],
        'unrelated/model': [],
      })
    );

    await expect(collectDataCollectionRequiredAutoRoutingModelIds('efficient')).resolves.toEqual([
      'meta/muse-spark-1.3-contributor',
      'provider/free-model:free',
    ]);
  });

  it('uses frontier candidates for privacy denials rather than the efficient table', async () => {
    jest.mocked(getCachedRoutingTable).mockReset();
    jest.mocked(getCachedRoutingTable).mockImplementation(
      async router =>
        (router === 'frontier'
          ? {
              routes: {
                'implementation/code_generation': [
                  { model: 'frontier/private-model' },
                  { model: 'frontier/ordinary-model' },
                ],
              },
            }
          : {
              routes: { 'implementation/code_generation': [{ model: 'efficient/private-model' }] },
            }) as never
    );
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'frontier/private-model': [],
        'efficient/private-model': [],
      })
    );

    await expect(collectDataCollectionRequiredAutoRoutingModelIds('frontier')).resolves.toEqual([
      'frontier/private-model',
    ]);
    expect(getCachedRoutingTable).toHaveBeenCalledWith('frontier');
    expect(getCachedRoutingTable).not.toHaveBeenCalledWith('efficient');
  });

  it('also denies custom LLMs that do not train on prompts under zero data retention', async () => {
    const customModel = 'acme/zdr-custom-model';
    await insertCustomLlmForTest(
      customModel,
      customLlmDefinition({
        pricing: [
          {
            start_context_length: 0,
            input: 1,
            output: 2,
          },
        ],
        may_train_on_prompts: false,
      })
    );
    try {
      jest.mocked(getCachedRoutingTable).mockResolvedValue({
        routes: {
          'implementation/code_generation': [{ model: customModel }, { model: 'openai/gpt-4o' }],
        },
      } as never);
      jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(new Map());

      await expect(collectDataCollectionRequiredAutoRoutingModelIds('efficient')).resolves.toEqual(
        []
      );
      await expect(
        collectDataCollectionRequiredAutoRoutingModelIds('efficient', { zdr: true })
      ).resolves.toEqual([customModel]);
    } finally {
      await deleteCustomLlmForTest(customModel);
    }
  });

  it('keeps non-training providers eligible under zdr: true rather than excluding them by worst-case snapshot retention', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'vendor/mixed-zdr': ['deepinfra'],
        'vendor/all-training': [],
      })
    );

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed-zdr', 'vendor/all-training'], {
        zdr: true,
      })
    ).resolves.toEqual(['vendor/all-training']);
  });

  it('denies a model when provider_allow_list and non-training providers do not intersect', async () => {
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['novita', 'fireworks']));
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'vendor/mixed': ['fireworks'],
      })
    );
    const restrictedPolicy = policy({
      organizationProviderCeiling: ['novita'],
      memberGrant: { mode: 'organization_baseline' },
    });

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed'], { policy: restrictedPolicy })
    ).resolves.toEqual(['vendor/mixed']);
  });

  it('denies a model when request provider.only or ignore leaves no non-training provider', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'vendor/mixed': ['fireworks'],
      })
    );

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed'], {
        requestProvider: { only: ['novita'] },
      })
    ).resolves.toEqual(['vendor/mixed']);
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed'], {
        requestProvider: { ignore: ['fireworks'] },
      })
    ).resolves.toEqual(['vendor/mixed']);
    // Endpoint-specific ignore leaves the provider's other endpoints eligible.
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed'], {
        requestProvider: { ignore: ['fireworks/turbo'] },
      })
    ).resolves.toEqual([]);
    // An empty only list imposes no restriction.
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/mixed'], {
        requestProvider: { only: [] },
      })
    ).resolves.toEqual([]);
  });

  it('matches Vercel provider spellings in request provider.only and provider.ignore against OpenRouter snapshot slugs', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'vendor/together-only': ['together'],
      })
    );

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/together-only'], {
        requestProvider: { only: ['togetherai'] },
      })
    ).resolves.toEqual([]);
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/together-only'], {
        requestProvider: { ignore: ['togetherai'] },
      })
    ).resolves.toEqual(['vendor/together-only']);
  });

  it('denies a model when byok_only_providers removes the only non-training provider on Kilo routes unless an org Vercel BYOK key serves it', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'openai/gpt-5': ['amazon-bedrock'],
      })
    );
    const orgPolicy = policy({
      memberGrant: { mode: 'organization_baseline' },
    });

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['openai/gpt-5'], { policy: orgPolicy })
    ).resolves.toEqual(['openai/gpt-5']);

    // A direct-BYOK catalog key never rescues a privacy-filtered model (it strips `provider`).
    jest.mocked(getStoredByokKeys).mockResolvedValue({
      keys: [
        { providerId: 'synthetic', isEnabled: true, serveCatalogModels: true } as ByokKeyState,
      ],
      decrypt: jest.fn(),
    } as unknown as StoredByokKeys);
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['openai/gpt-5'], {
        policy: orgPolicy,
        zdr: true,
      })
    ).resolves.toEqual(['openai/gpt-5']);

    // An org Vercel inference-provider BYOK key for Bedrock preserves `data_collection`/`zdr`.
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValueOnce(['bedrock']);
    jest.mocked(getStoredByokKeys).mockResolvedValue({
      keys: [{ providerId: 'bedrock', isEnabled: true } as ByokKeyState],
      decrypt: jest.fn(),
    } as unknown as StoredByokKeys);
    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['openai/gpt-5'], {
        policy: orgPolicy,
        apiKind: 'chat_completions',
      })
    ).resolves.toEqual([]);
  });

  it('keeps a candidate when request provider.only excludes managed providers but an org Vercel BYOK key serves a non-training provider', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'vendor/fireworks-only': ['fireworks'],
      })
    );
    jest.mocked(getModelInferenceUserByokProviders).mockResolvedValueOnce(['fireworks']);
    jest.mocked(getStoredByokKeys).mockResolvedValue({
      keys: [{ providerId: 'fireworks', isEnabled: true } as ByokKeyState],
      decrypt: jest.fn(),
    } as unknown as StoredByokKeys);
    const orgPolicy = policy({ memberGrant: { mode: 'organization_baseline' } });

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['vendor/fireworks-only'], {
        policy: orgPolicy,
        requestProvider: { only: ['anthropic'] },
        apiKind: 'chat_completions',
      })
    ).resolves.toEqual([]);
  });

  it('never rescues a model with zero non-training managed providers via direct BYOK', async () => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'minimax/minimax-m4': [],
      })
    );
    jest.mocked(getDirectByokCatalogModelIds).mockResolvedValue(new Set(['minimax/minimax-m4']));
    const orgPolicy = policy({ memberGrant: { mode: 'organization_baseline' } });

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['minimax/minimax-m4'], {
        policy: orgPolicy,
        apiKind: 'messages',
      })
    ).resolves.toEqual(['minimax/minimax-m4']);
  });

  it('does not falsely deny virtual-provider models when provider_allow_list or request only is set', async () => {
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['virtual']));
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'openrouter/auto': ['virtual'],
      })
    );
    const restrictedPolicy = policy({
      organizationProviderCeiling: ['anthropic'],
      memberGrant: { mode: 'organization_baseline' },
    });

    await expect(
      dataCollectionRequiredAutoRoutingCandidates(['openrouter/auto'], {
        policy: restrictedPolicy,
        requestProvider: { only: ['anthropic'] },
      })
    ).resolves.toEqual([]);
  });
});

describe('deniedAutoRoutingModelIdsForMember', () => {
  const member = { userId: 'user-1', organizationId: '22222222-2222-4222-8222-222222222222' };

  beforeEach(() => {
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(new Map());
    jest.mocked(getConfiguredUnavailableModelIdSet).mockResolvedValue(new Set());
    jest.mocked(getDirectByokModel).mockResolvedValue(null);
    jest.mocked(supportsCatalogMode).mockReturnValue(false);
    jest.mocked(createDirectByokReferenceResolver).mockReturnValue(async modelId => modelId);
    jest.mocked(getStoredByokKeys).mockClear();
  });

  it('falls back to normalized baseline denials for uninitialized organizations, returning only exact candidates', async () => {
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(
      policy({
        memberGrant: { mode: 'organization_baseline' },
        organizationModelDenyList: ['openai/gpt-4o', 'unrelated/model'],
      })
    );
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['openai/gpt-4o:free', 'anthropic/claude'],
      })
    ).resolves.toEqual(['openai/gpt-4o:free']);
  });

  it('denies candidates outside the member group policy grant', async () => {
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(
      policy({
        memberGrant: {
          mode: 'selected',
          includeOrganizationBaseline: false,
          modelAllowList: new Set(['anthropic/claude-sonnet-4.6']),
          providerAllowList: new Set<string>(),
        },
      })
    );
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['anthropic/claude-sonnet-4.6', 'openai/gpt-5', 'kilo-auto/frontier'],
      })
    ).resolves.toEqual(['openai/gpt-5']);
    const { fromDb, ...policyParams } =
      jest.mocked(resolveOrganizationMemberModelPolicy).mock.lastCall?.[0] ?? {};
    expect(policyParams).toEqual({
      organizationId: member.organizationId,
      kiloUserId: member.userId,
    });
    expect(fromDb).toBe(readDb);
  });

  it('denies data-collection-required candidates when the organization denies data collection', async () => {
    jest
      .mocked(resolveOrganizationMemberModelPolicy)
      .mockResolvedValue(policy({ dataCollection: 'deny' }));
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(
      nonTrainingIndexOf({
        'meta/muse-spark-1.3-contributor': [],
      })
    );
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: [
          'meta/muse-spark-1.3-contributor',
          'provider/free-model:free',
          'anthropic/claude',
        ],
      })
    ).resolves.toEqual(['meta/muse-spark-1.3-contributor', 'provider/free-model:free']);
  });

  it('keeps data-collection-required candidates when the organization allows data collection', async () => {
    jest
      .mocked(resolveOrganizationMemberModelPolicy)
      .mockResolvedValue(policy({ dataCollection: 'allow' }));
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockClear();
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['meta/muse-spark-1.3-contributor', 'provider/free-model:free'],
      })
    ).resolves.toEqual([]);
    expect(getModelNonTrainingProviderSlugsIndex).not.toHaveBeenCalled();
  });

  it('denies operator-configured unavailable models', async () => {
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(policy());
    jest
      .mocked(getConfiguredUnavailableModelIdSet)
      .mockResolvedValue(new Set(['inception/mercury-3']));
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['inception/mercury-3', 'anthropic/claude'],
      })
    ).resolves.toEqual(['inception/mercury-3']);
  });

  it.each(['unavailability', 'model policy'])(
    'resolves catalog-mode bespoke BYOK targets before checking %s',
    async check => {
      jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(
        check === 'model policy'
          ? policy({
              memberGrant: { mode: 'organization_baseline' },
              organizationModelAllowList: new Set(['anthropic/claude']),
            })
          : policy()
      );
      jest
        .mocked(getConfiguredUnavailableModelIdSet)
        .mockResolvedValue(new Set(check === 'unavailability' ? ['minimax/minimax-m4'] : []));
      const provider = { id: 'synthetic' };
      jest
        .mocked(getDirectByokModel)
        .mockImplementation(async modelId =>
          modelId === 'synthetic/minimax-m4' ? ({ provider } as never) : null
        );
      jest.mocked(supportsCatalogMode).mockImplementation(p => p === (provider as never));
      const storedKey = {
        providerId: 'synthetic',
        isEnabled: true,
        serveCatalogModels: true,
      } as ByokKeyState;
      jest.mocked(getStoredByokKeys).mockResolvedValue({
        keys: [storedKey],
        decrypt: jest.fn(),
      } as unknown as StoredByokKeys);
      jest
        .mocked(createDirectByokReferenceResolver)
        .mockReturnValue(async modelId =>
          modelId === 'synthetic/minimax-m4' ? 'minimax/minimax-m4' : modelId
        );

      await expect(
        deniedAutoRoutingModelIdsForMember({
          ...member,
          modelIds: ['synthetic/minimax-m4', 'anthropic/claude'],
        })
      ).resolves.toEqual(['synthetic/minimax-m4']);
      const byokCalls = jest.mocked(getStoredByokKeys).mock.calls;
      expect(byokCalls.length).toBe(1);
      expect(byokCalls[0]?.[0]).toBe(readDb);
      expect(byokCalls[0]?.[1]).toEqual({ type: 'organization', id: member.organizationId });
      expect(createDirectByokReferenceResolver).toHaveBeenCalledWith([
        expect.objectContaining({ providerId: 'synthetic', serveCatalogModels: true }),
      ]);
    }
  );
});

describe('deniedAutoRoutingModelIdsForMember with organization gateway settings', () => {
  const regionDenied = ['openai/gpt-5'];
  const modelIds = ['anthropic/claude', 'openai/gpt-5', 'kilo-auto/frontier'];

  async function setUp({ settings, teams = false }: { settings: object; teams?: boolean }) {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `inference-region-${user.id}`,
      user.id,
      0,
      settings,
      teams
    );
    return { userId: user.id, organizationId: organization.id };
  }

  beforeEach(() => {
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(policy());
    jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValue(new Map());
    jest.mocked(getConfiguredUnavailableModelIdSet).mockResolvedValue(new Set());
    jest.mocked(getDirectByokModel).mockReset().mockResolvedValue(null);
    jest.mocked(supportsCatalogMode).mockReset().mockReturnValue(false);
    jest
      .mocked(createDirectByokReferenceResolver)
      .mockReset()
      .mockReturnValue(async modelId => modelId);
    jest.mocked(getStoredByokKeys).mockReset();
    jest.mocked(isNonTrialEnterpriseOrganization).mockClear();
    jest.mocked(gatewaySettingsIneligibleCandidates).mockReset();
    jest
      .mocked(gatewaySettingsIneligibleCandidates)
      .mockImplementation(async (_routing, candidateIds) =>
        candidateIds.filter(id => regionDenied.includes(id))
      );
  });

  function lastRouting() {
    const routing = jest.mocked(gatewaySettingsIneligibleCandidates).mock.lastCall?.[0];
    if (!routing) throw new Error('the region check did not run');
    return routing;
  }

  it('denies candidates outside the region of an enterprise organization', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    const memberPolicy = policy({ policyRevision: 7 });
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(memberPolicy);

    await expect(deniedAutoRoutingModelIdsForMember({ ...member, modelIds })).resolves.toEqual(
      regionDenied
    );
    expect(gatewaySettingsIneligibleCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'eu' }),
      ['anthropic/claude', 'openai/gpt-5']
    );
    expect(lastRouting().policy).toBe(memberPolicy);
    expect(lastRouting().caller).toEqual({
      userId: member.userId,
      organizationId: member.organizationId,
    });
  });

  it('denies preview candidates outside the region for the previewed API', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    await expect(
      deniedAutoRoutingModelIdsForMember({ ...member, modelIds, apiKind: 'chat_completions' })
    ).resolves.toEqual(regionDenied);
    expect(lastRouting()).toMatchObject({ region: 'eu', apiKind: 'chat_completions' });
  });

  it('combines initialized model access with privacy and region denials', async () => {
    const member = await setUp({ settings: { data_region: 'eu', data_collection: 'deny' } });
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(
      policy({
        memberGrant: { mode: 'organization_baseline' },
        organizationModelAllowList: new Set([
          'anthropic/claude',
          'openai/gpt-5',
          'vendor/training',
        ]),
        organizationModelDenyList: ['anthropic/claude'],
        dataCollection: 'deny',
      })
    );
    jest
      .mocked(getModelNonTrainingProviderSlugsIndex)
      .mockResolvedValue(nonTrainingIndexOf({ 'vendor/training': [] }));
    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: [...modelIds, 'new/model', 'vendor/training'],
      })
    ).resolves.toEqual(['openai/gpt-5', 'new/model', 'vendor/training']);
  });

  it('forwards organization bot identity to gateway settings checks', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    jest.mocked(resolveOrganizationDefaultModelPolicy).mockResolvedValue(policy());

    await deniedAutoRoutingModelIdsForMember({ ...member, organizationBot: true, modelIds });

    const defaultPolicyParams = jest.mocked(resolveOrganizationDefaultModelPolicy).mock
      .lastCall?.[0];
    expect(defaultPolicyParams?.organizationId).toBe(member.organizationId);
    expect(defaultPolicyParams?.fromDb).toBe(readDb);
    expect(lastRouting().caller).toEqual({
      userId: member.userId,
      organizationId: member.organizationId,
      botId: ORGANIZATION_BOT_ID,
    });
  });

  it('routes the candidates under the member’s policy and the organization’s settings, with no request', async () => {
    const settings = { data_region: 'eu', data_collection: 'deny' } as const;
    const member = await setUp({ settings });
    jest
      .mocked(resolveOrganizationMemberModelPolicy)
      .mockResolvedValue(policy({ dataCollection: 'deny' }));

    await deniedAutoRoutingModelIdsForMember({ ...member, modelIds });

    expect(lastRouting()).toMatchObject({
      region: 'eu',
      // The CLI names its candidates before the request exists.
      apiKind: null,
      requestProvider: undefined,
      settings,
      effectivePrivacy: getEffectiveProviderPrivacy(undefined, 'deny'),
    });
  });

  it('reads the member’s organization keys once, and only when the region check asks', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    const stored = { keys: [], decrypt: jest.fn() } as unknown as StoredByokKeys;
    jest
      .mocked(getStoredByokKeys as unknown as () => Promise<StoredByokKeys>)
      .mockResolvedValue(stored);

    await deniedAutoRoutingModelIdsForMember({ ...member, modelIds });
    const { loadStoredByokKeys } = lastRouting();

    expect(getStoredByokKeys).not.toHaveBeenCalled();
    expect(await loadStoredByokKeys?.()).toBe(stored);
    expect(await loadStoredByokKeys?.()).toBe(stored);
    expect(jest.mocked(getStoredByokKeys).mock.calls).toEqual([
      [readDb, { type: 'organization', id: member.organizationId }],
    ]);
  });

  it('checks the non-trial enterprise status once, only when the region check asks', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    jest.mocked(isNonTrialEnterpriseOrganization).mockResolvedValue(true);

    await deniedAutoRoutingModelIdsForMember({ ...member, modelIds });
    const { isNonTrialEnterprise } = lastRouting();

    expect(isNonTrialEnterpriseOrganization).not.toHaveBeenCalled();
    await expect(isNonTrialEnterprise()).resolves.toBe(true);
    await expect(isNonTrialEnterprise()).resolves.toBe(true);
    expect(jest.mocked(isNonTrialEnterpriseOrganization).mock.calls).toEqual([
      [member.organizationId, readDb],
    ]);
  });

  it('does not region-deny a latest alias, whose pin is in the region and live target is not', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    jest
      .mocked(gatewaySettingsIneligibleCandidates)
      .mockImplementation(async (_routing, candidateIds) =>
        candidateIds.filter(id => id !== 'vendor/pin')
      );

    await expect(
      deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['~vendor/latest', 'vendor/pin', 'vendor/live'],
      })
    ).resolves.toEqual(['vendor/live']);
    expect(gatewaySettingsIneligibleCandidates).toHaveBeenCalledWith(expect.anything(), [
      'vendor/pin',
      'vendor/live',
    ]);
  });

  it('merges region denials with the group policy denials without duplicates', async () => {
    const member = await setUp({ settings: { data_region: 'eu' } });
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(
      policy({
        memberGrant: {
          mode: 'selected',
          includeOrganizationBaseline: false,
          modelAllowList: new Set(['anthropic/claude']),
          providerAllowList: new Set<string>(),
        },
      })
    );

    await expect(deniedAutoRoutingModelIdsForMember({ ...member, modelIds })).resolves.toEqual(
      regionDenied
    );
  });

  describe('with OpenRouter off and no region', () => {
    it('denies the candidates Kilo’s route cannot serve, with no region', async () => {
      const member = await setUp({ settings: { disable_openrouter: true } });

      await expect(deniedAutoRoutingModelIdsForMember({ ...member, modelIds })).resolves.toEqual(
        regionDenied
      );
      expect(gatewaySettingsIneligibleCandidates).toHaveBeenCalledWith(
        expect.objectContaining({ region: null, apiKind: null }),
        ['anthropic/claude', 'openai/gpt-5']
      );
      expect(lastRouting().caller).toEqual({
        userId: member.userId,
        organizationId: member.organizationId,
      });
    });

    it('reads the organization’s keys once, on demand, as for a region', async () => {
      const member = await setUp({ settings: { disable_openrouter: true } });
      const storedKeys = { keys: [], decrypt: jest.fn() } as unknown as StoredByokKeys;
      jest
        .mocked(getStoredByokKeys as unknown as () => Promise<StoredByokKeys>)
        .mockResolvedValue(storedKeys);

      await deniedAutoRoutingModelIdsForMember({ ...member, modelIds });
      const { loadStoredByokKeys } = lastRouting();

      expect(getStoredByokKeys).not.toHaveBeenCalled();
      expect(await loadStoredByokKeys?.()).toBe(storedKeys);
      expect(await loadStoredByokKeys?.()).toBe(storedKeys);
      expect(jest.mocked(getStoredByokKeys).mock.calls).toEqual([
        [readDb, { type: 'organization', id: member.organizationId }],
      ]);
    });

    it('does not deny a latest alias', async () => {
      const member = await setUp({ settings: { disable_openrouter: true } });

      await deniedAutoRoutingModelIdsForMember({
        ...member,
        modelIds: ['~vendor/latest', 'vendor/pin'],
      });

      expect(gatewaySettingsIneligibleCandidates).toHaveBeenCalledWith(expect.anything(), [
        'vendor/pin',
      ]);
    });

    it('names the region when the settings set one as well', async () => {
      const member = await setUp({ settings: { disable_openrouter: true, data_region: 'au' } });

      await deniedAutoRoutingModelIdsForMember({ ...member, modelIds });

      expect(lastRouting().region).toBe('au');
    });
  });

  it.each([
    ['the organization has no data region and leaves OpenRouter on', { settings: {} }],
    [
      'the organization explicitly leaves OpenRouter on',
      { settings: { disable_openrouter: false } },
    ],
    [
      'the organization is not on the enterprise plan',
      { settings: { data_region: 'eu' }, teams: true },
    ],
    [
      'the organization is not on the enterprise plan and OpenRouter is disabled',
      { settings: { disable_openrouter: true }, teams: true },
    ],
  ])('adds no gateway settings denial when %s', async (_name, options) => {
    const member = await setUp(options);

    await expect(deniedAutoRoutingModelIdsForMember({ ...member, modelIds })).resolves.toEqual([]);
    expect(gatewaySettingsIneligibleCandidates).not.toHaveBeenCalled();
  });

  it('adds no gateway settings denial for an unknown organization', async () => {
    await expect(
      deniedAutoRoutingModelIdsForMember({
        userId: 'user-1',
        organizationId: '33333333-3333-4333-8333-333333333333',
        modelIds,
      })
    ).resolves.toEqual([]);
    expect(gatewaySettingsIneligibleCandidates).not.toHaveBeenCalled();
  });
});

describe('deniedAutoRoutingCandidates policy exemptions', () => {
  it('keeps granted custom LLMs and bespoke BYOK models eligible even when neither list admits them', async () => {
    const organizationId = '00000000-0000-4000-8000-0000000000a2';
    const custom = 'acme/auto-granted-model';
    const bespoke = 'synthetic/bespoke';
    await insertCustomLlmForTest(
      custom,
      customLlmDefinition({ organization_ids: [organizationId] })
    );
    try {
      jest
        .mocked(getDirectByokModel)
        .mockImplementation(async id =>
          id === bespoke ? ({ provider: { id: 'synthetic' } } as never) : null
        );
      const baseline = policy({
        memberGrant: { mode: 'organization_baseline' },
        requireModelInCurrentSnapshot: true,
        organizationModelAllowList: new Set(),
        organizationModelDenyList: [custom, bespoke],
        customLlmGrantee: { organizationId, groupIds: [] },
      });
      await expect(
        deniedAutoRoutingCandidates(baseline, [
          custom,
          bespoke,
          'other/model',
          'kilo-auto/frontier',
        ])
      ).resolves.toEqual(['other/model']);
      jest.mocked(getCachedRoutingTable).mockResolvedValueOnce(null);
      jest.mocked(getModelNonTrainingProviderSlugsIndex).mockResolvedValueOnce(new Map());
      await expect(collectDeniedAutoRoutingModelIds(baseline, 'frontier')).resolves.toEqual([]);
      jest.mocked(getCachedRoutingTable).mockResolvedValueOnce(null);
      jest
        .mocked(getModelNonTrainingProviderSlugsIndex)
        .mockResolvedValueOnce(
          nonTrainingIndexOf({ [custom]: ['provider'], [bespoke]: ['provider'], 'other/model': [] })
        );
      await expect(
        collectDeniedAutoRoutingModelIds({ ...baseline, organizationModelDenyList: [] }, 'frontier')
      ).resolves.toEqual(['other/model']);
    } finally {
      jest.mocked(getDirectByokModel).mockResolvedValue(null);
      await deleteCustomLlmForTest(custom);
    }
  });
});

describe('candidateModelIdsFromTable', () => {
  it('includes each concrete routing-table model once', () => {
    expect(
      candidateModelIdsFromTable({
        routes: {
          'implementation/code_generation': [
            { model: 'google/gemini-2.5-flash' },
            { model: 'kilo-auto/balanced' },
          ],
          'implementation/debugging': [{ model: 'google/gemini-2.5-flash' }],
        },
      })
    ).toEqual(['google/gemini-2.5-flash']);
  });

  it('returns no candidates without a routing table', () => {
    expect(candidateModelIdsFromTable(null)).toEqual([]);
  });
});
