import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createSessionCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type * as NamedPolicyServer from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import type * as TrpcServer from '@trpc/server';

let mockForceMissingMembership = false;

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server',
  () => {
    const actual = jest.requireActual<typeof NamedPolicyServer>(
      '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server'
    );
    const { TRPCError } = jest.requireActual<typeof TrpcServer>('@trpc/server');
    return {
      ...actual,
      getNamedPolicyV2MemberSnapshot: async (
        ...args: Parameters<typeof actual.getNamedPolicyV2MemberSnapshot>
      ) => {
        if (mockForceMissingMembership) {
          mockForceMissingMembership = false;
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message: 'Direct organization membership is required.',
          });
        }
        return actual.getNamedPolicyV2MemberSnapshot(...args);
      },
    };
  }
);
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getModelIdToProviderSlugsIndex: jest.fn(),
    getProviderSlugsForModel: jest.fn(),
    getProviderSlugsForModels: jest.fn(),
  })
);

const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetModelIdToProviderSlugsIndex = jest.mocked(getModelIdToProviderSlugsIndex);
const mockedGetProviderSlugsForModel = jest.mocked(getProviderSlugsForModel);
const mockedGetProviderSlugsForModels = jest.mocked(getProviderSlugsForModels);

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
      context_length: null,
      max_completion_tokens: null,
    },
    pricing: {
      prompt: '0',
      completion: '0',
    },
    context_length: 0,
    per_request_limits: null,
    supported_parameters: [],
  };
}

describe('organizations.effectivePolicies router', () => {
  beforeEach(() => {
    mockForceMissingMembership = false;
    mockedGetEnhancedOpenRouterModels.mockReset();
    mockedGetModelIdToProviderSlugsIndex.mockReset();
    mockedGetProviderSlugsForModel.mockReset();
    mockedGetProviderSlugsForModels.mockReset();
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel(PRIMARY_DEFAULT_MODEL)],
    });
    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([[PRIMARY_DEFAULT_MODEL, new Set(['openai'])]])
    );
    mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));
    mockedGetProviderSlugsForModels.mockImplementation(
      async modelIds => new Map(modelIds.map(modelId => [modelId, new Set(['openai'])]))
    );
  });

  afterEach(cleanupDbForTest);

  test('getBrowserPolicy returns the stored policy to a member and denies non-members', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective browser policy org',
      owner.id,
      0,
      {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com'],
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });

    const outsiderCaller = await createSessionCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('getGuardrails returns the effective member guardrails policy', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective guardrails org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        guardrails: {
          mcp: { enforcement: 'enforce' },
          skill: { enabled: true, scan_before_use: false },
        },
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getGuardrails({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({
      mcp: { enforcement: 'enforce', allowedServers: [] },
      skill: { enabled: true, scanBeforeUse: false },
      outputScan: { enabled: false, buffersResponses: false },
    });
  });

  test('getDefaults applies policy to the default model while Auto Free stays exempt', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective defaults org',
      owner.id,
      0,
      {
        default_model: PRIMARY_DEFAULT_MODEL,
        model_deny_list: [PRIMARY_DEFAULT_MODEL, KILO_AUTO_FREE_MODEL.id],
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel(PRIMARY_DEFAULT_MODEL), makeOpenRouterModel('openai/gpt-4o')],
    });

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getDefaults({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      defaultModel: 'openai/gpt-4o',
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  test('getDefaults throws CONFLICT when every model is blocked by policy', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective defaults blocked org',
      owner.id,
      0,
      { provider_allow_list: [] },
      false
    );

    const ownerCaller = await createSessionCallerForUser(owner.id);
    await expect(
      ownerCaller.organizations.effectivePolicies.getDefaults({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('getPermissionPolicy returns a member snapshot and maps missing direct membership to FORBIDDEN', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective permission policy org',
      owner.id,
      0,
      {},
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({
      organization_id: organization.id,
      managed: false,
      policy: {},
    });

    mockForceMissingMembership = true;
    await expect(
      memberCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const outsiderCaller = await createSessionCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('permissionPolicyRead UTS callers need a signed organization', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective policy UTS org',
      owner.id,
      0,
      {},
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');
    const forbidden = {
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    };

    const unboundPermissionPolicy = await createUtsBearerCallerForUser(member.id, {
      utsVerifiedScope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    });
    await expect(
      unboundPermissionPolicy.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject(forbidden);
    await expect(
      unboundPermissionPolicy.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject(forbidden);

    const boundPermissionPolicy = await createUtsBearerCallerForUser(member.id, {
      utsVerifiedScope: KILO_API_UTS_SCOPES.permissionPolicyRead,
      signedOrganizationId: organization.id,
    });
    await expect(
      boundPermissionPolicy.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({ organization_id: organization.id });
    await expect(
      boundPermissionPolicy.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({ browserControl: 'allow' });

    const personalOrganizationsRead = await createUtsBearerCallerForUser(member.id, {
      utsVerifiedScope: KILO_API_UTS_SCOPES.organizationsRead,
    });
    await expect(
      personalOrganizationsRead.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({ browserControl: 'allow' });
  });
});
