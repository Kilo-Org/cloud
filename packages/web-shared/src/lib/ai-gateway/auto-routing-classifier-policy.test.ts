import { beforeEach, describe, expect, it } from '@jest/globals';
import type {
  AutoRoutingClassifierModelResponse,
  ClassifierProvider,
} from '@kilocode/auto-routing-contracts';
import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import {
  getCachedVercelModelEndpointsForModelWithSource,
  getOpenRouterSystemOneModelIdsFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { getVercelModelIdOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type { EffectiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  autoRoutingPolicyForMember,
  getPermittedClassifiers,
  getOrganizationClassifierBlock,
} from './auto-routing-classifier-policy';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<object>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterSystemOneModelIdsFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(),
  getCachedVercelModelEndpointsForModelWithSource: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    ...jest.requireActual<object>(
      '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
    ),
    getModelIdToProviderSlugsIndex: jest.fn(),
    getProviderSlugsForModels: jest.fn(),
  })
);

const JEV = 'typesafe/jev-1.13';
const JEV_LATEST = '~typesafe/jev-latest';
const CLEF = 'cloudflare/clef';

function policy(
  overrides: Partial<EffectiveOrganizationModelPolicy> = {}
): EffectiveOrganizationModelPolicy {
  return {
    requireModelInCurrentSnapshot: true,
    organizationModelDenyList: [],
    memberGrant: { mode: 'organization_baseline' },
    policyRevision: 1,
    customLlmGrantee: { organizationId: 'org-1', groupIds: [] },
    ...overrides,
  };
}

beforeEach(() => {
  vercelEndpoints({});
  delete getOpenRouterSystemOneModelIdsFromDatabase.getWithSource;
  jest
    .mocked(getModelIdToProviderSlugsIndex)
    .mockReset()
    .mockResolvedValue(new Map([[JEV, new Set(['typesafe'])]]));
  jest
    .mocked(getOpenRouterSystemOneModelIdsFromDatabase)
    .mockReset()
    .mockResolvedValue(new Set([JEV, JEV_LATEST, CLEF]));
  jest
    .mocked(resolveOpenRouterModelAlias)
    .mockReset()
    .mockImplementation(async id => (id === JEV_LATEST ? JEV : id));
  jest
    .mocked(getProviderSlugsForModels)
    .mockReset()
    .mockResolvedValue(
      new Map([
        [JEV, new Set(['typesafe'])],
        [JEV_LATEST, new Set(['typesafe'])],
        [CLEF, new Set(['cloudflare', 'deepinfra'])],
      ])
    );
});

