// @jest-needs-db
import { describe, expect, it, jest } from '@jest/globals';
import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import {
  getEffectiveModelDecision,
  isModelAllowedForProviderKey,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  buildProviderGrantIndex,
  getProviderGrants,
  getProviderGrantsFromIndex,
} from './providerGrants';

const provider = (slug: string, models: string[], byokOnly = false) =>
  ({
    slug,
    displayName: slug,
    byokOnly,
    dataPolicy: { noTraining: true, zdr: true },
    models: models.map(model => ({ slug: model, name: model, endpoint: {} })),
  }) as unknown as NormalizedProvider;

const providers = [
  provider('One', ['grants-test/alpha', 'grants-test/beta']),
  provider('two', ['grants-test/beta', 'grants-test/gamma']),
  provider('byok', ['grants-test/alpha', 'grants-test/gamma'], true),
  provider('three', ['grants-test/delta']),
  provider(VIRTUAL_PROVIDER.slug, ['grants-test/router']),
];
const modelIds = ['alpha', 'beta', 'gamma', 'delta', 'router'].map(name => `grants-test/${name}`);

function policyGranting(slugs: string[]): EffectiveOrganizationModelPolicy {
  return {
    requireModelInCurrentSnapshot: true,
    organizationModelDenyList: modelIds,
    organizationProviderCeiling: [],
    memberGrant: {
      mode: 'selected',
      includeOrganizationBaseline: false,
      modelAllowList: new Set(),
      providerAllowList: new Set(slugs),
    },
    policyRevision: 1,
    customLlmGrantee: { organizationId: '00000000-0000-4000-8000-0000000000d1', groupIds: [] },
  };
}

describe('getProviderGrants', () => {
  it.each([
    [[]],
    [['one']],
    [['one', 'two']],
    [['byok']],
    [['two', 'byok']],
    [[VIRTUAL_PROVIDER.slug]],
    [[VIRTUAL_PROVIDER.slug, 'one']],
    [['not-in-catalog']],
  ])('marks exactly the models access evaluation grants for %j', async slugs => {
    const index = buildModelIdToProviderSlugsIndex({ providers } as never);
    const policy = policyGranting(slugs);
    const granted: string[] = [];
    for (const modelId of modelIds) {
      const lookup = async (id: string) => index.get(id) ?? new Set<string>();
      const decision = await getEffectiveModelDecision(policy, modelId, lookup);
      const servedByOwnKey =
        ['grants-test/alpha', 'grants-test/gamma'].includes(modelId) &&
        (await isModelAllowedForProviderKey(policy, modelId, 'byok', lookup));
      if (decision.allowed || servedByOwnKey) granted.push(modelId);
    }
    expect([...getProviderGrants(providers, new Set(slugs)).keys()].sort()).toEqual(granted.sort());
  });

  it('names the limits of a grant', () => {
    const [one, , byok] = providers;
    const freeOnly = {
      ...one,
      displayName: 'Free',
      models: [{ ...one.models[0], endpoint: { variant: 'free' } }],
    } as unknown as NormalizedProvider;
    expect(
      getProviderGrants([freeOnly, byok], new Set(['one', 'byok'])).get('grants-test/alpha')
    ).toEqual(['Free (:free only)', 'byok (BYOK)']);
  });

  it('marks offerings that a rule makes BYOK only', () => {
    const grants = getProviderGrants(
      providers,
      new Set(['one']),
      (modelId, slug) => modelId === 'grants-test/alpha' && slug === 'one'
    );
    expect(grants.get('grants-test/alpha')).toEqual(['One (BYOK)']);
    expect(grants.get('grants-test/beta')).toEqual(['One']);
  });

  it('matches BYOK rules against each variant', () => {
    const [one] = providers;
    const label = (variants: string[]) =>
      getProviderGrants(
        [
          {
            ...one,
            models: variants.map(variant => ({ ...one.models[0], endpoint: { variant } })),
          } as unknown as NormalizedProvider,
        ],
        new Set(['one']),
        modelId => !modelId.endsWith(':free')
      ).get('grants-test/alpha');
    expect(label(['free'])).toEqual(['One (:free only)']);
    expect(label(['standard'])).toEqual(['One (BYOK)']);
    expect(label(['standard', 'free'])).toEqual(['One']);
  });

  it('names a provider once when it serves several variants of a model', () => {
    const [one] = providers;
    const withVariants = (variants: (string | undefined)[]) =>
      ({
        ...one,
        models: variants.map(variant => ({ ...one.models[0], endpoint: { variant } })),
      }) as unknown as NormalizedProvider;
    const label = (variants: (string | undefined)[]) =>
      getProviderGrants([withVariants(variants)], new Set(['one'])).get('grants-test/alpha');
    expect(label([undefined, 'tee'])).toEqual(['One']);
    expect(label(['free', 'tee'])).toEqual(['One (:free, :tee only)']);
  });
});

