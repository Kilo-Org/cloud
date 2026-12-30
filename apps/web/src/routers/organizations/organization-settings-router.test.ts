import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { organizationsSettingsRouter } from './organization-settings-router';
import { assertBalanceAlertRecipientsAllowed } from './balance-alert-recipients';
import { applySnapshotChangesAndAudit } from '@/lib/providers/openrouter/sync-providers';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  mutateOrganizationSettings,
  getOrganizationById,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { toStoredModelsByProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import { buildOpenRouterSnapshot as buildCatalogSnapshot } from '@/tests/helpers/openrouter-snapshot.helper';
import {
  type User,
  type Organization,
  auto_routing_custom_routers,
  modelsByProvider,
  organization_audit_logs,
  organization_group_memberships,
  organization_group_policy_settings,
  organization_groups,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as ByokOnlyProvidersModule from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import type * as ByokOnlyProvidersHelper from '@kilocode/web-shared/tests/helpers/byok-only-providers.helper';

jest.setTimeout(30_000);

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
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isReleaseToggleEnabled: jest.fn(async () => true),
}));

// The experimental-settings procedure only admits a fixed allowlist of organization
// ids. Point that allowlist at a throwaway organization so the procedure is testable.
jest.mock('@kilocode/app-shared/organizations', () => ({
  ...jest.requireActual('@kilocode/app-shared/organizations'),
  KILO_ORGANIZATION_ID: '3f1d8f7e-6a2b-4f0d-9a3c-0b6e5d4c2a10',
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => {
  return {
    getEnhancedOpenRouterModels: jest.fn(),
    getOpenRouterTranscriptionModels: jest.fn(async () => ({ data: [] })),
    buildAutoModelCatalogEntry: jest.fn(model => ({
      id: model.id,
      name: model.name,
      created: 0,
      description: model.description,
      architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'test' },
      top_provider: { is_moderated: false },
      pricing: { prompt: '0', completion: '0' },
      context_length: 8192,
    })),
  };
});

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    return {
      ...jest.requireActual(
        '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
      ),
      getProviderSlugsForModel: jest.fn(),
      getProviderSlugsForModels: jest.fn(),
    };
  }
);

import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { CLAUDE_SONNET_LATEST_MODEL_ALIAS } from '@kilocode/web-shared/lib/ai-gateway/latest-model-aliases';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { userHasCustomLlmAccess } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/access';
import * as organizationAutoModelLib from '@kilocode/web-shared/lib/organizations/organization-auto-model';
import type * as OrganizationAutoModelModule from '@kilocode/web-shared/lib/organizations/organization-auto-model';

// SWC makes ESM exports non-configurable, so `jest.spyOn` on the named
// exports fails; wrap them on the mocked modules instead.
jest.mock('@kilocode/web-shared/lib/organizations/organization-auto-model', () => {
  const actual = jest.requireActual<typeof OrganizationAutoModelModule>(
    '@kilocode/web-shared/lib/organizations/organization-auto-model'
  );
  return {
    ...actual,
    validateOrganizationAutoTarget: jest.fn(actual.validateOrganizationAutoTarget),
  };
});

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ settings: organizationsSettingsRouter }),
});

const actualOrganizationAutoModelLib = jest.requireActual<typeof OrganizationAutoModelModule>(
  '@kilocode/web-shared/lib/organizations/organization-auto-model'
);

async function storeCatalogSnapshot() {
  await db.insert(modelsByProvider).values({
    data: toStoredModelsByProvider(
      buildCatalogSnapshot([
        { slug: 'openai', models: ['openai/gpt-4o', 'openai/gpt-4.1'] },
        { slug: 'anthropic', models: ['anthropic/claude-3-opus'] },
        { slug: 'byok-only', models: ['byok/only-model'], byokOnly: true },
      ])
    ),
  });
}

async function clearCatalogSnapshots() {
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  await db.delete(modelsByProvider);
}

function makeTestOpenRouterModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: { input_modalities: [], output_modalities: [], tokenizer: 'test' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 8192,
  };
}

let owner: User;
let member: User;
let billingManager: User;
let testOrganization: Organization;
let orgWithSettings: Organization;
let orgWithModelDenyList: Organization;
const mockedGetEnhancedOpenRouterModels =
  getEnhancedOpenRouterModels as unknown as jest.MockedFunction<typeof getEnhancedOpenRouterModels>;
const mockedGetProviderSlugsForModel = getProviderSlugsForModel as unknown as jest.MockedFunction<
  typeof getProviderSlugsForModel
>;
const mockedGetProviderSlugsForModels = getProviderSlugsForModels as unknown as jest.MockedFunction<
  typeof getProviderSlugsForModels
>;

function providerSlugsForTestModel(modelId: string): Set<string> {
  const provider = {
    'anthropic/claude-3-opus': 'anthropic',
    'gpt-3.5-turbo': 'openai',
    'gpt-4': 'openai',
    'openai/gpt-4o': 'openai',
  }[normalizeModelId(modelId)];
  return provider ? new Set([provider]) : new Set();
}

