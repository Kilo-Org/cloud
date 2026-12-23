import { describe, expect, it } from '@jest/globals';
import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { buildModelIdToProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import {
  getEffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { getProviderGrants } from './providerGrants';

const provider = (slug: string, models: string[], byokOnly = false) =>
  ({
    slug,
    displayName: slug,
    byokOnly,
    dataPolicy: { training: false, retainsPrompts: false },
    models: models.map(model => ({ slug: model, name: model, endpoint: {} })),
  }) as unknown as NormalizedProvider;

const providers = [
  provider('One', ['grants-test/alpha', 'grants-test/beta']),
  provider('two', ['grants-test/beta', 'grants-test/gamma']),
  provider('byok', ['grants-test/alpha', 'grants-test/delta'], true),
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
      const decision = await getEffectiveModelDecision(
        policy,
        modelId,
        async id => index.get(id) ?? new Set()
      );
      if (decision.allowed) granted.push(modelId);
    }
    expect([...getProviderGrants(providers, new Set(slugs)).keys()].sort()).toEqual(granted.sort());
  });
});
