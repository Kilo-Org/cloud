import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  getOpenRouterSystemOneModelIdsFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type { EffectiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  autoRoutingPolicyForMember,
  getAllowedClassifiers,
  getOrganizationClassifierBlock,
} from './auto-routing-classifier-policy';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<object>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterSystemOneModelIdsFromDatabase: jest.fn(),
  resolveOpenRouterModelAlias: jest.fn(),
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

describe('getAllowedClassifiers', () => {
  it.each([
    null,
    policy({ requireModelInCurrentSnapshot: false, memberGrant: { mode: 'unrestricted' } }),
  ])('restricts nothing without an organization model policy', async unrestricted => {
    await expect(
      getAllowedClassifiers({ policy: unrestricted, privacy: undefined, openRouterDisabled: false })
    ).resolves.toBeUndefined();
    expect(getOpenRouterSystemOneModelIdsFromDatabase).not.toHaveBeenCalled();
  });

  it('permits no classifier when OpenRouter is off, whatever the model policy', async () => {
    await expect(
      getAllowedClassifiers({ policy: null, privacy: undefined, openRouterDisabled: true })
    ).resolves.toEqual({});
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
      getAllowedClassifiers({
        policy: policy(overrides),
        privacy: undefined,
        openRouterDisabled: false,
      })
    ).resolves.toEqual(expected);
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
      getAllowedClassifiers({ policy: restricted, privacy, openRouterDisabled: false })
    ).resolves.toEqual({ [JEV]: { model: JEV }, [CLEF]: { model: CLEF } });
  });

  it('leaves out an alias whose current target is unknown', async () => {
    jest.mocked(resolveOpenRouterModelAlias).mockImplementation(async id => id);
    const allowed = await getAllowedClassifiers({
      policy: policy(),
      privacy: undefined,
      openRouterDisabled: false,
    });
    expect(Object.keys(allowed ?? {})).toEqual([JEV, CLEF]);
  });

  it('permits no classifier instead of failing the request when the evaluation fails', async () => {
    jest.mocked(getProviderSlugsForModels).mockRejectedValue(new Error('replica unavailable'));
    await expect(
      getAllowedClassifiers({ policy: policy(), privacy: undefined, openRouterDisabled: false })
    ).resolves.toEqual({});
  });

  it('permits no classifier for a restricted organization while the catalog is empty', async () => {
    jest.mocked(getOpenRouterSystemOneModelIdsFromDatabase).mockResolvedValue(new Set());
    await expect(
      getAllowedClassifiers({ policy: policy(), privacy: undefined, openRouterDisabled: false })
    ).resolves.toEqual({});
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
  async function blockWith(settings: object, classifier = JEV) {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`block-${user.id}`, user.id, 0, settings);
    return getOrganizationClassifierBlock(organization.id, classifier);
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

  it('names a blocked alias, which has its own setting', async () => {
    await expect(blockWith({ model_deny_list: [JEV_LATEST] }, JEV_LATEST)).resolves.toEqual({
      reason: 'model_access',
      model: JEV_LATEST,
    });
    await expect(blockWith({ model_deny_list: [JEV] }, JEV_LATEST)).resolves.toBeNull();
  });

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