describe('provider grant index', () => {
  it('matches getProviderGrants for the same selections and BYOK rules', () => {
    const rule = (modelId: string, slug: string) =>
      slug === 'two' && modelId === 'grants-test/gamma';
    const index = buildProviderGrantIndex(providers, rule);
    const selections = [
      new Set<string>(),
      new Set(['one']),
      new Set(['one', 'two', 'byok']),
      new Set(['two', 'byok']),
      new Set([VIRTUAL_PROVIDER.slug]),
      new Set([VIRTUAL_PROVIDER.slug, 'three']),
    ];
    for (const selected of selections) {
      expect([...getProviderGrantsFromIndex(index, selected)]).toEqual([
        ...getProviderGrants(providers, selected, rule),
      ]);
    }
  });

  it('evaluates BYOK rules once for the index and never on selection toggles', () => {
    let ruleCalls = 0;
    let modelReads = 0;
    const counted = providers.map(item => ({
      ...item,
      get models() {
        modelReads += 1;
        return item.models;
      },
    })) as NormalizedProvider[];
    const index = buildProviderGrantIndex(counted, () => {
      ruleCalls += 1;
      return false;
    });
    const readsAfterBuild = modelReads;
    const ruleCallsAfterBuild = ruleCalls;
    expect(readsAfterBuild).toBeGreaterThan(0);
    expect(ruleCallsAfterBuild).toBeGreaterThan(0);

    for (const selected of [new Set(['one']), new Set(['one', 'two']), new Set(['byok'])]) {
      getProviderGrantsFromIndex(index, selected);
    }
    expect(modelReads).toBe(readsAfterBuild);
    expect(ruleCalls).toBe(ruleCallsAfterBuild);
  });

  it('skips unselected providers before collecting entries in getProviderGrants', () => {
    const accessedSlugs: string[] = [];
    const counted = providers.map(item => ({
      ...item,
      get models() {
        accessedSlugs.push(item.slug);
        return item.models;
      },
    })) as NormalizedProvider[];
    getProviderGrants(counted, new Set(['three']));
    expect(accessedSlugs).toEqual(['three']);
  });

  it('appends labels in place instead of copying existing label arrays', () => {
    const manyProviders = Array.from({ length: 8 }, (_, index) =>
      provider(`provider-${index}`, ['grants-test/shared'])
    );
    const index = buildProviderGrantIndex(manyProviders);
    const pushSpy = jest.spyOn(Array.prototype, 'push');
    const selected = new Set(manyProviders.map((_, index) => `provider-${index}`));
    let grants: Map<string, string[]>;
    let pushedInstances: unknown[];
    try {
      grants = getProviderGrantsFromIndex(index, selected);
      pushedInstances = [...pushSpy.mock.instances];
    } finally {
      pushSpy.mockRestore();
    }
    const labels = grants.get('grants-test/shared');
    expect(labels).toHaveLength(8);
    const pushes = pushedInstances.filter(instance => instance === labels);
    expect(pushes).toHaveLength(7);
  });
});