describe('getPermittedClassifiers', () => {
  it.each([
    null,
    policy({ requireModelInCurrentSnapshot: false, memberGrant: { mode: 'unrestricted' } }),
  ])('restricts nothing without an organization model policy', async unrestricted => {
    await expect(
      getPermittedClassifiers({
        policy: unrestricted,
        privacy: undefined,
        openRouterDisabled: false,
        dataRegion: null,
      })
    ).resolves.toEqual({});
    expect(getOpenRouterSystemOneModelIdsFromDatabase).not.toHaveBeenCalled();
  });

  it('permits no classifier when OpenRouter is off, whatever the model policy', async () => {
    await expect(
      getPermittedClassifiers({
        policy: null,
        privacy: undefined,
        openRouterDisabled: true,
        dataRegion: null,
      })
    ).resolves.toEqual({ allowedClassifiers: {} });
  });

  it.each([
    [
      'nothing denied',
      {},
      { [JEV]: { model: JEV }, [JEV_LATEST]: { model: JEV }, [CLEF]: { model: CLEF } },
    ],
    [
      'a denied model but not its alias',
      { organizationModelDenyList: [JEV] },
      { [JEV_LATEST]: { model: JEV }, [CLEF]: { model: CLEF } },
    ],
    [
      'a denied alias but not its target',
      { organizationModelDenyList: [JEV_LATEST] },
      { [JEV]: { model: JEV }, [CLEF]: { model: CLEF } },
    ],
    ['an allow list', { organizationModelAllowList: new Set([JEV]) }, { [JEV]: { model: JEV } }],
    [
      'an allow list with only an alias',
      { organizationModelAllowList: new Set([JEV_LATEST]) },
      { [JEV_LATEST]: { model: JEV } },
    ],
    [
      'a provider ceiling',
      { organizationProviderCeiling: ['deepinfra'] },
      { [CLEF]: { model: CLEF, only: ['deepinfra'] } },
    ],
    [
      'a group grant for one provider',
      {
        memberGrant: {
          mode: 'selected' as const,
          includeOrganizationBaseline: false,
          modelAllowList: new Set<string>(),
          providerAllowList: new Set(['typesafe']),
        },
      },
      {
        [JEV]: { model: JEV, only: ['typesafe'] },
        [JEV_LATEST]: { model: JEV, only: ['typesafe'] },
      },
    ],
  ])('applies %s', async (_name, overrides, expected) => {
    await expect(
      getPermittedClassifiers({
        policy: policy(overrides),
        privacy: undefined,
        openRouterDisabled: false,
        dataRegion: null,
      })
    ).resolves.toEqual({ allowedClassifiers: expected });
  });

  it.each([
    [{ data_collection: 'deny' as const }, null],
    [{ zdr: true }, null],
    [{ data_collection: 'deny' as const }, policy()],
  ])('leaves out an alias that resolves to a free model under %j', async (privacy, restricted) => {
    jest
      .mocked(resolveOpenRouterModelAlias)
      .mockImplementation(async id => (id === JEV_LATEST ? 'typesafe/jev-2:free' : id));
    await expect(
      getPermittedClassifiers({
        policy: restricted,
        privacy,
        openRouterDisabled: false,
        dataRegion: null,
      })
    ).resolves.toEqual({
      allowedClassifiers: { [JEV]: { model: JEV }, [CLEF]: { model: CLEF } },
    });
  });

  it('leaves out an alias whose current target is unknown', async () => {
    jest.mocked(resolveOpenRouterModelAlias).mockImplementation(async id => id);
    const { allowedClassifiers } = await getPermittedClassifiers({
      policy: policy(),
      privacy: undefined,
      openRouterDisabled: false,
      dataRegion: null,
    });
    expect(Object.keys(allowedClassifiers ?? {})).toEqual([JEV, CLEF]);
  });

  it('permits no classifier instead of failing the request when the evaluation fails', async () => {
    jest.mocked(getProviderSlugsForModels).mockRejectedValue(new Error('replica unavailable'));
    await expect(
      getPermittedClassifiers({
        policy: policy(),
        privacy: undefined,
        openRouterDisabled: false,
        dataRegion: null,
      })
    ).resolves.toEqual({ allowedClassifiers: {} });
  });

  it('permits no classifier for a restricted organization while the catalog is empty', async () => {
    jest.mocked(getOpenRouterSystemOneModelIdsFromDatabase).mockResolvedValue(new Set());
    await expect(
      getPermittedClassifiers({
        policy: policy(),
        privacy: undefined,
        openRouterDisabled: false,
        dataRegion: null,
      })
    ).resolves.toEqual({ allowedClassifiers: {} });
  });
});

type RegionalEndpoint = {
  providerId: string;
  regions: OrganizationDataRegion[];
  hasNoTraining?: boolean;
  hasZdr?: boolean;
};

/** Vercel serves the classifier in no region unless a test lists its endpoints by Vercel ID. */
function vercelEndpoints(byModel: Record<string, RegionalEndpoint[]>, coldDefault = false) {
  jest.mocked(getCachedVercelModelEndpointsForModelWithSource).mockImplementation(async id => ({
    endpoints:
      byModel[id]?.map(({ regions, hasNoTraining = true, hasZdr = true, providerId }) => ({
        providerId,
        hasNoTraining,
        hasZdr,
        regions: new Set(regions),
      })) ?? null,
    coldDefault,
  }));
}

const GEMINI = 'google/gemini-decision-2';

