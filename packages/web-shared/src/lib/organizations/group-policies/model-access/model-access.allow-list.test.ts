// @jest-needs-db
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
  publicCustomLlmDefinition,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import {
  createAllowPredicateFromRestrictions,
  type ProviderLookup,
} from '@kilocode/web-shared/lib/model-allow.server';
import { getEnforcedModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { OrganizationGroupPolicyContext } from '../../organization-group-policy-context.server';
import type { OrganizationGroupPolicies } from '../organization-group-policies';
import {
  evaluateEffectiveModelAccessPolicy,
  getEffectiveModelDecision,
  type EffectiveModelDecision,
} from './model-access.server';

const ORG_ID = '00000000-0000-4000-8000-0000000000c1';
const GROUP_ID = '00000000-0000-4000-8000-0000000000c2';
const PRIVATE_MODEL = 'test/allow-list-private';
const PUBLIC_MODEL = 'test/allow-list-public';

/** The catalog the provider index serves: normalized model id to its providers. */
const CATALOG: Record<string, string[]> = {
  'anthropic/claude': ['anthropic'],
  'openai/gpt-4o': ['openai', 'azure'],
  'openai/o3': ['openai'],
  'meta/llama': ['deepinfra'],
  'new/model': ['openai'],
};

const catalogLookup: ProviderLookup = async modelId =>
  new Set(CATALOG[normalizeModelId(modelId)] ?? []);

function organization(settings: OrganizationSettings, plan: Organization['plan'] = 'enterprise') {
  return {
    id: ORG_ID,
    name: 'Allow List Org',
    created_at: '',
    updated_at: '',
    microdollars_used: 0,
    microdollars_balance: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    stripe_customer_id: null,
    auto_top_up_enabled: false,
    settings,
    seat_count: 0,
    require_seats: false,
    created_by_kilo_user_id: null,
    deleted_at: null,
    sso_domain: null,
    parent_organization_id: null,
    plan,
    free_trial_end_at: null,
    company_domain: null,
    directory_id: null,
    directory_group_id: null,
    directory_idp_id: null,
    directory_adopted_at: null,
    external_org_id: null,
    anthropic_user_profile_id: null,
    organization_numeric_id: 1,
  } satisfies Organization;
}

function context(
  settings: OrganizationSettings,
  overrides: Partial<OrganizationGroupPolicyContext> = {}
): OrganizationGroupPolicyContext {
  return {
    organization: organization(settings),
    defaultPolicies: [],
    groups: [],
    policyRevision: 1,
    ...overrides,
  };
}

async function decide(
  settings: OrganizationSettings,
  modelId: string,
  overrides: Partial<OrganizationGroupPolicyContext> = {}
): Promise<EffectiveModelDecision> {
  const policy = evaluateEffectiveModelAccessPolicy(context(settings, overrides));
  return getEffectiveModelDecision(policy, modelId, catalogLookup);
}

describe('organization model allow list enforcement', () => {
  beforeAll(async () => {
    await insertCustomLlmForTest(
      PRIVATE_MODEL,
      customLlmDefinition({ organization_ids: [ORG_ID] })
    );
    await insertCustomLlmForTest(PUBLIC_MODEL, publicCustomLlmDefinition(['stepfun']));
  });

  afterAll(async () => {
    await deleteCustomLlmForTest(PRIVATE_MODEL);
    await deleteCustomLlmForTest(PUBLIC_MODEL);
  });

  it('denies a catalog model that is not on the list, though no deny list names it', async () => {
    const settings = { model_allow_list: ['anthropic/claude', 'openai/gpt-4o'] };

    await expect(decide(settings, 'new/model')).resolves.toEqual({
      allowed: false,
      denialSource: 'organization_model',
    });
    await expect(decide(settings, 'openai/gpt-4o')).resolves.toEqual({ allowed: true });
    await expect(decide(settings, 'openai/gpt-4o:free')).resolves.toEqual({ allowed: true });
  });

  it('decides from the list alone, without consulting the derived deny list', async () => {
    await expect(
      decide({ model_allow_list: ['openai/o3'], model_deny_list: ['openai/o3'] }, 'openai/o3')
    ).resolves.toEqual({ allowed: true });
  });

  it('falls back to the deny list only when the allow list is absent', async () => {
    await expect(decide({ model_allow_list: [] }, 'new/model')).resolves.toEqual({
      allowed: false,
      denialSource: 'organization_model',
    });
    await expect(decide({ model_deny_list: ['openai/o3'] }, 'new/model')).resolves.toEqual({
      allowed: true,
    });
    await expect(decide({ model_deny_list: ['openai/o3'] }, 'openai/o3')).resolves.toEqual({
      allowed: false,
      denialSource: 'organization_model',
    });
  });

  it('is not enforced outside Enterprise', async () => {
    const policy = evaluateEffectiveModelAccessPolicy({
      ...context({}),
      organization: organization({ model_allow_list: [] }, 'teams'),
    });

    await expect(getEffectiveModelDecision(policy, 'new/model', catalogLookup)).resolves.toEqual({
      allowed: true,
    });
  });

  it('keeps models that bypass model policy exempt', async () => {
    const settings = { model_allow_list: [] };

    await expect(decide(settings, 'kilo-auto/frontier')).resolves.toEqual({ allowed: true });
    await expect(decide(settings, PRIVATE_MODEL)).resolves.toEqual({ allowed: true });
  });

  it('covers a public custom LLM like any catalog model, whatever providers it pins', async () => {
    await expect(decide({ model_allow_list: ['anthropic/claude'] }, PUBLIC_MODEL)).resolves.toEqual(
      {
        allowed: false,
        denialSource: 'organization_model',
      }
    );
    await expect(decide({ model_allow_list: [PUBLIC_MODEL] }, PUBLIC_MODEL)).resolves.toEqual({
      allowed: true,
    });
  });

  it('keeps the provider allow list as a separate gate', async () => {
    const settings = {
      model_allow_list: ['openai/gpt-4o', 'meta/llama'],
      provider_allow_list: ['azure'],
    };

    await expect(decide(settings, 'openai/gpt-4o')).resolves.toEqual({
      allowed: true,
      eligibleProviderRoutes: new Set(['azure']),
    });
    await expect(decide(settings, 'meta/llama')).resolves.toEqual({
      allowed: false,
      denialSource: 'organization_provider',
    });
  });

  describe('group policies', () => {
    const selected: OrganizationGroupPolicies = [
      {
        type: 'model_access',
        data: { mode: 'selected', model_allow_list: ['new/model'], provider_allow_list: [] },
      },
    ];

    it('lets a selected grant admit a model the organization list leaves out', async () => {
      await expect(
        decide({ model_allow_list: ['anthropic/claude'] }, 'new/model', {
          defaultPolicies: selected,
        })
      ).resolves.toEqual({ allowed: true });
      await expect(
        decide({ model_allow_list: ['anthropic/claude'] }, 'anthropic/claude', {
          defaultPolicies: selected,
        })
      ).resolves.toEqual({ allowed: false, denialSource: 'no_grant' });
    });

    it('applies the list to the organization baseline a group includes', async () => {
      const overrides = {
        defaultPolicies: selected,
        groups: [
          {
            id: GROUP_ID,
            policies: [
              { type: 'model_access', data: { mode: 'all' } },
            ] as OrganizationGroupPolicies,
          },
        ],
      };

      await expect(
        decide({ model_allow_list: ['anthropic/claude'] }, 'anthropic/claude', overrides)
      ).resolves.toEqual({ allowed: true });
      await expect(
        decide({ model_allow_list: ['anthropic/claude'] }, 'openai/o3', overrides)
      ).resolves.toEqual({
        allowed: false,
        denialSource: 'organization_model',
      });
    });
  });

  it('applies the list in the restrictions predicate', async () => {
    const restrictions = {
      requireModelInCurrentSnapshot: true,
      modelDenyList: [],
      modelAllowList: getEnforcedModelAllowList(
        organization({ model_allow_list: ['anthropic/claude'] })
      ),
      customLlmGrantee: { organizationId: ORG_ID, groupIds: [] },
    };
    const isAllowed = createAllowPredicateFromRestrictions(restrictions, catalogLookup);

    await expect(isAllowed('anthropic/claude')).resolves.toBe(true);
    await expect(isAllowed('new/model')).resolves.toBe(false);
    await expect(isAllowed(PRIVATE_MODEL)).resolves.toBe(true);
    // The derived deny list is not consulted while the allow list applies.
    await expect(
      createAllowPredicateFromRestrictions(
        { ...restrictions, modelDenyList: ['anthropic/claude'] },
        catalogLookup
      )('anthropic/claude')
    ).resolves.toBe(true);
  });

  /**
   * Deploying allow-list enforcement must not change any organization's access: every list the
   * sync maintains is the catalog minus the deny list, and for such a list every decision equals
   * the deny-list-only decision.
   */
  describe('equivalence with deny-list enforcement for a list equal to catalog minus deny list', () => {
    const catalogIds = Object.keys(CATALOG);
    const candidates = [
      ...catalogIds,
      'openai/gpt-4o:free',
      'not/in-catalog',
      'kilo-auto/frontier',
      PRIVATE_MODEL,
    ];
    const denyLists = [[], ['openai/o3'], ['openai/gpt-4o:free', 'not/in-catalog'], catalogIds];
    const providerAllowLists = [undefined, [], ['openai'], ['azure', 'deepinfra']];
    const groupPolicies: Array<Partial<OrganizationGroupPolicyContext>> = [
      {},
      {
        defaultPolicies: [
          {
            type: 'model_access',
            data: {
              mode: 'selected',
              model_allow_list: ['meta/llama'],
              provider_allow_list: ['anthropic'],
            },
          },
        ],
        groups: [
          {
            id: GROUP_ID,
            policies: [
              { type: 'model_access', data: { mode: 'all' } },
            ] as OrganizationGroupPolicies,
          },
        ],
      },
    ];

    it('decides every model the same way', async () => {
      for (const modelDenyList of denyLists) {
        const denied = new Set(modelDenyList.map(normalizeModelId));
        const modelAllowList = catalogIds.filter(modelId => !denied.has(modelId)).toSorted();
        for (const provider_allow_list of providerAllowLists) {
          for (const overrides of groupPolicies) {
            const legacy = { model_deny_list: modelDenyList, provider_allow_list };
            const withList = { ...legacy, model_allow_list: modelAllowList };
            for (const modelId of candidates) {
              const expected = await decide(legacy, modelId, overrides);
              await expect(decide(withList, modelId, overrides)).resolves.toEqual(expected);

              const restrictions = (settings: OrganizationSettings) =>
                createAllowPredicateFromRestrictions(
                  {
                    requireModelInCurrentSnapshot: true,
                    providerAllowList: settings.provider_allow_list,
                    modelDenyList: settings.model_deny_list ?? [],
                    modelAllowList: getEnforcedModelAllowList(organization(settings)),
                    customLlmGrantee: { organizationId: ORG_ID, groupIds: [] },
                  },
                  catalogLookup
                )(modelId);
              await expect(restrictions(withList)).resolves.toBe(await restrictions(legacy));
            }
          }
        }
      }
    });
  });
});