describe('organizations settings trpc router', () => {
  beforeEach(() => {
    mockedGetProviderSlugsForModel.mockReset();
    // The lookup receives exact ids (e.g. `openai/gpt-4o:free`); this fixture
    // serves every variant from the same provider.
    mockedGetProviderSlugsForModel.mockImplementation(async modelId =>
      providerSlugsForTestModel(modelId)
    );
    mockedGetProviderSlugsForModels.mockReset();
    mockedGetProviderSlugsForModels.mockImplementation(async modelIds => {
      const providers = new Map<string, ReadonlySet<string>>();
      for (const modelId of modelIds) {
        providers.set(modelId, providerSlugsForTestModel(modelId));
      }
      return providers;
    });
    mockedGetEnhancedOpenRouterModels.mockReset();
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [
        makeTestOpenRouterModel('gpt-4'),
        makeTestOpenRouterModel('gpt-3.5-turbo'),
        makeTestOpenRouterModel('openai/gpt-4o'),
        makeTestOpenRouterModel('kilo-auto/balanced'),
        makeTestOpenRouterModel('kilo-auto/frontier'),
      ],
    } satisfies OpenRouterModelsResponse);
  });

  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-settings@example.com',
      google_user_name: 'Owner Settings User',
      is_admin: false,
    });

    member = await insertTestUser({
      google_user_email: 'member-settings@example.com',
      google_user_name: 'Member Settings User',
      is_admin: false,
    });

    billingManager = await insertTestUser({
      google_user_email: 'billing-settings@example.com',
      google_user_name: 'Billing Settings User',
      is_admin: false,
    });

    testOrganization = await createTestOrganization('No Settings', owner.id, 0, {}, false);

    orgWithSettings = await createTestOrganization(
      'Org With Settings',
      owner.id,
      0,
      {
        model_deny_list: ['claude-3'],
        provider_allow_list: ['openai'],
      },
      false
    );

    orgWithModelDenyList = await createTestOrganization(
      'Model Deny List',
      owner.id,
      0,
      { model_deny_list: ['gpt-3.5-turbo'] },
      false
    );

    await addUserToOrganization(testOrganization.id, member.id, 'member');
    await addUserToOrganization(testOrganization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(orgWithSettings.id, member.id, 'member');
    await addUserToOrganization(orgWithModelDenyList.id, member.id, 'member');
  });

  afterAll(async () => {
    for (const organization of [testOrganization, orgWithSettings, orgWithModelDenyList]) {
      await db.delete(organizations).where(eq(organizations.id, organization.id));
    }
  });

  describe('updateLocalSessionSync', () => {
    let organizationId: string;
    const originalVercelEnv = process.env.VERCEL_ENV;
    const originalVercelTargetEnv = process.env.VERCEL_TARGET_ENV;

    beforeEach(async () => {
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_TARGET_ENV = 'production';
      organizationId = (
        await createTestOrganization(
          'Local session sync policy',
          owner.id,
          0,
          { data_collection: 'deny' },
          true
        )
      ).id;
    });

    afterEach(async () => {
      if (originalVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = originalVercelEnv;
      if (originalVercelTargetEnv === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = originalVercelTargetEnv;
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    });

    function auditRows() {
      return db
        .select({
          action: organization_audit_logs.action,
          actor: organization_audit_logs.actor_id,
          message: organization_audit_logs.message,
          transactionId: sql<string>`xmin::text`,
        })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
    }

    async function policyRow() {
      const [row] = await db
        .select({ settings: organizations.settings, transactionId: sql<string>`xmin::text` })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      return row;
    }

    it('treats absence as allow and audits concurrent owner requests exactly once in the settings transaction', async () => {
      const { updateLocalSessionSync } = (await createCallerForRouter(testRouter, owner.id))
        .organizations.settings;
      const original = await policyRow();
      await expect(
        updateLocalSessionSync({ organizationId, localSessionSync: 'allow' })
      ).resolves.toEqual({
        localSessionSync: 'allow',
      });
      expect(await policyRow()).toEqual(original);
      expect(await auditRows()).toEqual([]);

      const disable = () => updateLocalSessionSync({ organizationId, localSessionSync: 'deny' });
      await expect(Promise.all([disable(), disable()])).resolves.toEqual([
        { localSessionSync: 'deny' },
        { localSessionSync: 'deny' },
      ]);
      const disabled = await policyRow();
      expect(disabled.settings).toEqual({ data_collection: 'deny', localSessionSync: 'deny' });
      expect(await auditRows()).toEqual([
        {
          action: 'organization.settings.change',
          actor: owner.id,
          message: 'Local v2 session sync: denied',
          transactionId: disabled.transactionId,
        },
      ]);

      await addUserToOrganization(organizationId, member.id, 'admin');
      const admin = await createCallerForRouter(testRouter, member.id);
      await expect(
        admin.organizations.settings.updateLocalSessionSync({
          organizationId,
          localSessionSync: 'allow',
        })
      ).resolves.toEqual({ localSessionSync: 'allow' });
      const enabled = await policyRow();
      expect(enabled.settings).toEqual({ data_collection: 'deny', localSessionSync: 'allow' });
      expect(await auditRows()).toContainEqual({
        action: 'organization.settings.change',
        actor: member.id,
        message: 'Local v2 session sync: allowed',
        transactionId: enabled.transactionId,
      });
    });

    it('refuses changes for an organization whose trial has expired', async () => {
      const { updateLocalSessionSync } = (await createCallerForRouter(testRouter, owner.id))
        .organizations.settings;
      await db
        .update(organizations)
        .set({ free_trial_end_at: '2020-01-01T00:00:00Z' })
        .where(eq(organizations.id, organizationId));
      await expect(
        updateLocalSessionSync({ organizationId, localSessionSync: 'deny' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect((await policyRow()).settings).not.toHaveProperty('localSessionSync');
      expect(await auditRows()).toEqual([]);
    });

    it('rejects nonmembers, ordinary members and billing managers', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);
      const disable = { organizationId, localSessionSync: 'deny' } as const;
      await expect(
        caller.organizations.settings.updateLocalSessionSync(disable)
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await addUserToOrganization(organizationId, member.id, 'member');
      await addUserToOrganization(organizationId, billingManager.id, 'billing_manager');
      const billing = await createCallerForRouter(testRouter, billingManager.id);
      for (const unauthorized of [caller, billing]) {
        await expect(
          unauthorized.organizations.settings.updateLocalSessionSync(disable)
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
        });
      }
      expect((await policyRow()).settings).not.toHaveProperty('localSessionSync');
      expect(await auditRows()).toEqual([]);
    });

    it('rejects unsupported values and refuses edits outside production', async () => {
      const { updateLocalSessionSync } = (await createCallerForRouter(testRouter, owner.id))
        .organizations.settings;
      // Non-TypeScript callers can supply arbitrary policy values.
      const unsupported = { organizationId, localSessionSync: 'off' } as unknown as Parameters<
        typeof updateLocalSessionSync
      >[0];
      await expect(updateLocalSessionSync(unsupported)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      });
      try {
        await expect(
          updateLocalSessionSync({ organizationId, localSessionSync: 'deny' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect((await policyRow()).settings).not.toHaveProperty('localSessionSync');
        expect(await auditRows()).toEqual([]);
      } finally {
        env.restore();
      }
    });

    it('allows edits by default on the production target', async () => {
      const { updateLocalSessionSync } = (await createCallerForRouter(testRouter, owner.id))
        .organizations.settings;
      await expect(
        updateLocalSessionSync({ organizationId, localSessionSync: 'deny' })
      ).resolves.toEqual({ localSessionSync: 'deny' });
      expect((await policyRow()).settings.localSessionSync).toBe('deny');
    });

    it('repairs an explicit JSON null stored in localSessionSync when saving allow', async () => {
      await db.execute(
        sql`UPDATE organizations SET settings = jsonb_set(settings, '{localSessionSync}', 'null'::jsonb) WHERE id = ${organizationId}`
      );
      const { updateLocalSessionSync } = (await createCallerForRouter(testRouter, owner.id))
        .organizations.settings;
      await expect(
        updateLocalSessionSync({ organizationId, localSessionSync: 'allow' })
      ).resolves.toEqual({ localSessionSync: 'allow' });
      const repaired = await policyRow();
      expect(repaired.settings).toEqual({ data_collection: 'deny', localSessionSync: 'allow' });
      expect(await auditRows()).toEqual([
        {
          action: 'organization.settings.change',
          actor: owner.id,
          message: 'Local v2 session sync: allowed',
          transactionId: repaired.transactionId,
        },
      ]);
    });
  });

  describe('updateAllowLists procedure', () => {
    it('should update provider allow list and model deny list for organization owner', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: testOrganization.id,
        model_deny_list: ['gpt-4', 'gpt-3.5-turbo', 'claude-3'],
        provider_allow_list: ['openai', 'anthropic'],
      });

      expect(result.settings.model_deny_list).toEqual(['gpt-4', 'gpt-3.5-turbo', 'claude-3']);
      expect(result.settings.provider_allow_list).toEqual(['openai', 'anthropic']);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.model_deny_list).toEqual(['gpt-4', 'gpt-3.5-turbo', 'claude-3']);
      expect(updatedOrg?.settings?.provider_allow_list).toEqual(['openai', 'anthropic']);
    });

    it('should clear default_model if it is in the new model_deny_list', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(orgWithSettings.id, () => ({
        default_model: 'openai/gpt-4o',
        model_deny_list: [],
        provider_allow_list: ['openai'],
      }));

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: orgWithSettings.id,
        model_deny_list: ['openai/gpt-4o'],
      });

      expect(result.settings.default_model).toBeUndefined();

      const updatedOrg = await getOrganizationById(orgWithSettings.id);
      expect(updatedOrg?.settings?.default_model).toBeUndefined();
    });

    it('should clear default_model if its provider is removed from provider_allow_list', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(orgWithSettings.id, () => ({
        default_model: 'openai/gpt-4o',
        model_deny_list: [],
        provider_allow_list: ['openai'],
      }));
      mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: orgWithSettings.id,
        provider_allow_list: ['anthropic'],
      });

      expect(result.settings.default_model).toBeUndefined();
    });

    it('should not clear default_model if it is not denied and provider remains allowed', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const orgWithDefault = await createTestOrganization(
        'Org With Default Model',
        owner.id,
        0,
        {
          default_model: 'openai/gpt-4o',
          model_deny_list: [],
          provider_allow_list: ['openai'],
        },
        false
      );

      mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: orgWithDefault.id,
        model_deny_list: ['anthropic/claude-3-opus'],
      });

      expect(result.settings.default_model).toBe('openai/gpt-4o');

      const updatedOrg = await getOrganizationById(orgWithDefault.id);
      expect(updatedOrg?.settings?.default_model).toBe('openai/gpt-4o');
    });

    it('should throw UNAUTHORIZED error for non-existent organization', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const nonExistentId = randomUUID();

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: nonExistentId,
          model_deny_list: ['gpt-4'],
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    it('should throw UNAUTHORIZED error for non-owner users', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: testOrganization.id,
          model_deny_list: ['gpt-4'],
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('rejects billing managers changing model policy', async () => {
      const caller = await createCallerForRouter(testRouter, billingManager.id);

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: testOrganization.id,
          model_deny_list: ['gpt-4'],
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should validate input schema', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: 'invalid-uuid',
          model_deny_list: ['gpt-4'],
        })
      ).rejects.toThrow();
    });

    it('should update partial settings', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(testOrganization.id, () => ({
        model_deny_list: ['gpt-4', 'gpt-3.5-turbo'],
        provider_allow_list: ['openai'],
      }));

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: testOrganization.id,
        provider_allow_list: ['openai', 'anthropic'],
      });

      expect(result.settings.provider_allow_list).toEqual(['openai', 'anthropic']);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.model_deny_list).toEqual(['gpt-4', 'gpt-3.5-turbo']);
      expect(updatedOrg?.settings?.provider_allow_list).toEqual(['openai', 'anthropic']);
    });

    it('should deduplicate model_deny_list and provider_allow_list entries', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: testOrganization.id,
        model_deny_list: ['gpt-4', 'gpt-4', 'gpt-3.5-turbo', 'gpt-4', 'claude-3'],
        provider_allow_list: ['openai', 'openai', 'anthropic', 'openai'],
      });

      expect(result.settings.model_deny_list).toEqual(['gpt-4', 'gpt-3.5-turbo', 'claude-3']);
      expect(result.settings.provider_allow_list).toEqual(['openai', 'anthropic']);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.model_deny_list).toEqual(['gpt-4', 'gpt-3.5-turbo', 'claude-3']);
      expect(updatedOrg?.settings?.provider_allow_list).toEqual(['openai', 'anthropic']);
    });

    it('should store provider_allow_list in canonical provider slug form', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: testOrganization.id,
        provider_allow_list: ['OpenAI', 'openai', ' anthropic/vertex ', '  '],
      });

      expect(result.settings.provider_allow_list).toEqual(['openai', 'anthropic']);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.provider_allow_list).toEqual(['openai', 'anthropic']);
    });

    describe('model_allow_list', () => {
      let allowListOrg: Organization;

      beforeEach(async () => {
        allowListOrg = await createTestOrganization('Allow List Org', owner.id, 0, {}, false);
      });

      afterEach(clearCatalogSnapshots);
      afterEach(async () => {
        await db.delete(organizations).where(eq(organizations.id, allowListOrg.id));
      });

      async function auditMessages() {
        const rows = await db
          .select({ message: organization_audit_logs.message })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, allowListOrg.id));
        return rows.map(row => row.message);
      }

      it.each([
        { model_changes: { enable: ['openai/gpt-4o:free', 'openai/gpt-4o'], disable: [] } },
        { model_allow_list: ['openai/gpt-4o'] },
      ])('only enables and audits explicit selections from deny-all: %j', async request => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({ model_allow_list: [] }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          ...request,
        });

        expect(result.settings).not.toHaveProperty('model_allow_list');
        expect(result.settings.model_deny_list?.toSorted()).toEqual([
          'anthropic/claude-3-opus',
          'openai/gpt-4.1',
        ]);
        expect(await auditMessages()).toEqual(['Allowed models: openai/gpt-4o']);
      });

      it('audits only manual enables when pending models also become unrestricted', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['openai/gpt-4.1'],
          provider_allow_list: ['openai'],
          disable_openrouter: true,
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_changes: { enable: ['openai/gpt-4o:free'], disable: [] },
        });

        expect(result.settings).toEqual({
          model_deny_list: [],
          provider_allow_list: ['openai'],
          disable_openrouter: true,
        });
        expect((await getOrganizationById(allowListOrg.id))?.settings).toEqual(result.settings);
        expect(await auditMessages()).toEqual(['Allowed models: openai/gpt-4o']);
      });

      it('audits normalized access changes despite stale denials and catalog churn', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          disable_new_models: true,
          model_allow_list: ['openai/gpt-4o:free', 'openai/gpt-4.1:free', 'retired/model'],
          model_deny_list: ['openai/gpt-4o', 'openai/gpt-4.1'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_changes: { enable: ['openai/gpt-4.1'], disable: ['openai/gpt-4o'] },
        });

        expect(result.settings.model_allow_list).toEqual(['openai/gpt-4.1', 'retired/model']);
        expect(await auditMessages()).toEqual(['Denied models: openai/gpt-4o']);
      });

      it('audits explicit disables of retired models but not automatic removals', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['retired/disabled', 'retired/untouched', 'openai/gpt-4o'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);
        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_changes: { enable: [], disable: ['retired/disabled:free'] },
        });
        expect(result.settings.model_deny_list).toEqual(['retired/disabled']);
        expect(await auditMessages()).toEqual(['Denied models: retired/disabled']);
      });

      it('audits a pending model explicitly disabled before auto-enable', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['openai/gpt-4o'],
          model_deny_list: ['anthropic/claude-3-opus'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_changes: {
            enable: [],
            disable: ['openai/gpt-4.1:free', 'anthropic/claude-3-opus'],
          },
        });

        expect(await auditMessages()).toEqual(['Denied models: openai/gpt-4.1']);
      });

      it('audits an explicit approval without materializing every other denial', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          disable_new_models: true,
          model_allow_list: [],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_allow_list: ['openai/gpt-4o'],
        });

        expect(result.settings.model_allow_list).toEqual(['openai/gpt-4o']);
        expect(result.settings).not.toHaveProperty('model_deny_list');
        expect(await auditMessages()).toEqual(['Allowed models: openai/gpt-4o']);
      });

      it('stores only normalized denials and provider restrictions on a deny-list save', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['legacy/model'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_deny_list: ['openai/gpt-4o:free', 'not/in-catalog'],
          provider_allow_list: ['anthropic'],
        });

        expect(result.settings).toEqual({
          model_deny_list: ['openai/gpt-4o', 'not/in-catalog'],
          provider_allow_list: ['anthropic'],
        });
        const updatedOrg = await getOrganizationById(allowListOrg.id);
        expect(updatedOrg?.settings).toEqual(result.settings);
        expect(await auditMessages()).toEqual([
          'Denied models: openai/gpt-4o; Allowed providers: anthropic',
        ]);
      });

      it('keeps inheriting the catalog when the last denials are cleared', async () => {
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);
        await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_deny_list: ['openai/gpt-4o', 'anthropic/claude-3-opus'],
        });

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_deny_list: [],
        });

        expect(result.settings).not.toHaveProperty('model_allow_list');
        expect((await getOrganizationById(allowListOrg.id))?.settings).toEqual({
          model_deny_list: [],
        });
        expect(await auditMessages()).toContain(
          'Allowed models: anthropic/claude-3-opus, openai/gpt-4o'
        );
      });

      it('stores an explicit empty allow list as deny-all, including pending additions', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['openai/gpt-4o'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);
        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_allow_list: [],
        });

        expect(result.settings.model_allow_list).toEqual([]);
        expect((await getOrganizationById(allowListOrg.id))?.settings.model_allow_list).toEqual([]);
      });

      it('leaves the allow list alone when only the provider allow list is written', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_deny_list: ['openai/gpt-4o'],
          model_allow_list: ['openai/gpt-4.1'],
          provider_allow_list: ['anthropic'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          provider_allow_list: ['openai'],
        });

        expect(result.settings.model_allow_list).toEqual(['openai/gpt-4.1']);
        expect(await auditMessages()).toEqual([
          'Allowed providers: openai; Disallowed providers: anthropic',
        ]);
      });

      it('takes an allow list sent alone and derives the deny list', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_deny_list: ['not/in-catalog', 'openai/gpt-4o:free'],
        }));
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_allow_list: ['openai/gpt-4o:free', 'anthropic/claude-3-opus'],
        });

        expect(result.settings).toEqual({
          model_deny_list: ['not/in-catalog', 'openai/gpt-4.1'],
        });
        expect(await auditMessages()).toEqual([
          'Denied models: openai/gpt-4.1; Allowed models: openai/gpt-4o',
        ]);
      });

      describe('with disable_new_models', () => {
        const policySettings = {
          disable_new_models: true,
          model_deny_list: ['anthropic/claude-3-opus'],
          model_allow_list: ['openai/gpt-4o'],
        };

        it.each([
          { model_allow_list: ['openai/gpt-4o'] },
          { model_deny_list: ['offline/model:free'] },
        ])('audits revoking a temporarily unavailable approval via %j', async request => {
          await mutateOrganizationSettings(allowListOrg.id, () => ({
            disable_new_models: true,
            model_allow_list: ['offline/model', 'openai/gpt-4o'],
          }));
          await storeCatalogSnapshot();
          const caller = await createCallerForRouter(testRouter, owner.id);
          const result = await caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            ...request,
          });
          expect(result.settings.model_allow_list).toEqual(['openai/gpt-4o']);
          expect(result.settings.model_deny_list).toEqual(['offline/model']);
          expect(await auditMessages()).toEqual(['Denied models: offline/model']);
        });

        it('applies only the changes a form made', async () => {
          await mutateOrganizationSettings(allowListOrg.id, () => policySettings);
          await storeCatalogSnapshot();
          const caller = await createCallerForRouter(testRouter, owner.id);

          // openai/gpt-4.1 joined the catalog after the form loaded. The deny list is what older
          // servers apply; this one takes the changes.
          const result = await caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_changes: { enable: ['anthropic/claude-3-opus'], disable: ['openai/gpt-4o'] },
            model_deny_list: ['openai/gpt-4o'],
          });

          expect(result.settings).toEqual({
            disable_new_models: true,
            model_allow_list: ['anthropic/claude-3-opus'],
          });
          expect(await auditMessages()).toEqual([
            'Denied models: openai/gpt-4o; Allowed models: anthropic/claude-3-opus',
          ]);
        });

        it('does not let repeated saves from a stale form enable a model the policy disabled', async () => {
          await mutateOrganizationSettings(allowListOrg.id, () => policySettings);
          await storeCatalogSnapshot();
          const caller = await createCallerForRouter(testRouter, owner.id);

          // The form shows openai/gpt-4.1, new since it loaded, as enabled; the admin only changes
          // providers, twice.
          for (let save = 0; save < 2; save++) {
            await caller.organizations.settings.updateAllowLists({
              organizationId: allowListOrg.id,
              provider_allow_list: ['openai'],
            });
            await caller.organizations.settings.updateAllowLists({
              organizationId: allowListOrg.id,
              model_changes: { enable: [], disable: [] },
              model_deny_list: ['anthropic/claude-3-opus'],
            });
          }

          expect((await getOrganizationById(allowListOrg.id))?.settings).toEqual({
            disable_new_models: true,
            provider_allow_list: ['openai'],
            model_allow_list: ['openai/gpt-4o'],
          });
        });

        it('never approves a returning model omitted from a stale legacy deny save', async () => {
          const publish = (...models: string[]) =>
            applySnapshotChangesAndAudit({
              providers: buildCatalogSnapshot([{ slug: 'openai', models }]),
            });
          const pinned = { disable_new_models: true, model_allow_list: ['openai/gpt-4o'] };
          await mutateOrganizationSettings(allowListOrg.id, () => pinned);
          await publish('openai/gpt-4o', 'openai/gpt-4.1');
          await publish('openai/gpt-4o');
          expect((await getOrganizationById(allowListOrg.id))?.settings.model_deny_list).toEqual([
            'openai/gpt-4.1',
          ]);
          await publish('openai/gpt-4o', 'openai/gpt-4.1:free');
          const caller = await createCallerForRouter(testRouter, owner.id);

          const result = await caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_deny_list: [],
          });

          expect(result.settings).toEqual(pinned);
        });

        it('clears a default model that is no longer on the allow list', async () => {
          await mutateOrganizationSettings(allowListOrg.id, () => ({
            ...policySettings,
            default_model: 'openai/gpt-4o',
          }));
          await storeCatalogSnapshot();
          mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));
          const caller = await createCallerForRouter(testRouter, owner.id);

          const result = await caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_allow_list: ['anthropic/claude-3-opus'],
          });

          expect(result.settings.model_allow_list).toEqual(['anthropic/claude-3-opus']);
          expect(result.settings.default_model).toBeUndefined();
        });
      });

      it('rejects a default model that is not on the allow list, even when it is not denied', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_allow_list: ['anthropic/claude-3-opus'],
        }));
        mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateDefaultModel({
            organizationId: allowListOrg.id,
            default_model: 'openai/gpt-4o',
          })
        ).rejects.toThrow(
          "Default model 'openai/gpt-4o' is not in the organization's allowed models list"
        );
      });

      it('rejects an allow list sent alone when there is no snapshot', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_allow_list: ['openai/gpt-4o'],
          })
        ).rejects.toThrow('Model and provider catalog has not been synchronized.');
      });

      it.each([
        { model_allow_list: [] },
        { model_allow_list: ['stale/model'] },
        { disable_new_models: true },
      ])('does not broaden %j when a model edit lacks a snapshot', async settings => {
        await mutateOrganizationSettings(allowListOrg.id, () => settings);
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_deny_list: [],
            provider_allow_list: ['openai'],
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect((await getOrganizationById(allowListOrg.id))?.settings).toEqual(settings);
        expect(await auditMessages()).toEqual([]);
      });

      it('rejects a model edit when a snapshot has no routable models', async () => {
        await db.insert(modelsByProvider).values({
          data: toStoredModelsByProvider(
            buildCatalogSnapshot([{ slug: 'byok-only', models: ['byok/model'], byokOnly: true }])
          ),
        });
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateAllowLists({
            organizationId: allowListOrg.id,
            model_deny_list: [],
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect((await getOrganizationById(allowListOrg.id))?.settings).toEqual({});
        expect(await auditMessages()).toEqual([]);
      });

      it('can still update a deny-only baseline when there is no snapshot', async () => {
        await mutateOrganizationSettings(allowListOrg.id, () => ({
          model_deny_list: ['openai/gpt-4.1:free', 'anthropic/claude-3-opus'],
        }));
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateAllowLists({
          organizationId: allowListOrg.id,
          model_deny_list: ['openai/gpt-4o:free', 'openai/gpt-4.1'],
        });

        expect(result.settings.model_allow_list).toBeUndefined();
        const updatedOrg = await getOrganizationById(allowListOrg.id);
        expect(updatedOrg?.settings).not.toHaveProperty('model_allow_list');
        expect(await auditMessages()).toEqual([
          'Denied models: openai/gpt-4o; Allowed models: anthropic/claude-3-opus',
        ]);
      });
    });
  });

  describe('listAvailableModels procedure', () => {
    function makeOpenRouterModel(id: string): OpenRouterCatalogModel {
      return {
        id,
        name: id,
        created: 0,
        description: '',
        architecture: {
          input_modalities: [],
          output_modalities: [],
          tokenizer: 'test',
        },
        top_provider: {
          is_moderated: false,
        },
        pricing: {
          prompt: '0',
          completion: '0',
        },
        context_length: 8192,
      };
    }

    it('lists only the requested organization routers for fallback and custom-mode pickers', async () => {
      const organization = await createTestOrganization('Router catalog', owner.id, 0, {}, false);
      const otherOrganization = await createTestOrganization(
        'Other router catalog',
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(organization.id, member.id, 'member');
      const personalSlug = `personal-${randomUUID()}`;
      const gatewayModel = 'openai/gpt-4o';
      const routerSettings = {
        name: 'Coding',
        base_router: 'efficient' as const,
        mode: 'cost_per_accuracy' as const,
        entries: [{ kind: 'gateway' as const, model: gatewayModel }],
        default_entry_key: `gateway:${gatewayModel}`,
      };
      await db.insert(auto_routing_custom_routers).values([
        { ...routerSettings, slug: 'coding', owned_by_organization_id: organization.id },
        { ...routerSettings, slug: 'other', owned_by_organization_id: otherOrganization.id },
        { ...routerSettings, slug: personalSlug, owned_by_user_id: member.id },
      ]);

      try {
        const caller = await createCallerForRouter(testRouter, member.id);
        const result = await caller.organizations.settings.listAvailableModels({
          organizationId: organization.id,
        });

        expect(result.data.filter(model => model.id.startsWith('kilo-auto/custom/'))).toEqual([
          expect.objectContaining({
            id: 'kilo-auto/custom/org/coding',
            autoRouting: { models: [gatewayModel] },
          }),
        ]);
      } finally {
        await db
          .delete(auto_routing_custom_routers)
          .where(eq(auto_routing_custom_routers.slug, personalSlug));
        await db.delete(organizations).where(eq(organizations.id, organization.id));
        await db.delete(organizations).where(eq(organizations.id, otherOrganization.id));
      }
    });

    it('includes group-only custom LLMs only for members of an allowed group', async () => {
      const organization = await createTestOrganization(
        'Custom LLM Group Access',
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(organization.id, member.id, 'member');
      const [group] = await db
        .insert(organization_groups)
        .values({
          organization_id: organization.id,
          name: `Custom LLM ${randomUUID()}`,
        })
        .returning();
      await db.insert(organization_group_memberships).values({
        organization_id: organization.id,
        group_id: group.id,
        kilo_user_id: member.id,
      });

      const publicId = `kilo-internal/group-only-${randomUUID()}`;
      const definition = {
        internal_id: 'group-only-upstream',
        display_name: 'Group-only custom LLM',
        context_length: 128_000,
        max_completion_tokens: 4096,
        base_url: 'https://example.com/v1',
        organization_ids: [],
        group_ids: [group.id],
      };
      await insertCustomLlmForTest(publicId, definition);

      try {
        await expect(userHasCustomLlmAccess(definition, organization.id, member.id)).resolves.toBe(
          true
        );
        await expect(userHasCustomLlmAccess(definition, organization.id, owner.id)).resolves.toBe(
          false
        );

        const memberCaller = await createCallerForRouter(testRouter, member.id);
        const memberResult = await memberCaller.organizations.settings.listAvailableModels({
          organizationId: organization.id,
        });
        const ownerCaller = await createCallerForRouter(testRouter, owner.id);
        const ownerResult = await ownerCaller.organizations.settings.listAvailableModels({
          organizationId: organization.id,
        });

        expect(memberResult.data.some(model => model.id === publicId)).toBe(true);
        expect(ownerResult.data.some(model => model.id === publicId)).toBe(false);
      } finally {
        await deleteCustomLlmForTest(publicId);
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });

    it('excludes models outside the snapshot without configured restrictions', async () => {
      const organization = await createTestOrganization(
        'Snapshot-only Enterprise',
        owner.id,
        0,
        {},
        false
      );
      await addUserToOrganization(organization.id, member.id, 'member');
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel('openai/gpt-4o'), makeOpenRouterModel('openrouter/free')],
      } satisfies OpenRouterModelsResponse);

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: organization.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['openai/gpt-4o']);
    });

    it('excludes latest aliases denied by model policy', async () => {
      const organization = await createTestOrganization(
        'Latest Alias Enterprise',
        owner.id,
        0,
        { model_deny_list: [CLAUDE_SONNET_LATEST_MODEL_ALIAS] },
        false
      );
      await addUserToOrganization(organization.id, member.id, 'member');
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [makeOpenRouterModel(CLAUDE_SONNET_LATEST_MODEL_ALIAS)],
      } satisfies OpenRouterModelsResponse);

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: organization.id,
      });

      expect(result.data).toEqual([]);
    });

    it('should exclude models in model_deny_list for enterprise orgs', async () => {
      const openRouterModelsResponse = {
        data: [
          makeOpenRouterModel('openai/gpt-4o'),
          makeOpenRouterModel('openai/gpt-4o:free'),
          makeOpenRouterModel('anthropic/claude-3-opus'),
        ],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);

      const orgWithDenyList = await createTestOrganization(
        'Model Deny List',
        owner.id,
        0,
        { model_deny_list: ['openai/gpt-4o'] },
        false
      );
      await addUserToOrganization(orgWithDenyList.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: orgWithDenyList.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['anthropic/claude-3-opus']);
    });

    it('should include new models from allowed providers when they are not denied', async () => {
      const openRouterModelsResponse = {
        data: [makeOpenRouterModel('openai/gpt-4o'), makeOpenRouterModel('openai/gpt-4.2')],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);
      mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));

      const orgWithProviderAllowList = await createTestOrganization(
        'Provider Allow List',
        owner.id,
        0,
        {
          provider_allow_list: ['openai'],
        },
        false
      );
      await addUserToOrganization(orgWithProviderAllowList.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: orgWithProviderAllowList.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['openai/gpt-4o', 'openai/gpt-4.2']);
    });

    it('should exclude models only offered by providers absent from provider_allow_list', async () => {
      const openRouterModelsResponse = {
        data: [makeOpenRouterModel('openai/gpt-4o'), makeOpenRouterModel('baidu/ernie')],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);
      mockedGetProviderSlugsForModel.mockImplementation(async modelId => {
        if (modelId === 'openai/gpt-4o') return new Set(['openai']);
        if (modelId === 'baidu/ernie') return new Set(['baidu-qianfan']);
        return new Set();
      });

      const orgWithProviderAllowList = await createTestOrganization(
        'Provider Allow List',
        owner.id,
        0,
        {
          provider_allow_list: ['openai'],
        },
        false
      );
      await addUserToOrganization(orgWithProviderAllowList.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: orgWithProviderAllowList.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['openai/gpt-4o']);
    });

    describe('member-scoped provider metadata', () => {
      const modelId = 'anthropic/test-model';
      let organizationId: string;

      beforeEach(() => {
        const providers = ['anthropic', 'amazon-bedrock'];
        mockedGetEnhancedOpenRouterModels.mockResolvedValue({
          data: [{ ...makeOpenRouterModel(modelId), inference_provider_ids: providers }],
        });
        mockedGetProviderSlugsForModel.mockResolvedValue(new Set(providers));
      });

      afterEach(async () => {
        await db.delete(organizations).where(eq(organizations.id, organizationId));
      });

      async function createOrganizationWithProviderGrant(
        defaultMode: 'none' | 'all',
        provider: string,
        settings: Organization['settings'] = {}
      ) {
        const organization = await createTestOrganization(
          'Member Provider Policy',
          owner.id,
          0,
          settings,
          false
        );
        organizationId = organization.id;
        await addUserToOrganization(organizationId, member.id, 'member');
        await db
          .update(organization_group_policy_settings)
          .set({ default_policies: [{ type: 'model_access', data: { mode: defaultMode } }] })
          .where(eq(organization_group_policy_settings.organization_id, organizationId));
        const [group] = await db
          .insert(organization_groups)
          .values({
            organization_id: organizationId,
            name: 'Provider Grant',
            policies: [
              {
                type: 'model_access',
                data: { mode: 'selected', model_allow_list: [], provider_allow_list: [provider] },
              },
            ],
          })
          .returning({ id: organization_groups.id });
        await db.insert(organization_group_memberships).values({
          organization_id: organizationId,
          group_id: group.id,
          kilo_user_id: member.id,
        });
      }

      it('scopes providers to the group grant when default access is none', async () => {
        await createOrganizationWithProviderGrant('none', 'anthropic');
        const caller = await createCallerForRouter(testRouter, member.id);

        const scoped = await caller.organizations.settings.listAvailableModels({
          organizationId,
          scopeProvidersToMember: true,
        });
        const unscoped = await caller.organizations.settings.listAvailableModels({
          organizationId,
        });

        expect(scoped.data.find(model => model.id === modelId)?.inference_provider_ids).toEqual([
          'anthropic',
        ]);
        expect(unscoped.data.find(model => model.id === modelId)?.inference_provider_ids).toEqual([
          'anthropic',
          'amazon-bedrock',
        ]);
      });

      it('adds the group-granted provider to the organization baseline', async () => {
        await createOrganizationWithProviderGrant('all', 'amazon-bedrock', {
          provider_allow_list: ['anthropic'],
        });
        const memberCaller = await createCallerForRouter(testRouter, member.id);
        const ownerCaller = await createCallerForRouter(testRouter, owner.id);
        const input = { organizationId, scopeProvidersToMember: true };

        const scopedMember = await memberCaller.organizations.settings.listAvailableModels(input);
        const scopedOwner = await ownerCaller.organizations.settings.listAvailableModels(input);

        expect(
          scopedMember.data.find(model => model.id === modelId)?.inference_provider_ids?.toSorted()
        ).toEqual(['amazon-bedrock', 'anthropic']);
        expect(
          scopedOwner.data.find(model => model.id === modelId)?.inference_provider_ids
        ).toEqual(['anthropic']);
      });
    });

    it('should include Organization Auto only for enabled enterprise organizations', async () => {
      const openRouterModelsResponse = {
        data: [makeOpenRouterModel('openai/gpt-4o')],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);
      const organization = await createTestOrganization(
        'Organization Auto Catalog',
        owner.id,
        0,
        {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: {},
            fallback_model: 'kilo-auto/balanced',
          },
        },
        false
      );
      await addUserToOrganization(organization.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: organization.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['openai/gpt-4o', 'kilo-auto/org']);
    });

    it('should return all models for a non-enterprise org even if access settings are set', async () => {
      const openRouterModelsResponse = {
        data: [
          makeOpenRouterModel('openai/gpt-4o'),
          makeOpenRouterModel('anthropic/claude-3-opus'),
        ],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);

      const teamsOrg = await createTestOrganization(
        'Teams Org With Policy',
        owner.id,
        0,
        { model_deny_list: ['openai/gpt-4o'], provider_allow_list: ['anthropic'] },
        true
      );
      await addUserToOrganization(teamsOrg.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: teamsOrg.id,
      });

      expect(result.data.map(model => model.id)).toEqual([
        'openai/gpt-4o',
        'anthropic/claude-3-opus',
      ]);
    });

    it('should exclude data-collection-required models for teams orgs that deny collection', async () => {
      const openRouterModelsResponse = {
        data: [
          makeOpenRouterModel('openai/gpt-4o'),
          {
            ...makeOpenRouterModel('openai/gpt-4o:free'),
            mayTrainOnYourPrompts: true,
          },
        ],
      } satisfies OpenRouterModelsResponse;

      mockedGetEnhancedOpenRouterModels.mockResolvedValue(openRouterModelsResponse);

      const teamsOrg = await createTestOrganization(
        'Teams Org Denying Data Collection',
        owner.id,
        0,
        { data_collection: 'deny' },
        true
      );
      await addUserToOrganization(teamsOrg.id, member.id, 'member');

      const caller = await createCallerForRouter(testRouter, member.id);
      const result = await caller.organizations.settings.listAvailableModels({
        organizationId: teamsOrg.id,
      });

      expect(result.data.map(model => model.id)).toEqual(['openai/gpt-4o']);
    });
  });

  describe('updateDefaultModel procedure', () => {
    it('should update default model when it is not denied', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(orgWithSettings.id, () => ({
        model_deny_list: ['claude-3'],
      }));

      const result = await caller.organizations.settings.updateDefaultModel({
        organizationId: orgWithSettings.id,
        default_model: 'gpt-4',
      });

      expect(result.settings.default_model).toBe('gpt-4');

      const updatedOrg = await getOrganizationById(orgWithSettings.id);
      expect(updatedOrg?.settings?.default_model).toBe('gpt-4');
    });

    it('preloads only provider slugs when setting a default model', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetProviderSlugsForModels.mockClear();
      mockedGetProviderSlugsForModel.mockClear();

      await caller.organizations.settings.updateDefaultModel({
        organizationId: orgWithSettings.id,
        default_model: 'gpt-4',
      });

      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
      expect(mockedGetProviderSlugsForModels).toHaveBeenCalledTimes(1);
      expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
    });

    it('skips preloading catalog lookups when clearing the default model', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetProviderSlugsForModels.mockClear();
      mockedGetProviderSlugsForModel.mockClear();

      await caller.organizations.settings.updateDefaultModel({
        organizationId: orgWithSettings.id,
        default_model: null,
      });

      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
      expect(mockedGetProviderSlugsForModels).not.toHaveBeenCalled();
      expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
    });

    it('preserves an exact catalog variant when setting the default model', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const freshOrg = await createTestOrganization('Variant Default Org', owner.id, 0, {}, false);
      mockedGetEnhancedOpenRouterModels.mockResolvedValue({
        data: [
          makeTestOpenRouterModel('openai/gpt-4o'),
          makeTestOpenRouterModel('openai/gpt-4o:free'),
        ],
      } satisfies OpenRouterModelsResponse);

      const result = await caller.organizations.settings.updateDefaultModel({
        organizationId: freshOrg.id,
        default_model: 'openai/gpt-4o:free',
      });

      expect(result.settings.default_model).toBe('openai/gpt-4o:free');
    });

    it('should reject default_model if it is in the deny list', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateDefaultModel({
          organizationId: orgWithModelDenyList.id,
          default_model: 'gpt-3.5-turbo',
        })
      ).rejects.toThrow(
        "Default model 'gpt-3.5-turbo' is not in the organization's allowed models list"
      );
    });

    it('rejects models outside the snapshot when no access policy is configured', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(testOrganization.id, () => ({
        data_collection: 'allow',
      }));

      await expect(
        caller.organizations.settings.updateDefaultModel({
          organizationId: testOrganization.id,
          default_model: 'openrouter/free',
        })
      ).rejects.toThrow(
        "Default model 'openrouter/free' is not in the organization's allowed models list"
      );
    });

    it('keeps kilo-auto/balanced defaults exempt from Enterprise model restrictions', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateDefaultModel({
        organizationId: orgWithModelDenyList.id,
        default_model: 'kilo-auto/balanced',
      });

      expect(result.settings.default_model).toBe('kilo-auto/balanced');
    });

    it('keeps custom LLM defaults exempt when the custom LLM is granted to the organization', async () => {
      const modelId = `acme/private-${randomUUID()}`;
      await insertCustomLlmForTest(
        modelId,
        customLlmDefinition({ organization_ids: [orgWithModelDenyList.id] })
      );
      try {
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateDefaultModel({
          organizationId: orgWithModelDenyList.id,
          default_model: modelId,
        });

        expect(result.settings.default_model).toBe(modelId);
      } finally {
        await deleteCustomLlmForTest(modelId);
      }
    });

    it('applies Enterprise model restrictions to a custom LLM granted to another organization', async () => {
      const modelId = `acme/private-${randomUUID()}`;
      await insertCustomLlmForTest(modelId, customLlmDefinition({ organization_ids: [] }));
      try {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateDefaultModel({
            organizationId: orgWithModelDenyList.id,
            default_model: modelId,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      } finally {
        await deleteCustomLlmForTest(modelId);
      }
    });

    it('should throw UNAUTHORIZED error for non-owner users', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.updateDefaultModel({
          organizationId: testOrganization.id,
          default_model: 'gpt-4',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });
  });

  describe('Organization Auto procedures', () => {
    it('enables Organization Auto and preserves its default route settings', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: testOrganization.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });

      expect(result.settings.default_model).toBe('kilo-auto/org');
      expect(result.settings.org_auto_model).toEqual({
        routes: {},
        fallback_model: 'kilo-auto/balanced',
      });
    });

    it('resets an active Organization Auto default to the global default', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization('Active Auto Org', owner.id, 0, {}, false);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: autoOrg.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: autoOrg.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });

      const result = await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: autoOrg.id,
        behavior: 'global',
      });

      expect(result.settings.default_model).toBeUndefined();
      expect(result.settings.org_auto_model).toEqual({
        routes: { code: 'kilo-auto/frontier' },
        fallback_model: 'kilo-auto/balanced',
      });
      const auditLogs = await db.query.organization_audit_logs.findMany({
        where: eq(organization_audit_logs.organization_id, autoOrg.id),
      });
      expect(auditLogs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message:
              'Disabled Organization Auto and reset organization default model to global default.',
          }),
        ])
      );
    });

    it('rejects auto tiers when the organization has an active model policy', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const restrictedOrg = await createTestOrganization(
        'Restricted Auto Org',
        owner.id,
        0,
        { provider_allow_list: ['openai'] },
        false
      );

      await expect(
        caller.organizations.settings.setOrganizationAutoRoute({
          organizationId: restrictedOrg.id,
          mode_slug: 'code',
          model_id: 'kilo-auto/balanced',
        })
      ).rejects.toThrow(
        'cannot use an auto tier while the organization has an active model policy'
      );

      await expect(
        caller.organizations.settings.configureOrganizationDefaultBehavior({
          organizationId: restrictedOrg.id,
          behavior: 'auto',
          fallback_model: 'kilo-auto/balanced',
        })
      ).rejects.toThrow(
        'cannot use an auto tier while the organization has an active model policy'
      );
    });

    it('does not create audit logs for no-op default behavior saves', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const noOpOrg = await createTestOrganization('No-op Auto Org', owner.id, 0, {}, false);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: noOpOrg.id,
        behavior: 'global',
      });
      let auditLogs = await db.query.organization_audit_logs.findMany({
        where: eq(organization_audit_logs.organization_id, noOpOrg.id),
      });
      expect(auditLogs).toHaveLength(0);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: noOpOrg.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });
      auditLogs = await db.query.organization_audit_logs.findMany({
        where: eq(organization_audit_logs.organization_id, noOpOrg.id),
      });
      expect(auditLogs).toHaveLength(1);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: noOpOrg.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });
      auditLogs = await db.query.organization_audit_logs.findMany({
        where: eq(organization_audit_logs.organization_id, noOpOrg.id),
      });
      expect(auditLogs).toHaveLength(1);
    });

    it('validates multiple active Organization Auto targets with one preloaded lookup', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Batched Auto Policy Org',
        owner.id,
        0,
        {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: { code: 'gpt-4', chat: 'openai/gpt-4o' },
            fallback_model: 'gpt-3.5-turbo',
          },
        },
        false
      );
      mockedGetEnhancedOpenRouterModels.mockClear();
      mockedGetProviderSlugsForModels.mockClear();
      mockedGetProviderSlugsForModel.mockClear();

      await caller.organizations.settings.updateAllowLists({
        organizationId: autoOrg.id,
        provider_allow_list: ['openai'],
      });

      expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledTimes(1);
      expect(mockedGetProviderSlugsForModels).toHaveBeenCalledTimes(1);
      expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
    });

    it('reports the first invalid Organization Auto route in deterministic order', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Ordered Invalid Auto Policy Org',
        owner.id,
        0,
        {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: { first: 'missing/first', second: 'missing/second' },
            fallback_model: 'kilo-auto/balanced',
          },
        },
        false
      );

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: autoOrg.id,
          provider_allow_list: ['openai'],
        })
      ).rejects.toThrow('active Organization Auto route "first" is invalid');
    });

    it('reports the first invalid Organization Auto route when a later validation rejects', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Rejected Later Auto Policy Org',
        owner.id,
        0,
        {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: { first: 'missing/first', second: 'missing/second' },
            fallback_model: 'missing/fallback',
          },
        },
        false
      );
      const actualValidate = actualOrganizationAutoModelLib.validateOrganizationAutoTarget;
      const mockedValidate = jest.mocked(organizationAutoModelLib.validateOrganizationAutoTarget);
      mockedValidate.mockImplementation(async (organization, targetModelId, options) => {
        if (targetModelId === 'missing/first') {
          return { kind: 'error', message: 'first route is invalid' };
        }
        if (targetModelId === 'missing/second' || targetModelId === 'missing/fallback') {
          throw new Error(`later lookup failed for ${targetModelId}`);
        }
        return actualValidate(organization, targetModelId, options);
      });

      try {
        await expect(
          caller.organizations.settings.updateAllowLists({
            organizationId: autoOrg.id,
            provider_allow_list: ['openai'],
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message:
            'Cannot update model policy because active Organization Auto route "first" is invalid: first route is invalid',
        });
      } finally {
        mockedValidate.mockImplementation(actualValidate);
      }
    });

    it('validates stored routes before enabling Organization Auto', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Invalid Auto Route Org',
        owner.id,
        0,
        {
          default_model: 'gpt-4',
          org_auto_model: {
            routes: { code: 'custom-llm/stale-model' },
            fallback_model: 'kilo-auto/balanced',
          },
        },
        false
      );

      await expect(
        caller.organizations.settings.configureOrganizationDefaultBehavior({
          organizationId: autoOrg.id,
          behavior: 'auto',
          fallback_model: 'kilo-auto/balanced',
        })
      ).rejects.toThrow('Cannot enable Organization Auto because route "code" is invalid');
    });

    it('reports the first invalid Organization Auto route when a later validation rejects while enabling', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Rejected Later Enable Auto Org',
        owner.id,
        0,
        {
          default_model: 'gpt-4',
          org_auto_model: {
            routes: { first: 'missing/first', second: 'missing/second' },
            fallback_model: 'missing/fallback',
          },
        },
        false
      );
      const actualValidate = actualOrganizationAutoModelLib.validateOrganizationAutoTarget;
      const mockedValidate = jest.mocked(organizationAutoModelLib.validateOrganizationAutoTarget);
      mockedValidate.mockImplementation(async (organization, targetModelId, options) => {
        if (targetModelId === 'missing/first') {
          return { kind: 'error', message: 'first route is invalid' };
        }
        if (targetModelId === 'missing/second' || targetModelId === 'missing/fallback') {
          throw new Error(`later lookup failed for ${targetModelId}`);
        }
        return actualValidate(organization, targetModelId, options);
      });

      try {
        await expect(
          caller.organizations.settings.configureOrganizationDefaultBehavior({
            organizationId: autoOrg.id,
            behavior: 'auto',
            fallback_model: 'missing/fallback',
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message:
            'Cannot enable Organization Auto because route "first" is invalid: first route is invalid',
        });
      } finally {
        mockedValidate.mockImplementation(actualValidate);
      }
    });

    it('preserves non-auto specific default semantics when configuring a specific model', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const specificOrg = await createTestOrganization(
        'Specific Default Org',
        owner.id,
        0,
        {},
        false
      );

      const result = await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: specificOrg.id,
        behavior: 'specific',
        specific_model: 'openai/gpt-4o',
      });

      expect(result.settings.default_model).toBe('openai/gpt-4o');
    });

    it('sets and clears Organization Auto routes', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });

      let updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings.org_auto_model?.routes.code).toBe('kilo-auto/frontier');

      await caller.organizations.settings.clearOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'code',
      });

      updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings.org_auto_model?.routes.code).toBeUndefined();
    });

    it('requires a specific model when replacing Organization Auto', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: testOrganization.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });

      await expect(
        caller.organizations.settings.configureOrganizationDefaultBehavior({
          organizationId: testOrganization.id,
          behavior: 'specific',
        })
      ).rejects.toThrow('Specific model is required.');

      const result = await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: testOrganization.id,
        behavior: 'specific',
        specific_model: 'kilo-auto/balanced',
      });

      expect(result.settings.default_model).toBe('kilo-auto/balanced');
      expect(result.settings.org_auto_model).toEqual({
        routes: {},
        fallback_model: 'kilo-auto/balanced',
      });
    });

    it('does not allow updateDefaultModel to clear an active Organization Auto default', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: testOrganization.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });

      await expect(
        caller.organizations.settings.updateDefaultModel({
          organizationId: testOrganization.id,
          default_model: null,
        })
      ).rejects.toThrow('Configure Organization Auto through the default model behavior flow.');
    });

    it('preserves Organization Auto routes when unrelated settings change', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: testOrganization.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });
      await caller.organizations.settings.setOrganizationAutoRoute({
        organizationId: testOrganization.id,
        mode_slug: 'code',
        model_id: 'kilo-auto/frontier',
      });
      await caller.organizations.settings.updateDataCollection({
        organizationId: testOrganization.id,
        dataCollection: 'deny',
      });

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings.org_auto_model?.routes.code).toBe('kilo-auto/frontier');
      expect(updatedOrg?.settings.data_collection).toBe('deny');
    });

    it('rejects model policy changes that would invalidate active Organization Auto', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Invalidated Auto Policy Org',
        owner.id,
        0,
        {},
        false
      );

      await caller.organizations.settings.configureOrganizationDefaultBehavior({
        organizationId: autoOrg.id,
        behavior: 'auto',
        fallback_model: 'kilo-auto/balanced',
      });

      await expect(
        caller.organizations.settings.updateAllowLists({
          organizationId: autoOrg.id,
          provider_allow_list: ['anthropic'],
        })
      ).rejects.toThrow('active Organization Auto fallback is invalid');

      const updatedOrg = await getOrganizationById(autoOrg.id);
      expect(updatedOrg?.settings.default_model).toBe('kilo-auto/org');
      expect(updatedOrg?.settings.provider_allow_list).toBeUndefined();
    });

    it('keeps Organization Auto enabled when policy changes preserve concrete targets', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);
      const autoOrg = await createTestOrganization(
        'Valid Auto Policy Org',
        owner.id,
        0,
        {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: {},
            fallback_model: 'openai/gpt-4o',
          },
        },
        false
      );
      mockedGetProviderSlugsForModel.mockImplementation(async modelId =>
        modelId === 'openai/gpt-4o' ? new Set(['openai']) : new Set()
      );

      const result = await caller.organizations.settings.updateAllowLists({
        organizationId: autoOrg.id,
        provider_allow_list: ['openai'],
      });

      expect(result.settings.default_model).toBe('kilo-auto/org');
      expect(result.settings.org_auto_model?.fallback_model).toBe('openai/gpt-4o');
      expect(result.settings.provider_allow_list).toEqual(['openai']);
    });
  });

  describe('updateMinimumBalanceAlert procedure', () => {
    it('should enable minimum balance alert with valid settings', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: true,
        minimum_balance: 100,
        minimum_balance_alert_email: [owner.google_user_email],
      });

      expect(result.settings.minimum_balance).toBe(100);
      expect(result.settings.minimum_balance_alert_email).toEqual([owner.google_user_email]);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.minimum_balance).toBe(100);
      expect(updatedOrg?.settings?.minimum_balance_alert_email).toEqual([owner.google_user_email]);
    });

    it('should enable minimum balance alert with multiple emails', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: true,
        minimum_balance: 50,
        minimum_balance_alert_email: [owner.google_user_email, member.google_user_email],
      });

      expect(result.settings.minimum_balance).toBe(50);
      expect(result.settings.minimum_balance_alert_email).toEqual([
        owner.google_user_email,
        member.google_user_email,
      ]);
    });

    it('should disable minimum balance alert and remove fields', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: true,
        minimum_balance: 100,
        minimum_balance_alert_email: [owner.google_user_email],
      });

      const result = await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: false,
      });

      expect(result.settings.minimum_balance).toBeUndefined();
      expect(result.settings.minimum_balance_alert_email).toBeUndefined();

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.minimum_balance).toBeUndefined();
      expect(updatedOrg?.settings?.minimum_balance_alert_email).toBeUndefined();
    });

    it('should reject when enabled is true but minimum_balance is missing', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance_alert_email: ['alert@example.com'],
        })
      ).rejects.toThrow();
    });

    it('should reject when enabled is true but minimum_balance_alert_email is missing', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
        })
      ).rejects.toThrow();
    });

    it('should reject when enabled is true but minimum_balance_alert_email is empty', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: [],
        })
      ).rejects.toThrow();
    });

    it('should reject when minimum_balance is not positive', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 0,
          minimum_balance_alert_email: ['alert@example.com'],
        })
      ).rejects.toThrow();

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: -10,
          minimum_balance_alert_email: ['alert@example.com'],
        })
      ).rejects.toThrow();
    });

    it('should reject invalid email addresses', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: ['not-an-email'],
        })
      ).rejects.toThrow();
    });

    it('refuses alert recipients the organization cannot speak for', async () => {
      const mailboxMember = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@mailbox-provider.test`,
      });
      await addUserToOrganization(testOrganization.id, mailboxMember.id, 'member');
      await mutateOrganizationSettings(testOrganization.id, () => ({
        minimum_balance: 5,
        minimum_balance_alert_email: ['saved@outside.test'],
      }));
      const caller = await createCallerForRouter(testRouter, owner.id);
      const save = (recipients: string[]) =>
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: recipients,
        });

      for (const recipient of [
        'victim@outside.test',
        'stranger@mailbox-provider.test',
        'stranger@example.com',
      ]) {
        await expect(save([recipient])).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      const tooMany = Array.from({ length: 51 }, (_, index) => `alert${index}@example.com`);
      await expect(save(tooMany)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(
        (await getOrganizationById(testOrganization.id))?.settings.minimum_balance_alert_email
      ).toEqual(['saved@outside.test']);

      const verifiedDomain = `${crypto.randomUUID()}.balance-alerts.test`;
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: testOrganization.id, domain: verifiedDomain });
      try {
        const allowed = [
          'saved@outside.test',
          mailboxMember.google_user_email,
          `ops@${verifiedDomain}`,
        ];
        expect((await save(allowed)).settings.minimum_balance_alert_email).toEqual(allowed);
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.domain, verifiedDomain));
      }
    });

    it('accepts case-insensitive saved and duplicate member recipients', async () => {
      const domain = `${crypto.randomUUID()}.mixedcase.test`;
      const mixedCaseMember = await insertTestUser({
        google_user_email: `MixedCase-${crypto.randomUUID()}@${domain}`,
      });
      await addUserToOrganization(testOrganization.id, mixedCaseMember.id, 'member');
      await mutateOrganizationSettings(testOrganization.id, () => ({
        minimum_balance: 5,
        minimum_balance_alert_email: ['saved@outside.test'],
      }));
      const caller = await createCallerForRouter(testRouter, owner.id);
      const save = (recipients: string[]) =>
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: recipients,
        });
      try {
        // A previously saved recipient stays valid case-insensitively without a new candidate.
        expect((await save(['SAVED@OUTSIDE.TEST'])).settings.minimum_balance_alert_email).toEqual([
          'SAVED@OUTSIDE.TEST',
        ]);
        // Duplicate candidates differing only by case are deduplicated before querying.
        const upper = mixedCaseMember.google_user_email.toUpperCase();
        const lower = mixedCaseMember.google_user_email.toLowerCase();
        expect((await save([upper, lower])).settings.minimum_balance_alert_email).toEqual([
          upper,
          lower,
        ]);
        await expect(save([`stranger@${domain}`])).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      } finally {
        await mutateOrganizationSettings(testOrganization.id, () => ({}));
      }
    });

    it('inherits parent organization members and verified SSO domains', async () => {
      const parentOrganization = await createTestOrganization(
        'Balance Alert Parent',
        owner.id,
        0,
        {},
        false
      );
      const parentDomain = `${crypto.randomUUID()}.parent-alerts.test`;
      const parentMember = await insertTestUser({
        google_user_email: `ParentMember-${crypto.randomUUID()}@parentmember.test`,
      });
      await addUserToOrganization(parentOrganization.id, parentMember.id, 'member');
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: parentOrganization.id, domain: parentDomain });
      await db
        .update(organizations)
        .set({ parent_organization_id: parentOrganization.id })
        .where(eq(organizations.id, testOrganization.id));
      const caller = await createCallerForRouter(testRouter, owner.id);
      try {
        const recipients = [parentMember.google_user_email, `ops@${parentDomain}`];
        const result = await caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: recipients,
        });
        expect(result.settings.minimum_balance_alert_email).toEqual(recipients);
        await expect(
          caller.organizations.settings.updateMinimumBalanceAlert({
            organizationId: testOrganization.id,
            enabled: true,
            minimum_balance: 100,
            minimum_balance_alert_email: ['stranger@outside.test'],
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, testOrganization.id));
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
        await mutateOrganizationSettings(testOrganization.id, () => ({}));
      }
    });

    it('matches legacy non-ASCII SSO domains by Unicode and Punycode recipients', async () => {
      const unicodeDomain = `${crypto.randomUUID()}.bücher.test`;
      const punycodeDomain = normalizeSsoDomain(unicodeDomain);
      expect(punycodeDomain).not.toBeNull();
      await db
        .insert(organization_sso_domains)
        .values({ organization_id: testOrganization.id, domain: unicodeDomain });
      const caller = await createCallerForRouter(testRouter, owner.id);
      try {
        // The tRPC email validator accepts ASCII addresses only, so exercise the legacy
        // Unicode recipient through the validation helper directly.
        const unicodeOrganization = {
          id: testOrganization.id,
          parentOrganizationId: null,
        };
        await expect(
          assertBalanceAlertRecipientsAllowed(unicodeOrganization, [`ops@${unicodeDomain}`], [])
        ).resolves.toBeUndefined();
        const recipients = [`ops@${punycodeDomain}`];
        const result = await caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: recipients,
        });
        expect(result.settings.minimum_balance_alert_email).toEqual(recipients);
        await expect(
          caller.organizations.settings.updateMinimumBalanceAlert({
            organizationId: testOrganization.id,
            enabled: true,
            minimum_balance: 100,
            minimum_balance_alert_email: ['ops@unrelated.test'],
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.domain, unicodeDomain));
        await mutateOrganizationSettings(testOrganization.id, () => ({}));
      }
    });

    it('should throw UNAUTHORIZED error for non-owner users', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: ['alert@example.com'],
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should preserve other settings when enabling minimum balance alert', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(testOrganization.id, () => ({
        model_deny_list: ['gpt-4'],
        data_collection: 'allow',
      }));

      const result = await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: true,
        minimum_balance: 100,
        minimum_balance_alert_email: [owner.google_user_email],
      });

      expect(result.settings.model_deny_list).toEqual(['gpt-4']);
      expect(result.settings.data_collection).toBe('allow');
      expect(result.settings.minimum_balance).toBe(100);
      expect(result.settings.minimum_balance_alert_email).toEqual([owner.google_user_email]);
    });

    it('should preserve other settings when disabling minimum balance alert', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(testOrganization.id, () => ({
        model_deny_list: ['gpt-4'],
        data_collection: 'allow',
        minimum_balance: 100,
        minimum_balance_alert_email: ['alert@example.com'],
      }));

      const result = await caller.organizations.settings.updateMinimumBalanceAlert({
        organizationId: testOrganization.id,
        enabled: false,
      });

      expect(result.settings.model_deny_list).toEqual(['gpt-4']);
      expect(result.settings.data_collection).toBe('allow');
      expect(result.settings.minimum_balance).toBeUndefined();
      expect(result.settings.minimum_balance_alert_email).toBeUndefined();
    });
  });

  describe('updateRecommendationsDigest procedure', () => {
    afterEach(async () => {
      // Reset settings between cases so each starts from a clean slate.
      await mutateOrganizationSettings(testOrganization.id, () => ({}));
    });

    it('should enable the recommendations digest (enterprise org)', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateRecommendationsDigest({
        organizationId: testOrganization.id,
        enabled: true,
      });

      expect(result.settings.recommendations_digest_enabled).toBe(true);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.recommendations_digest_enabled).toBe(true);
    });

    it('should disable the digest and persist the explicit opt-out', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await caller.organizations.settings.updateRecommendationsDigest({
        organizationId: testOrganization.id,
        enabled: true,
      });

      const result = await caller.organizations.settings.updateRecommendationsDigest({
        organizationId: testOrganization.id,
        enabled: false,
      });

      expect(result.settings.recommendations_digest_enabled).toBe(false);

      const updatedOrg = await getOrganizationById(testOrganization.id);
      expect(updatedOrg?.settings?.recommendations_digest_enabled).toBe(false);
    });

    it('should throw UNAUTHORIZED error for non-owner users', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.updateRecommendationsDigest({
          organizationId: testOrganization.id,
          enabled: true,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    it('should throw FORBIDDEN for non-enterprise organizations', async () => {
      const teamsOrg = await createTestOrganization('Teams Org Digest', owner.id, 0, {}, true);

      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateRecommendationsDigest({
          organizationId: teamsOrg.id,
          enabled: true,
        })
      ).rejects.toThrow('The recommendations digest is not available for this organization.');

      await db.delete(organizations).where(eq(organizations.id, teamsOrg.id));
    });

    it('should preserve other settings when toggling the digest', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      await mutateOrganizationSettings(testOrganization.id, () => ({
        model_deny_list: ['gpt-4'],
        minimum_balance: 100,
        minimum_balance_alert_email: ['alert@example.com'],
      }));

      const result = await caller.organizations.settings.updateRecommendationsDigest({
        organizationId: testOrganization.id,
        enabled: true,
      });

      expect(result.settings.model_deny_list).toEqual(['gpt-4']);
      expect(result.settings.minimum_balance).toBe(100);
      expect(result.settings.minimum_balance_alert_email).toEqual(['alert@example.com']);
      expect(result.settings.recommendations_digest_enabled).toBe(true);
    });
  });

  describe('gateway settings', () => {
    async function setPlan(organizationId: string, plan: 'teams' | 'enterprise') {
      await db.update(organizations).set({ plan }).where(eq(organizations.id, organizationId));
    }

    beforeEach(async () => {
      await setPlan(testOrganization.id, 'enterprise');
    });

    afterEach(async () => {
      await mutateOrganizationSettings(testOrganization.id, () => ({}));
      await setPlan(testOrganization.id, 'teams');
    });

    it('makes gateway settings available to enterprise members by default', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.getGatewaySettings({ organizationId: testOrganization.id })
      ).resolves.toEqual({
        available: true,
        disable_openrouter: false,
        data_region: null,
        disable_new_models: false,
      });
    });

    it('saves gateway settings and records an audit log', async () => {
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateGatewaySettings({
        organizationId: testOrganization.id,
        disable_openrouter: true,
        data_region: 'eu',
      });

      expect(result.settings).toMatchObject({ disable_openrouter: true, data_region: 'eu' });
      await expect(
        caller.organizations.settings.getGatewaySettings({ organizationId: testOrganization.id })
      ).resolves.toMatchObject({
        disable_openrouter: true,
        data_region: 'eu',
      });
      const auditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id))
        .orderBy(organization_audit_logs.id);
      expect(auditLogs.map(log => log.message)).toContain(
        'Updated advanced policies: OpenRouter disabled; Inference region: European Union'
      );
    });

    it('reports model gateway availability to enterprise members', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.getModelGatewayAvailability({
          organizationId: testOrganization.id,
          modelId: 'acme/unknown-model',
        })
      ).resolves.toEqual({ gateways: [] });
    });

    it.each([
      ['a Teams owner after downgrade', 'teams', 'FORBIDDEN'],
      ['an individual outside the organization', 'enterprise', 'UNAUTHORIZED'],
    ] as const)('denies gateway details and policy updates to %s', async (_name, plan, code) => {
      const organizationId = testOrganization.id;
      const saved = { disable_openrouter: true, data_region: 'eu' } as const;
      await mutateOrganizationSettings(organizationId, () => saved);
      await setPlan(organizationId, plan);
      const user = plan === 'teams' ? owner : await insertTestUser();
      const { settings } = (await createCallerForRouter(testRouter, user.id)).organizations;

      await expect(
        settings.getModelGatewayAvailability({ organizationId, modelId: 'acme/unknown-model' })
      ).rejects.toMatchObject({ code });
      await expect(
        settings.updateGatewaySettings({
          organizationId,
          disable_openrouter: false,
          data_region: 'us',
        })
      ).rejects.toMatchObject({ code });
      expect((await getOrganizationById(organizationId))?.settings).toMatchObject(saved);
    });

    it('denies policy reads to an individual outside the organization', async () => {
      const user = await insertTestUser();
      const caller = await createCallerForRouter(testRouter, user.id);
      await expect(
        caller.organizations.settings.getGatewaySettings({ organizationId: testOrganization.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    it('reports policies as unavailable and hides stored values after a Teams downgrade', async () => {
      const organizationId = testOrganization.id;
      const saved = {
        data_region: 'eu',
        disable_openrouter: true,
        disable_new_models: true,
      } as const;
      await mutateOrganizationSettings(organizationId, () => saved);
      await setPlan(organizationId, 'teams');
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.getGatewaySettings({ organizationId })
      ).resolves.toEqual({
        available: false,
        data_region: null,
        disable_openrouter: false,
        disable_new_models: false,
      });
      const result = await caller.organizations.settings.updateDataCollection({
        organizationId,
        dataCollection: 'deny',
      });
      expect(result.settings).toEqual({ data_collection: 'deny' });
      expect((await getOrganizationById(organizationId))?.settings).toMatchObject(saved);
    });

    it('rejects gateway settings changes by members', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.updateGatewaySettings({
          organizationId: testOrganization.id,
          data_region: 'us',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    describe('new models policy', () => {
      async function auditMessages(organizationId: string) {
        const auditLogs = await db
          .select()
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationId))
          .orderBy(organization_audit_logs.created_at, organization_audit_logs.id);
        return auditLogs
          .filter(log => log.action === 'organization.settings.change')
          .map(log => log.message);
      }

      async function clearAuditLogs() {
        await db
          .delete(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, testOrganization.id));
      }

      beforeEach(clearAuditLogs);
      afterEach(clearAuditLogs);
      afterEach(clearCatalogSnapshots);

      it('reports disable_new_models after it is set', async () => {
        await mutateOrganizationSettings(testOrganization.id, settings => ({
          ...settings,
          disable_new_models: true,
        }));
        const caller = await createCallerForRouter(testRouter, member.id);

        await expect(
          caller.organizations.settings.getGatewaySettings({ organizationId: testOrganization.id })
        ).resolves.toMatchObject({ available: true, disable_new_models: true });
      });

      it.each([true, false])(
        'rejects enabling the policy with an active Auto tier (fallback: %s)',
        async fallback => {
          const caller = await createCallerForRouter(testRouter, owner.id);
          await mutateOrganizationSettings(testOrganization.id, () => ({
            default_model: 'kilo-auto/org',
            org_auto_model: {
              fallback_model: fallback ? 'kilo-auto/balanced' : 'openai/gpt-4o',
              routes: fallback ? { code: 'openai/gpt-4o' } : { code: 'kilo-auto/frontier' },
            },
          }));
          await expect(
            caller.organizations.settings.updateNewModelsPolicy({
              organizationId: testOrganization.id,
              disable_new_models: true,
            })
          ).rejects.toThrow('Organization Auto tier');
          expect(
            (await getOrganizationById(testOrganization.id))?.settings.disable_new_models
          ).toBeUndefined();
          expect(await auditMessages(testOrganization.id)).toEqual([]);
        }
      );

      it('allows disabling new models when an Auto tier is configured but inactive', async () => {
        await storeCatalogSnapshot();
        await mutateOrganizationSettings(testOrganization.id, () => ({
          org_auto_model: { fallback_model: 'kilo-auto/balanced', routes: {} },
        }));
        const caller = await createCallerForRouter(testRouter, owner.id);
        await expect(
          caller.organizations.settings.updateNewModelsPolicy({
            organizationId: testOrganization.id,
            disable_new_models: true,
          })
        ).resolves.toMatchObject({ settings: { disable_new_models: true } });
      });

      it.each([{}, { model_allow_list: ['openai/gpt-4o'] }])(
        'requires a catalog to pin an unrestricted baseline: %j',
        async settings => {
          await mutateOrganizationSettings(testOrganization.id, () => settings);
          const caller = await createCallerForRouter(testRouter, owner.id);

          await expect(
            caller.organizations.settings.updateNewModelsPolicy({
              organizationId: testOrganization.id,
              disable_new_models: true,
            })
          ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

          expect((await getOrganizationById(testOrganization.id))?.settings).toEqual(settings);
          expect(await auditMessages(testOrganization.id)).toEqual([]);
        }
      );

      it('pins the latest catalog while a redundant list awaits cleanup, but never repins on retry', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);
        await mutateOrganizationSettings(testOrganization.id, () => ({
          model_allow_list: ['openai/gpt-4o', 'retired/model'],
          model_deny_list: [],
        }));
        await storeCatalogSnapshot();
        const input = { organizationId: testOrganization.id, disable_new_models: true };
        const pinned = await caller.organizations.settings.updateNewModelsPolicy(input);
        expect(pinned.settings.model_allow_list).toEqual([
          'anthropic/claude-3-opus',
          'openai/gpt-4.1',
          'openai/gpt-4o',
        ]);
        await db.insert(modelsByProvider).values({
          data: toStoredModelsByProvider(
            buildCatalogSnapshot([{ slug: 'openai', models: ['openai/gpt-4o', 'openai/later'] }])
          ),
        });
        const retry = await caller.organizations.settings.updateNewModelsPolicy(input);
        expect(retry.settings).toEqual(pinned.settings);
      });

      it('pins the current catalog and records an audit log', async () => {
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: true,
        });

        expect(result.settings).toEqual({
          disable_new_models: true,
          model_allow_list: ['anthropic/claude-3-opus', 'openai/gpt-4.1', 'openai/gpt-4o'],
        });
        expect((await getOrganizationById(testOrganization.id))?.settings).toEqual(result.settings);
        await expect(
          caller.organizations.settings.getGatewaySettings({ organizationId: testOrganization.id })
        ).resolves.toMatchObject({ available: true, disable_new_models: true });
        expect(await auditMessages(testOrganization.id)).toEqual([
          'Updated advanced policies: New models disabled by default',
        ]);
      });

      it('removes the unrestricted baseline when enabling new models again', async () => {
        await storeCatalogSnapshot();
        const caller = await createCallerForRouter(testRouter, owner.id);
        await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: true,
        });

        const result = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: false,
        });

        expect(result.settings).toEqual({ disable_new_models: false });
        expect((await getOrganizationById(testOrganization.id))?.settings).not.toHaveProperty(
          'model_allow_list'
        );
        expect(await auditMessages(testOrganization.id)).toEqual([
          'Updated advanced policies: New models disabled by default',
          'Updated advanced policies: New models enabled by default',
        ]);
      });

      it('pins the catalog minus normalized denials and keeps provider settings', async () => {
        await storeCatalogSnapshot();
        await mutateOrganizationSettings(testOrganization.id, () => ({
          model_deny_list: ['openai/gpt-4o:free'],
          provider_allow_list: ['openai'],
          disable_openrouter: true,
        }));
        const caller = await createCallerForRouter(testRouter, owner.id);

        const result = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: true,
        });

        expect(result.settings).toEqual({
          model_allow_list: ['anthropic/claude-3-opus', 'openai/gpt-4.1'],
          provider_allow_list: ['openai'],
          disable_openrouter: true,
          disable_new_models: true,
        });
      });

      it('returns to inherited access minus denials when the pinned list is current', async () => {
        await storeCatalogSnapshot();
        const settings = { model_deny_list: ['anthropic/claude-3-opus:free', 'gone/model'] };
        await mutateOrganizationSettings(testOrganization.id, () => settings);
        const caller = await createCallerForRouter(testRouter, owner.id);
        const on = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: true,
        });
        expect(on.settings.model_allow_list).toEqual(['openai/gpt-4.1', 'openai/gpt-4o']);
        expect(on.settings.model_deny_list).toEqual(['gone/model']);
        const off = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: false,
        });
        expect(off.settings).toEqual({
          model_deny_list: ['anthropic/claude-3-opus', 'gone/model'],
          disable_new_models: false,
        });
      });

      it.each([
        { model_allow_list: [] },
        { model_allow_list: ['openai/gpt-4o'], model_deny_list: ['gone/model:free'] },
      ])('can pin an existing restricted baseline without a snapshot: %j', async settings => {
        await mutateOrganizationSettings(testOrganization.id, () => settings);
        const caller = await createCallerForRouter(testRouter, owner.id);
        const result = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: true,
        });
        expect(result.settings).toEqual({ ...settings, disable_new_models: true });
      });

      it('rejects unpinning without a catalog instead of forgetting implicit denials', async () => {
        const settings = { disable_new_models: true, model_allow_list: ['openai/gpt-4o'] };
        await mutateOrganizationSettings(testOrganization.id, () => settings);
        const caller = await createCallerForRouter(testRouter, owner.id);
        await expect(
          caller.organizations.settings.updateNewModelsPolicy({
            organizationId: testOrganization.id,
            disable_new_models: false,
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect((await getOrganizationById(testOrganization.id))?.settings).toEqual(settings);
      });

      it('keeps manually and automatically blocked models off across a toggle during a catalog gap', async () => {
        const organizationId = testOrganization.id;
        const caller = await createCallerForRouter(testRouter, owner.id);
        const publish = (...models: string[]) =>
          applySnapshotChangesAndAudit({
            providers: buildCatalogSnapshot([{ slug: 'openai', models }]),
          });
        await publish('openai/approved', 'openai/denied:free');
        await mutateOrganizationSettings(organizationId, () => ({
          model_deny_list: ['openai/denied'],
        }));
        await caller.organizations.settings.updateNewModelsPolicy({
          organizationId,
          disable_new_models: true,
        });
        await publish('openai/approved', 'openai/denied', 'openai/new');
        expect((await getOrganizationById(organizationId))?.settings).toEqual({
          disable_new_models: true,
          model_allow_list: ['openai/approved'],
        });
        await publish('openai/other');
        await caller.organizations.settings.updateAllowLists({
          organizationId,
          model_changes: { enable: ['openai/other'], disable: [] },
        });
        const off = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId,
          disable_new_models: false,
        });
        expect(off.settings).toEqual({
          disable_new_models: false,
          model_deny_list: ['openai/denied', 'openai/new'],
        });
        await publish(
          'openai/approved',
          'openai/denied',
          'openai/new:free',
          'openai/other',
          'openai/future'
        );
        expect((await getOrganizationById(organizationId))?.settings).toEqual(off.settings);
      });

      it('derives denials from an empty pinned list when automatic admission resumes', async () => {
        await storeCatalogSnapshot();
        await mutateOrganizationSettings(testOrganization.id, () => ({
          disable_new_models: true,
          model_allow_list: [],
        }));
        const caller = await createCallerForRouter(testRouter, owner.id);
        const result = await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: false,
        });
        expect(result.settings).toEqual({
          disable_new_models: false,
          model_deny_list: ['anthropic/claude-3-opus', 'openai/gpt-4.1', 'openai/gpt-4o'],
        });
      });

      it('records a no-change audit log when the policy already has the requested value', async () => {
        const caller = await createCallerForRouter(testRouter, owner.id);

        await caller.organizations.settings.updateNewModelsPolicy({
          organizationId: testOrganization.id,
          disable_new_models: false,
        });

        expect(await auditMessages(testOrganization.id)).toEqual([
          'Updated advanced policies: no changes',
        ]);
      });

      it('rejects the policy for a non-enterprise organization', async () => {
        await setPlan(testOrganization.id, 'teams');
        const caller = await createCallerForRouter(testRouter, owner.id);

        await expect(
          caller.organizations.settings.updateNewModelsPolicy({
            organizationId: testOrganization.id,
            disable_new_models: true,
          })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Advanced policies are not available for this organization.',
        });
        expect(
          (await getOrganizationById(testOrganization.id))?.settings.disable_new_models
        ).toBeUndefined();
        expect(await auditMessages(testOrganization.id)).toEqual([]);
      });

      it('rejects policy changes by members', async () => {
        const caller = await createCallerForRouter(testRouter, member.id);

        await expect(
          caller.organizations.settings.updateNewModelsPolicy({
            organizationId: testOrganization.id,
            disable_new_models: true,
          })
        ).rejects.toThrow();
        expect(
          (await getOrganizationById(testOrganization.id))?.settings.disable_new_models
        ).toBeUndefined();
      });
    });
  });

  describe('getKiloByokOnlyProviderRules procedure', () => {
    it('returns every rule for an organization that is not a non-trial enterprise', async () => {
      const caller = await createCallerForRouter(testRouter, member.id);

      await expect(
        caller.organizations.settings.getKiloByokOnlyProviderRules({
          organizationId: testOrganization.id,
        })
      ).resolves.toEqual({
        rules: [
          { includes: ['openai', 'gpt'], excludes: ['gpt-oss'], providers: ['amazon-bedrock'] },
          { includes: ['claude'], providers: ['anthropic'] },
        ],
      });
    });
  });

  describe('settings saves next to other settings writes', () => {
    // Resolve once `expected` other backends wait for the organization row.
    async function waitForOrganizationRowLockWaiters(expected: number): Promise<void> {
      const deadline = Date.now() + 10_000;
      for (;;) {
        // A row lock wait is recorded against the waiting transaction.
        const { rows } = await db.execute<{ n: number }>(sql`
          SELECT count(DISTINCT activity.pid)::int AS n
            FROM pg_locks locked
            JOIN pg_stat_activity activity ON activity.pid = locked.pid
           WHERE NOT locked.granted
             AND locked.pid <> pg_backend_pid()
             AND activity.datname = current_database()
             AND activity.wait_event_type = 'Lock'
             AND activity.query LIKE '%organizations%'
        `);
        if (Number(rows[0]?.n ?? 0) >= expected) return;
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${expected} organization row lock waiters`);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    // Holds the organization row with a locked settings write of
    // `provider_allow_list` while `save` runs.
    async function withConcurrentSettingsWrite<T>(
      organizationId: string,
      save: () => Promise<T>
    ): Promise<T> {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = db.transaction(async tx => {
        await mutateOrganizationSettings(
          organizationId,
          organization => ({ ...organization.settings, provider_allow_list: ['anthropic'] }),
          tx
        );
        held.resolve();
        await release.promise;
      });

      try {
        await held.promise;
        const pending = save();
        await waitForOrganizationRowLockWaiters(1);
        release.resolve();
        const [result] = await Promise.all([pending, holder]);
        return result;
      } finally {
        release.resolve();
      }
    }

    async function resetSettings(organizationId: string, settings: object) {
      await mutateOrganizationSettings(organizationId, () => settings);
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
    }

    it('saves the data collection policy', async () => {
      await resetSettings(testOrganization.id, { data_collection: 'allow' });
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await withConcurrentSettingsWrite(testOrganization.id, () =>
        caller.organizations.settings.updateDataCollection({
          organizationId: testOrganization.id,
          dataCollection: 'deny',
        })
      );

      expect(result.settings.data_collection).toBe('deny');
      expect(result.settings.provider_allow_list).toEqual(['anthropic']);

      const stored = await getOrganizationById(testOrganization.id);
      expect(stored?.settings.data_collection).toBe('deny');
      expect(stored?.settings.provider_allow_list).toEqual(['anthropic']);
    });

    it('saves the minimum balance alert', async () => {
      await resetSettings(testOrganization.id, {});
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await withConcurrentSettingsWrite(testOrganization.id, () =>
        caller.organizations.settings.updateMinimumBalanceAlert({
          organizationId: testOrganization.id,
          enabled: true,
          minimum_balance: 100,
          minimum_balance_alert_email: [owner.google_user_email],
        })
      );

      expect(result.settings.minimum_balance).toBe(100);
      expect(result.settings.provider_allow_list).toEqual(['anthropic']);

      const stored = await getOrganizationById(testOrganization.id);
      expect(stored?.settings.minimum_balance_alert_email).toEqual([owner.google_user_email]);
      expect(stored?.settings.provider_allow_list).toEqual(['anthropic']);
    });

    it('saves the projects UI flag', async () => {
      const privilegedOrganizationId = KILO_ORGANIZATION_ID;
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, privilegedOrganizationId));
      await db.delete(organizations).where(eq(organizations.id, privilegedOrganizationId));
      await db.insert(organizations).values({
        id: privilegedOrganizationId,
        name: 'Privileged Settings Organization',
        created_by_kilo_user_id: owner.id,
        plan: 'enterprise',
        require_seats: false,
        settings: {},
      });
      await addUserToOrganization(privilegedOrganizationId, owner.id, 'owner');

      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await withConcurrentSettingsWrite(privilegedOrganizationId, () =>
        caller.organizations.settings.updateProjectsUIEnabled({
          organizationId: privilegedOrganizationId,
          projects_ui_enabled: true,
        })
      );

      expect(result.settings.projects_ui_enabled).toBe(true);
      expect(result.settings.provider_allow_list).toEqual(['anthropic']);

      const stored = await getOrganizationById(privilegedOrganizationId);
      expect(stored?.settings.projects_ui_enabled).toBe(true);
      expect(stored?.settings.provider_allow_list).toEqual(['anthropic']);
    });

    it('rejects data collection policy changes by billing managers and members', async () => {
      await resetSettings(testOrganization.id, { data_collection: 'allow' });

      for (const user of [billingManager, member]) {
        const caller = await createCallerForRouter(testRouter, user.id);
        await expect(
          caller.organizations.settings.updateDataCollection({
            organizationId: testOrganization.id,
            dataCollection: 'deny',
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }

      expect((await getOrganizationById(testOrganization.id))?.settings.data_collection).toBe(
        'allow'
      );
      const auditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id));
      expect(auditLogs).toEqual([]);
    });

    it('rejects projects UI flag changes by billing managers and members', async () => {
      const privilegedOrganizationId = KILO_ORGANIZATION_ID;
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, privilegedOrganizationId));
      await db.delete(organizations).where(eq(organizations.id, privilegedOrganizationId));
      await db.insert(organizations).values({
        id: privilegedOrganizationId,
        name: 'Privileged Settings Organization',
        created_by_kilo_user_id: owner.id,
        plan: 'enterprise',
        require_seats: false,
        settings: {},
      });
      await addUserToOrganization(privilegedOrganizationId, owner.id, 'owner');
      await addUserToOrganization(privilegedOrganizationId, member.id, 'member');
      await addUserToOrganization(privilegedOrganizationId, billingManager.id, 'billing_manager');
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, privilegedOrganizationId));

      for (const user of [billingManager, member]) {
        const caller = await createCallerForRouter(testRouter, user.id);
        await expect(
          caller.organizations.settings.updateProjectsUIEnabled({
            organizationId: privilegedOrganizationId,
            projects_ui_enabled: true,
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }

      expect(
        (await getOrganizationById(privilegedOrganizationId))?.settings.projects_ui_enabled
      ).toBeUndefined();
      const auditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, privilegedOrganizationId));
      expect(auditLogs).toEqual([]);
    });

    it('records a data collection policy change in the audit log', async () => {
      await resetSettings(testOrganization.id, {});
      const admin = await insertTestUser({
        google_user_email: 'admin-settings@example.com',
        google_user_name: 'Admin Settings User',
        is_admin: false,
      });
      await addUserToOrganization(testOrganization.id, admin.id, 'admin');
      const caller = await createCallerForRouter(testRouter, admin.id);

      const save = (dataCollection: 'allow' | 'deny' | null) =>
        caller.organizations.settings.updateDataCollection({
          organizationId: testOrganization.id,
          dataCollection,
        });

      await save('deny');
      await save('deny');
      await save(null);
      await save(null);

      const auditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id))
        .orderBy(organization_audit_logs.created_at, organization_audit_logs.id);

      expect(auditLogs.map(log => log.message)).toEqual([
        'Data collection: denied',
        'Data collection: Kilo default',
      ]);
      for (const log of auditLogs) {
        expect(log.action).toBe('organization.settings.change');
        expect(log.actor_id).toBe(admin.id);
        expect(log.actor_email).toBe('admin-settings@example.com');
      }
    });
  });

  describe('browser control', () => {
    async function resetBrowserControl() {
      await mutateOrganizationSettings(testOrganization.id, () => ({}));
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id));
    }

    it('saves the control mode and normalizes the allowed origins', async () => {
      await resetBrowserControl();
      const caller = await createCallerForRouter(testRouter, owner.id);

      const result = await caller.organizations.settings.updateBrowserControl({
        organizationId: testOrganization.id,
        browserControl: 'playwright_only',
        browserAllowedOrigins: [
          'https://example.com/',
          'https://EXAMPLE.com',
          'http://localhost:3000',
        ],
      });

      expect(result).toEqual({
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'http://localhost:3000'],
      });

      const stored = await getOrganizationById(testOrganization.id);
      expect(stored?.settings.browserControl).toBe('playwright_only');
      expect(stored?.settings.browserAllowedOrigins).toEqual([
        'https://example.com',
        'http://localhost:3000',
      ]);
    });

    it('rejects a stored origin with a path', async () => {
      await resetBrowserControl();
      const caller = await createCallerForRouter(testRouter, owner.id);

      await expect(
        caller.organizations.settings.updateBrowserControl({
          organizationId: testOrganization.id,
          browserControl: 'allow',
          browserAllowedOrigins: ['https://example.com/checkout'],
        })
      ).rejects.toThrow();
    });

    it('rejects changes by members and billing managers', async () => {
      await resetBrowserControl();

      for (const user of [member, billingManager]) {
        const caller = await createCallerForRouter(testRouter, user.id);
        await expect(
          caller.organizations.settings.updateBrowserControl({
            organizationId: testOrganization.id,
            browserControl: 'off',
            browserAllowedOrigins: [],
          })
        ).rejects.toThrow();
      }

      const stored = await getOrganizationById(testOrganization.id);
      expect(stored?.settings.browserControl).toBeUndefined();
    });

    it('records one audit log entry per change', async () => {
      await resetBrowserControl();
      const caller = await createCallerForRouter(testRouter, owner.id);
      const save = (browserControl: 'allow' | 'playwright_only' | 'off') =>
        caller.organizations.settings.updateBrowserControl({
          organizationId: testOrganization.id,
          browserControl,
          browserAllowedOrigins: ['https://example.com'],
        });

      await save('off');
      await save('off');
      await save('allow');

      const auditLogs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, testOrganization.id))
        .orderBy(organization_audit_logs.created_at, organization_audit_logs.id);

      expect(auditLogs.map(log => log.message)).toEqual([
        'Browser control: off (allowed origins: https://example.com)',
        'Browser control: allow (allowed origins: https://example.com)',
      ]);
      for (const log of auditLogs) {
        expect(log.action).toBe('organization.settings.change');
        expect(log.actor_id).toBe(owner.id);
      }
    });
  });
});