describe('getPermittedClassifiers with an inference region', () => {
  const permitted = (
    overrides: Partial<EffectiveOrganizationModelPolicy> | null = null,
    privacy?: ClassifierProvider,
    dataRegion: OrganizationDataRegion = 'eu'
  ) =>
    getPermittedClassifiers({
      policy: overrides && policy(overrides),
      privacy,
      openRouterDisabled: true,
      dataRegion,
    });

  beforeEach(() => {
    jest
      .mocked(getOpenRouterSystemOneModelIdsFromDatabase)
      .mockResolvedValue(new Set([JEV, JEV_LATEST, CLEF, GEMINI]));
    jest.mocked(getProviderSlugsForModels).mockResolvedValue(
      new Map([
        [JEV, new Set(['typesafe'])],
        [CLEF, new Set(['cloudflare'])],
        [GEMINI, new Set(['google-vertex', 'google-ai-studio'])],
      ])
    );
    vercelEndpoints({
      'typesafe-ai/jev-1.13.0': [{ providerId: 'typesafe-ai', regions: ['us'], hasZdr: false }],
      [GEMINI]: [
        { providerId: 'google', regions: [], hasZdr: false },
        { providerId: 'vertex', regions: ['us', 'eu'] },
      ],
    });
  });

  const geminiOnVertex = { [GEMINI]: { model: GEMINI, only: ['vertex'] } };

  it('names the classifiers Vercel serves in the region, by their Vercel IDs', async () => {
    await expect(permitted()).resolves.toEqual({
      allowedClassifiers: {},
      regionalClassifiers: { region: 'eu', models: geminiOnVertex },
    });
    const jev = { model: 'typesafe-ai/jev-1.13.0', only: ['typesafe-ai'] };
    await expect(permitted(null, undefined, 'us')).resolves.toEqual({
      allowedClassifiers: {},
      regionalClassifiers: {
        region: 'us',
        models: { ...geminiOnVertex, [JEV]: jev, [JEV_LATEST]: jev },
      },
    });
  });

  it.each<[string, Partial<EffectiveOrganizationModelPolicy>]>([
    ['the model is denied', { organizationModelDenyList: [GEMINI] }],
    ['another provider is required', { organizationProviderCeiling: ['google-ai-studio'] }],
  ])('permits none when %s', async (_name, overrides) => {
    await expect(permitted(overrides)).resolves.toEqual({ allowedClassifiers: {} });
  });

  it('applies model access to the configured id, so an alias has its own setting', async () => {
    vercelEndpoints({ 'typesafe-ai/jev-1.13.0': [{ providerId: 'typesafe-ai', regions: ['eu'] }] });
    jest.mocked(getProviderSlugsForModels).mockResolvedValue(
      new Map([
        [JEV, new Set(['typesafe'])],
        [JEV_LATEST, new Set(['typesafe'])],
        [CLEF, new Set(['cloudflare'])],
        [GEMINI, new Set(['google-vertex'])],
      ])
    );
    const listed = async (denied: string) =>
      Object.keys(
        (await permitted({ organizationModelDenyList: [denied] })).regionalClassifiers?.models ?? {}
      );
    await expect(listed(JEV)).resolves.toEqual([JEV_LATEST]);
    await expect(listed(JEV_LATEST)).resolves.toEqual([JEV]);
  });

  it('translates the permitted OpenRouter providers to Vercel', async () => {
    await expect(
      permitted({ organizationProviderCeiling: ['google-vertex'] })
    ).resolves.toMatchObject({ regionalClassifiers: { models: geminiOnVertex } });
  });

  it.each<[ClassifierProvider, Partial<RegionalEndpoint>]>([
    [{ data_collection: 'deny' }, { hasNoTraining: false }],
    [{ zdr: true }, { hasZdr: false }],
  ])('leaves out an endpoint that cannot honor %j', async (privacy, endpoint) => {
    await expect(permitted(null, privacy)).resolves.toHaveProperty('regionalClassifiers');
    vercelEndpoints({ [GEMINI]: [{ providerId: 'vertex', regions: ['eu'], ...endpoint }] });
    await expect(permitted(null, privacy)).resolves.toEqual({ allowedClassifiers: {} });
    await expect(permitted()).resolves.toHaveProperty('regionalClassifiers');
  });

  it('permits none in a region without a classifier or without Vercel metadata', async () => {
    await expect(permitted(null, undefined, 'jp')).resolves.toEqual({ allowedClassifiers: {} });
    vercelEndpoints({}, true);
    await expect(permitted()).resolves.toEqual({ allowedClassifiers: {} });
  });
});

