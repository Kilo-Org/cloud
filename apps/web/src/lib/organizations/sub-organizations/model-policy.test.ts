// @jest-needs-db
import { describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type {
  OrganizationSettings,
  StoredCatalogProvider,
  StoredModelsByProvider,
} from '@kilocode/db/schema-types';
import { DEFAULT_ORGANIZATION_GROUP_POLICIES } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies.server';

import {
  summarizeSubOrganizationModelPolicies,
  type OrganizationDefaultPolicyRow,
  type OrganizationGroupPolicyRow,
} from './model-policy';

const PARENT_ID = '00000000-0000-4000-8000-000000000001';
const CHILD_ID = '00000000-0000-4000-8000-000000000002';

function organization(params: {
  id: string;
  plan?: Organization['plan'];
  settings?: OrganizationSettings;
  name?: string;
}): Organization {
  return {
    id: params.id,
    name: params.name ?? params.id,
    created_at: '',
    updated_at: '',
    microdollars_used: 0,
    microdollars_balance: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    stripe_customer_id: null,
    auto_top_up_enabled: false,
    settings: params.settings ?? {},
    seat_count: 0,
    require_seats: false,
    created_by_kilo_user_id: null,
    deleted_at: null,
    sso_domain: null,
    parent_organization_id: null,
    plan: params.plan ?? 'enterprise',
    free_trial_end_at: null,
    company_domain: null,
    directory_id: null,
    directory_group_id: null,
    directory_idp_id: null,
    directory_adopted_at: null,
    external_org_id: null,
    anthropic_user_profile_id: null,
    organization_numeric_id: 1,
  };
}

function snapshot(providers: Array<{ slug: string; models: string[] }>): StoredModelsByProvider {
  const normalizedProviders: StoredCatalogProvider[] = providers.map(provider => ({
    name: provider.slug,
    displayName: provider.slug,
    slug: provider.slug,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: provider.models.map(model => ({
      slug: model,
      name: model,
      author: provider.slug,
      description: '',
      context_length: 1,
      input_modalities: [],
      output_modalities: [],
      group: 'other',
      updated_at: '',
      endpoint: null,
    })),
  }));
  return {
    providers: normalizedProviders,
    total_providers: normalizedProviders.length,
    total_models: normalizedProviders.reduce(
      (total, provider) => total + provider.models.length,
      0
    ),
    generated_at: '2026-08-04T00:00:00Z',
  };
}

const CATALOG = snapshot([
  { slug: 'openai', models: ['shared/model', 'openai/only', 'openai/denied:free'] },
  { slug: 'anthropic', models: ['shared/model', 'anthropic/only'] },
  { slug: 'google', models: ['google/only'] },
]);

function defaults(
  organizationId: string,
  mode: 'all' | 'none' | 'selected',
  lists: { models?: string[]; providers?: string[] } = {}
) {
  return {
    organizationId,
    policyRevision: 3,
    defaultPolicies: [
      mode === 'selected'
        ? {
            type: 'model_access',
            data: {
              mode,
              model_allow_list: lists.models ?? [],
              provider_allow_list: lists.providers ?? [],
            },
          }
        : { type: 'model_access', data: { mode } },
    ],
  } satisfies OrganizationDefaultPolicyRow;
}

async function summarize(params: {
  parent?: Organization;
  child?: Organization;
  defaultPolicyRows?: OrganizationDefaultPolicyRow[];
  groupRows?: OrganizationGroupPolicyRow[];
  catalog?: unknown | null;
}) {
  return await summarizeSubOrganizationModelPolicies({
    parent: params.parent ?? organization({ id: PARENT_ID }),
    children: [params.child ?? organization({ id: CHILD_ID })],
    defaultPolicyRows: params.defaultPolicyRows ?? [],
    groupRows: params.groupRows ?? [],
    catalogSnapshot: params.catalog === null ? null : { id: 42, data: params.catalog ?? CATALOG },
  });
}

describe('sub-organization model policy summary', () => {
  it('falls back to catalog minus normalized legacy denials before applying provider restrictions', async () => {
    const result = await summarize({
      child: organization({
        id: CHILD_ID,
        settings: {
          provider_allow_list: [],
          model_deny_list: ['openai/denied:free', 'stale/model'],
        },
      }),
    });

    expect(result.children[0]?.organizationRestrictions).toEqual({
      enforcement: 'enforced',
      modelDenyListSource: 'legacy',
      pendingAutoEnableCount: 0,
      configured: {
        providerAllowList: [],
        modelAllowList: null,
        modelDenyList: ['openai/denied:free', 'stale/model'],
      },
      effective: {
        providerAllowList: [],
        modelAllowList: {
          count: 4,
          preview: ['anthropic/only', 'google/only', 'openai/only', 'shared/model'],
        },
        modelDenyList: ['openai/denied', 'stale/model'],
      },
    });
    expect(result.children[0]?.divergence?.organizationCeiling.models.parentOnly).toEqual([
      'anthropic/only',
      'google/only',
      'openai/denied',
      'openai/only',
      'shared/model',
    ]);
  });

  it('reports normalized allowed models even when legacy denials conflict', async () => {
    const result = await summarize({
      child: organization({
        id: CHILD_ID,
        settings: {
          model_allow_list: ['shared/model:free', 'shared/model', 'openai/denied:exacto'],
          model_deny_list: ['shared/model', 'openai/denied:free'],
        },
      }),
    });

    const child = result.children[0];
    const modelAllowList = { count: 2, preview: ['openai/denied', 'shared/model'] };
    const modelDenyList = ['anthropic/only', 'google/only', 'openai/only'];
    expect(child?.organizationRestrictions).toMatchObject({
      modelDenyListSource: 'catalog',
      configured: { modelAllowList, modelDenyList },
      effective: { modelAllowList, modelDenyList },
    });
    expect(child?.divergence?.organizationCeiling.models.parentOnly).toEqual(modelDenyList);
    expect(child?.divergence?.defaultAccess.models.parentOnly).toEqual(modelDenyList);
  });

  it.each([false, true])(
    'distinguishes pending additions from explicit opt-outs (disable_new_models=%s)',
    async disableNewModels => {
      const result = await summarize({
        catalog: snapshot([
          { slug: 'openai', models: ['openai/allowed', 'openai/disabled', 'openai/new'] },
        ]),
        child: organization({
          id: CHILD_ID,
          settings: {
            model_allow_list: ['openai/allowed'],
            model_deny_list: ['openai/disabled:free'],
            disable_new_models: disableNewModels,
          },
        }),
      });
      expect(result.children[0]?.organizationRestrictions).toMatchObject({
        pendingAutoEnableCount: disableNewModels ? 0 : 1,
        effective: {
          modelAllowList: { count: 1 },
          modelDenyList: ['openai/disabled', 'openai/new'],
        },
      });
    }
  );

  it('excludes retired IDs from catalog coverage even when the configured count matches the catalog', async () => {
    const result = await summarize({
      catalog: snapshot([{ slug: 'openai', models: ['shared/model:free', 'openai/new'] }]),
      child: organization({
        id: CHILD_ID,
        settings: {
          model_allow_list: ['shared/model', 'retired/model:free', 'retired/model'],
          provider_allow_list: [],
        },
      }),
      defaultPolicyRows: [defaults(CHILD_ID, 'none')],
    });

    expect(result.catalog).toMatchObject({ kiloRouteModelCount: 2 });
    expect(result.children[0]?.organizationRestrictions).toMatchObject({
      configured: {
        modelAllowList: { count: 2, preview: ['retired/model', 'shared/model'] },
        modelDenyList: ['openai/new'],
      },
      effective: {
        modelAllowList: { count: 1, preview: ['shared/model'] },
        modelDenyList: ['openai/new'],
      },
    });
  });

  it('distinguishes an empty allow list from an unset one in summaries and cached access', async () => {
    const result = await summarize({
      child: organization({ id: CHILD_ID, settings: { model_allow_list: [] } }),
    });

    const models = [
      'anthropic/only',
      'google/only',
      'openai/denied',
      'openai/only',
      'shared/model',
    ];
    expect(result.parent.organizationRestrictions.configured.modelAllowList).toBeNull();
    expect(result.children[0]?.organizationRestrictions.pendingAutoEnableCount).toBe(0);
    expect(result.parent.organizationRestrictions.effective.modelAllowList).toEqual({
      count: 5,
      preview: models,
    });
    const child = result.children[0];
    expect(child?.organizationRestrictions).toMatchObject({
      configured: { modelAllowList: { count: 0, preview: [] }, modelDenyList: models },
      effective: { modelAllowList: { count: 0, preview: [] }, modelDenyList: models },
    });
    expect(child?.divergence?.organizationCeiling.models.parentOnly).toEqual(models);
    expect(child?.divergence?.defaultAccess.models.parentOnly).toEqual(models);
  });

  it('uses only Kilo routes for coverage, the catalog fallback and compatibility denials', async () => {
    const catalog = snapshot([
      { slug: 'openai', models: ['openai/only'] },
      { slug: 'direct', models: ['direct/only'] },
    ]);
    catalog.providers[1].byokOnly = true;
    const result = await summarize({
      catalog,
      child: organization({ id: CHILD_ID, settings: { model_allow_list: ['direct/only'] } }),
    });

    expect(result.catalog).toMatchObject({ distinctModelCount: 2, kiloRouteModelCount: 1 });
    expect(result.parent.organizationRestrictions.effective.modelAllowList).toEqual({
      count: 1,
      preview: ['openai/only'],
    });
    expect(result.children[0]?.organizationRestrictions).toMatchObject({
      configured: {
        modelAllowList: { count: 1, preview: ['direct/only'] },
        modelDenyList: ['openai/only'],
      },
      effective: { modelAllowList: { count: 0, preview: [] } },
    });
  });

  it('bounds both previews after matching the full configured list against the catalog', async () => {
    const models = Array.from({ length: 500 }, (_, index) => `test/model-${index}`);
    const currentModels = models.slice(-10);
    const result = await summarize({
      catalog: snapshot([{ slug: 'test', models: currentModels }]),
      child: organization({ id: CHILD_ID, settings: { model_allow_list: models } }),
    });
    expect(result.children[0]?.organizationRestrictions.configured.modelAllowList).toEqual({
      count: 500,
      preview: models.toSorted().slice(0, 5),
    });
    expect(result.children[0]?.organizationRestrictions.effective.modelAllowList).toEqual({
      count: 10,
      preview: currentModels.slice(0, 5),
    });
  });

  it('treats an absent provider ceiling as unrestricted and an empty ceiling as no routes', async () => {
    const result = await summarize({
      parent: organization({ id: PARENT_ID, settings: {} }),
      child: organization({ id: CHILD_ID, settings: { provider_allow_list: [] } }),
    });

    expect(result.parent.organizationRestrictions.configured.providerAllowList).toBeNull();
    expect(result.children[0]?.organizationRestrictions.configured.providerAllowList).toEqual([]);
    expect(result.children[0]?.divergence?.organizationCeiling.providers.parentOnly).toEqual([
      'anthropic',
      'google',
      'openai',
    ]);
  });

  it('keeps a shared model when one provider route remains eligible', async () => {
    const result = await summarize({
      parent: organization({ id: PARENT_ID, settings: { provider_allow_list: ['openai'] } }),
      child: organization({ id: CHILD_ID, settings: { provider_allow_list: ['anthropic'] } }),
    });

    expect(result.children[0]?.divergence?.organizationCeiling.models).toEqual({
      parentOnly: ['openai/denied', 'openai/only'],
      childOnly: ['anthropic/only'],
    });
  });

  it('does not remove an organization-ceiling provider when all its models are denied', async () => {
    const result = await summarize({
      child: organization({
        id: CHILD_ID,
        settings: {
          provider_allow_list: ['google'],
          model_deny_list: ['google/only'],
        },
      }),
    });

    expect(result.children[0]?.divergence?.organizationCeiling.providers).toEqual({
      parentOnly: ['anthropic', 'openai'],
      childOnly: [],
    });
    expect(result.children[0]?.divergence?.defaultAccess.providers).toEqual({
      parentOnly: ['anthropic', 'google', 'openai'],
      childOnly: [],
    });
  });

  it('makes stored organization and group restrictions inert on Teams', async () => {
    const result = await summarize({
      parent: organization({ id: PARENT_ID, plan: 'teams' }),
      child: organization({
        id: CHILD_ID,
        plan: 'teams',
        settings: {
          provider_allow_list: [],
          model_allow_list: ['shared/model:free'],
          model_deny_list: ['shared/model'],
          data_collection: 'deny',
        },
      }),
      defaultPolicyRows: [defaults(CHILD_ID, 'none')],
      groupRows: [
        {
          organizationId: CHILD_ID,
          groupId: '00000000-0000-4000-8000-000000000003',
          groupName: 'Restricted',
          policies: [{ type: 'model_access', data: { mode: 'none' } }],
        },
      ],
    });

    const child = result.children[0];
    expect(child?.organizationRestrictions).toMatchObject({
      enforcement: 'inactive_plan',
      configured: {
        providerAllowList: [],
        modelAllowList: { count: 1, preview: ['shared/model'] },
        modelDenyList: ['anthropic/only', 'google/only', 'openai/denied', 'openai/only'],
      },
      effective: { providerAllowList: null, modelAllowList: null, modelDenyList: [] },
    });
    expect(child?.defaultPolicy).toEqual({
      configured: { mode: 'none', selectedModelCount: 0, selectedProviderCount: 0 },
      effectiveGrant: { mode: 'all', selectedModelCount: 0, selectedProviderCount: 0 },
    });
    expect(child?.groupPolicies.enforcement).toBe('inactive_plan');
    expect(child?.dataCollection).toBe('deny');
    expect(child?.divergence).toEqual({
      organizationCeiling: {
        models: { parentOnly: [], childOnly: [] },
        providers: { parentOnly: [], childOnly: [] },
      },
      defaultAccess: {
        models: { parentOnly: [], childOnly: [] },
        providers: { parentOnly: [], childOnly: [] },
      },
    });
  });

  it('calculates default access from selected model and provider grants', async () => {
    const result = await summarize({
      defaultPolicyRows: [
        defaults(PARENT_ID, 'selected', { models: ['google/only'], providers: ['openai'] }),
        defaults(CHILD_ID, 'none'),
      ],
    });

    expect(result.children[0]?.divergence?.organizationCeiling.models).toEqual({
      parentOnly: [],
      childOnly: [],
    });
    expect(result.children[0]?.divergence?.defaultAccess.models).toEqual({
      parentOnly: ['google/only', 'openai/denied', 'openai/only', 'shared/model'],
      childOnly: [],
    });
    expect(result.children[0]?.divergence?.defaultAccess.providers.parentOnly).toEqual([
      'google',
      'openai',
    ]);
  });

  it('constrains default all by the organization ceiling and model deny list', async () => {
    const result = await summarize({
      child: organization({
        id: CHILD_ID,
        settings: { provider_allow_list: ['openai'], model_deny_list: ['openai/only'] },
      }),
      defaultPolicyRows: [defaults(CHILD_ID, 'all')],
    });

    expect(result.children[0]?.divergence?.defaultAccess.models.childOnly).toEqual([]);
    expect(result.children[0]?.divergence?.defaultAccess.models.parentOnly).toEqual([
      'anthropic/only',
      'google/only',
      'openai/only',
    ]);
  });

  it('uses the canonical default policy for a missing settings row and preserves missing group policies', async () => {
    const result = await summarize({
      groupRows: [
        {
          organizationId: CHILD_ID,
          groupId: '00000000-0000-4000-8000-000000000004',
          groupName: 'No policy',
          policies: [],
        },
      ],
    });
    const explicitCanonical = await summarize({
      defaultPolicyRows: [
        {
          organizationId: PARENT_ID,
          policyRevision: 0,
          defaultPolicies: DEFAULT_ORGANIZATION_GROUP_POLICIES,
        },
        {
          organizationId: CHILD_ID,
          policyRevision: 0,
          defaultPolicies: DEFAULT_ORGANIZATION_GROUP_POLICIES,
        },
      ],
    });

    expect(result.children[0]?.defaultPolicy).toEqual({
      configured: null,
      effectiveGrant: { mode: 'all', selectedModelCount: 0, selectedProviderCount: 0 },
    });
    expect(result.parent.defaultPolicy.effectiveGrant).toEqual(
      explicitCanonical.parent.defaultPolicy.effectiveGrant
    );
    expect(result.children[0]?.defaultPolicy.effectiveGrant).toEqual(
      explicitCanonical.children[0]?.defaultPolicy.effectiveGrant
    );
    expect(result.children[0]?.divergence).toEqual(explicitCanonical.children[0]?.divergence);
    expect(result.children[0]?.groupPolicies).toMatchObject({
      policyRevision: 0,
      groupCount: 1,
      groups: [{ groupName: 'No policy', modelAccessPolicy: null }],
    });
  });

  it('summarizes model access with retired policy entries without including groups in default-access divergence', async () => {
    const baseline = await summarize({ defaultPolicyRows: [defaults(CHILD_ID, 'none')] });
    const defaultRow = defaults(CHILD_ID, 'none');
    const retired = {
      type: 'client_access',
      data: { schema_version: 1, mode: 'blocklist', clients: [] },
    };
    const withGroup = await summarize({
      defaultPolicyRows: [
        { ...defaultRow, defaultPolicies: [...defaultRow.defaultPolicies, retired] },
      ],
      groupRows: [
        {
          organizationId: CHILD_ID,
          groupId: '00000000-0000-4000-8000-000000000005',
          groupName: 'Selected',
          policies: [
            {
              type: 'model_access',
              data: {
                mode: 'selected',
                model_allow_list: ['shared/model', 'shared/model:free'],
                provider_allow_list: ['openai'],
              },
            },
            retired,
          ],
        },
      ],
    });

    expect(withGroup.children[0]?.groupPolicies.groups[0]?.modelAccessPolicy).toEqual({
      mode: 'selected',
      selectedModelCount: 1,
      selectedProviderCount: 1,
    });
    expect(withGroup.children[0]?.divergence).toEqual(baseline.children[0]?.divergence);
  });

  it.each([
    ['missing', null],
    ['malformed', { providers: 'invalid' }],
  ])('returns unavailable and null divergence for a %s catalog', async (_label, catalog) => {
    const result = await summarize({
      catalog,
      parent: organization({
        id: PARENT_ID,
        settings: { model_allow_list: ['shared/model:free'], model_deny_list: ['shared/model'] },
      }),
    });

    expect(result.catalog).toEqual({ status: 'unavailable' });
    const modelAllowList = { count: 1, preview: ['shared/model'] };
    expect(result.parent.organizationRestrictions).toMatchObject({
      modelDenyListSource: 'unavailable',
      configured: { modelAllowList, modelDenyList: [] },
      effective: { modelAllowList: null, modelDenyList: [] },
    });
    expect(result.children[0]?.organizationRestrictions.effective.modelAllowList).toBeNull();
    expect(result.children[0]?.divergence).toBeNull();
  });

  it('reports catalog metadata with normalized, deduplicated model counts', async () => {
    const result = await summarize({});

    expect(result.catalog).toEqual({
      status: 'available',
      snapshotId: 42,
      generatedAt: '2026-08-04T00:00:00Z',
      distinctModelCount: 5,
      kiloRouteModelCount: 5,
      providerCount: 3,
    });
  });

  it('preserves Organization Auto configured, enabled, and inactive-plan states', async () => {
    const result = await summarize({
      parent: organization({
        id: PARENT_ID,
        settings: {
          org_auto_model: { routes: { code: 'openai/only' }, fallback_model: 'shared/model' },
        },
      }),
      child: organization({
        id: CHILD_ID,
        plan: 'teams',
        settings: {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: { code: 'openai/only', plan: 'anthropic/only' },
            fallback_model: 'shared/model',
          },
        },
      }),
    });

    expect(result.parent.orgAutoModel).toMatchObject({
      routeCount: 1,
      selectedAsDefault: false,
      status: 'configured_not_selected',
    });
    expect(result.children[0]?.orgAutoModel).toMatchObject({
      routeCount: 2,
      selectedAsDefault: true,
      status: 'inactive_plan',
    });
  });

  it('runtime-validates persisted settings and policy JSON', async () => {
    const invalidSettings = organization({ id: CHILD_ID });
    invalidSettings.settings = { provider_allow_list: [1] } as never;
    await expect(summarize({ child: invalidSettings })).rejects.toThrow();
    await expect(
      summarize({
        defaultPolicyRows: [
          { organizationId: CHILD_ID, policyRevision: 1, defaultPolicies: [{ bad: true }] },
        ],
      })
    ).rejects.toThrow();
  });
});