describe('autoRoutingPolicyForMember', () => {
  async function policyWith(settings: object, teams = false) {
    const user = await insertTestUser();
    const organization = await createTestOrganization(
      `classifier-${user.id}`,
      user.id,
      0,
      settings,
      teams
    );
    return autoRoutingPolicyForMember({
      userId: user.id,
      organizationId: organization.id,
      modelIds: [],
    });
  }

  it.each([{ disable_openrouter: true }, { data_region: 'eu' }])(
    'permits no classifier for an enterprise organization with %j',
    async settings => {
      await expect(policyWith(settings)).resolves.toEqual({
        deniedModelIds: [],
        allowedClassifiers: {},
      });
    }
  );

  it('sends the regional classifiers beside an empty OpenRouter list', async () => {
    vercelEndpoints({ 'typesafe-ai/jev-1.13.0': [{ providerId: 'typesafe-ai', regions: ['eu'] }] });
    await expect(policyWith({ data_region: 'eu' })).resolves.toMatchObject({
      allowedClassifiers: {},
      regionalClassifiers: {
        region: 'eu',
        models: { [JEV]: { model: 'typesafe-ai/jev-1.13.0', only: ['typesafe-ai'] } },
      },
    });
  });

  it('reports an unrestricted organization explicitly', async () => {
    await expect(policyWith({}, true)).resolves.toEqual({
      deniedModelIds: [],
      allowedClassifiers: null,
    });
  });

  it('sends the organization data policy and leaves out free classifiers', async () => {
    jest
      .mocked(getOpenRouterSystemOneModelIdsFromDatabase)
      .mockResolvedValue(new Set([JEV, `${CLEF}:free`]));
    await expect(policyWith({ data_collection: 'deny' }, true)).resolves.toEqual({
      deniedModelIds: [],
      allowedClassifiers: { [JEV]: { model: JEV } },
      classifierProvider: { data_collection: 'deny' },
    });
  });
});

describe('getOrganizationClassifierBlock', () => {
  async function blockWith(
    settings: object,
    model = JEV,
    regional?: AutoRoutingClassifierModelResponse['regional']
  ) {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`block-${user.id}`, user.id, 0, settings);
    return getOrganizationClassifierBlock(organization.id, { model, regional });
  }

  it.each([
    [{}, null],
    [{ provider_allow_list: ['typesafe'] }, null],
    [{ data_region: 'eu' }, { reason: 'inference_region' }],
    [{ disable_openrouter: true }, { reason: 'openrouter_disabled' }],
    [{ provider_allow_list: ['cloudflare'] }, { reason: 'model_access', model: JEV }],
    [{ model_deny_list: [JEV] }, { reason: 'model_access', model: JEV }],
  ])('explains %j as %j', async (settings, expected) => {
    await expect(blockWith(settings)).resolves.toEqual(expected);
  });

  describe('with an inference region', () => {
    const regional = { model: CLEF, keyConfigured: true };
    const serveRegional = () =>
      vercelEndpoints({ [CLEF]: [{ providerId: 'cloudflare', regions: ['eu'] }] });

    it('reports nothing once the worker can classify in the region', async () => {
      serveRegional();
      await expect(blockWith({ data_region: 'eu' }, JEV, regional)).resolves.toBeNull();
    });

    it('reports nothing when the configured classifier runs in the region', async () => {
      serveRegional();
      await expect(
        blockWith({ data_region: 'eu' }, CLEF, { ...regional, model: null })
      ).resolves.toBeNull();
    });

    it.each([
      ['the worker has no key', { ...regional, keyConfigured: false }, 'eu'],
      ['no regional classifier is set', { ...regional, model: null }, 'eu'],
      ['the worker is older', undefined, 'eu'],
      ['no classifier runs in the region', regional, 'jp'],
      ['the regional classifier is not one that runs there', { ...regional, model: JEV }, 'eu'],
    ])('names the region when %s', async (_name, worker, data_region) => {
      serveRegional();
      await expect(blockWith({ data_region }, JEV, worker)).resolves.toEqual({
        reason: 'inference_region',
      });
    });

    it('fails instead of reporting a block while Vercel ID overrides are unavailable', async () => {
      const original = getVercelModelIdOverrides.getWithSource;
      getVercelModelIdOverrides.getWithSource = async () => ({
        value: new Map(),
        coldDefault: true,
      });
      try {
        await expect(blockWith({ data_region: 'eu' }, JEV, regional)).rejects.toThrow(
          'Classifier catalog unavailable'
        );
      } finally {
        getVercelModelIdOverrides.getWithSource = original;
      }
    });

    it('fails instead of reporting a block when the worker could not read its key', async () => {
      serveRegional();
      await expect(
        blockWith({ data_region: 'eu' }, JEV, { ...regional, keyConfigured: null })
      ).rejects.toThrow('key status unavailable');
    });

    it('does not blame the region while metadata is unavailable and a policy blocks all', async () => {
      vercelEndpoints({}, true);
      await expect(
        blockWith({ data_region: 'eu', model_deny_list: [JEV, CLEF] }, JEV, regional)
      ).rejects.toThrow('Classifier catalog unavailable');
    });

    it('names the regional classifier when a policy blocks it', async () => {
      serveRegional();
      await expect(
        blockWith({ data_region: 'eu', model_deny_list: [CLEF] }, JEV, regional)
      ).resolves.toEqual({ reason: 'model_access', model: CLEF });
    });

    it('fails instead of reporting a block while Vercel metadata is unavailable', async () => {
      vercelEndpoints({}, true);
      await expect(blockWith({ data_region: 'eu' }, JEV, regional)).rejects.toThrow(
        'Classifier catalog unavailable'
      );
    });
  });

  it('names a blocked alias, which has its own setting', async () => {
    await expect(blockWith({ model_deny_list: [JEV_LATEST] }, JEV_LATEST)).resolves.toEqual({
      reason: 'model_access',
      model: JEV_LATEST,
    });
    await expect(blockWith({ model_deny_list: [JEV] }, JEV_LATEST)).resolves.toBeNull();
  });

  it.each([{}, { provider_allow_list: ['typesafe'] }, { model_deny_list: [CLEF] }])(
    'does not blame %j for a classifier missing from the catalog',
    async settings => {
      jest.mocked(getOpenRouterSystemOneModelIdsFromDatabase).mockResolvedValue(new Set([CLEF]));
      await expect(blockWith(settings)).resolves.toEqual({
        reason: 'classifier_unavailable',
        model: JEV,
      });
    }
  );

  it('fails instead of reporting a block when the evaluation fails', async () => {
    jest.mocked(getProviderSlugsForModels).mockRejectedValue(new Error('replica unavailable'));
    await expect(blockWith({})).rejects.toThrow('replica unavailable');
  });

  it('fails instead of reporting a block while the catalog is empty', async () => {
    jest.mocked(getOpenRouterSystemOneModelIdsFromDatabase).mockResolvedValue(new Set());
    await expect(blockWith({})).rejects.toThrow('Classifier catalog unavailable');
  });

  it('fails instead of reporting a block while the provider snapshot is unreadable', async () => {
    jest.mocked(getModelIdToProviderSlugsIndex).mockResolvedValue(new Map());
    jest.mocked(getProviderSlugsForModels).mockResolvedValue(new Map([[JEV, new Set()]]));
    await expect(blockWith({})).rejects.toThrow('Classifier catalog unavailable');
  });

  it('fails instead of reporting a block for an alias without a stored target', async () => {
    jest.mocked(resolveOpenRouterModelAlias).mockImplementation(async id => id);
    await expect(blockWith({}, JEV_LATEST)).rejects.toThrow('Classifier catalog unavailable');
    await expect(blockWith({}, JEV)).resolves.toBeNull();
  });

  it('fails instead of reporting a block while alias targets are unavailable', async () => {
    getOpenRouterSystemOneModelIdsFromDatabase.getWithSource = async () => ({
      value: new Set([JEV, JEV_LATEST]),
      coldDefault: true,
    });
    await expect(blockWith({ model_deny_list: [JEV] })).rejects.toThrow(
      'Classifier catalog unavailable'
    );
  });
});
