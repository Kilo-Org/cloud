import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { getAuthorizedOrgContextOrSupport } from '@/lib/organizations/organization-auth';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import {
  KILO_AUTO_FREE_MODEL,
  ORG_AUTO_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { getOrganizationGroupPolicyContext } from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';

jest.mock('@/lib/organizations/organization-auth');
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getModelIdToProviderSlugsIndex: jest.fn(),
    getProviderSlugsForModel: jest.fn(),
    getProviderSlugsForModels: jest.fn(),
  })
);
jest.mock('@kilocode/web-shared/lib/organizations/organization-group-policy-context.server', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server'
  );
  return {
    ...actual,
    getOrganizationGroupPolicyContext: jest.fn(
      actual.getOrganizationGroupPolicyContext as (...args: unknown[]) => Promise<unknown>
    ),
  };
});

const mockedGetAuthorizedOrgContext = jest.mocked(getAuthorizedOrgContextOrSupport);
const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetModelIdToProviderSlugsIndex = jest.mocked(getModelIdToProviderSlugsIndex);
const mockedGetProviderSlugsForModel = jest.mocked(getProviderSlugsForModel);
const mockedGetProviderSlugsForModels = jest.mocked(getProviderSlugsForModels);
const mockedGetOrganizationGroupPolicyContext = jest.mocked(getOrganizationGroupPolicyContext);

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

describe('GET /api/organizations/[id]/defaults', () => {
  beforeEach(() => {
    mockedGetAuthorizedOrgContext.mockReset();
    mockedGetEnhancedOpenRouterModels.mockReset();
    mockedGetModelIdToProviderSlugsIndex.mockReset();
    mockedGetProviderSlugsForModel.mockReset();
    mockedGetProviderSlugsForModels.mockReset();
    mockedGetOrganizationGroupPolicyContext.mockClear();
    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(new Map());
    mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));
    mockedGetProviderSlugsForModels.mockImplementation(
      async modelIds => new Map(modelIds.map(modelId => [modelId, new Set(['openai'])]))
    );
  });

  afterEach(async () => {
    // Clean up in FK-safe order
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organization_memberships);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(organizations);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  test('no policy returns PRIMARY_DEFAULT_MODEL without calling OpenRouter', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Test Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('should not be called'));

    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          settings: {},
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe(PRIMARY_DEFAULT_MODEL);
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('a UTS caller reads the authorized row when the path spells the UUID in another case', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Uppercase UTS Org', user.id);
    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('should not be called'));

    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {},
        },
        userBearerFamily: 'uts',
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id.toUpperCase() }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ defaultModel: PRIMARY_DEFAULT_MODEL });
    expect(mockedGetOrganizationGroupPolicyContext).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: organization.id,
        organization: expect.objectContaining({ id: organization.id }),
        subject: expect.objectContaining({ type: 'member' }),
      })
    );
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('Enterprise without configured restrictions still requires snapshot membership', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Enterprise Snapshot Org', user.id);
    mockedGetProviderSlugsForModel.mockResolvedValue(new Set());
    mockedGetProviderSlugsForModels.mockResolvedValue(new Map());
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel(PRIMARY_DEFAULT_MODEL)],
    });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {},
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(409);
  });

  test('deny list blocking PRIMARY_DEFAULT_MODEL falls back to first non-denied model from OpenRouter', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Test Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [
        makeOpenRouterModel(PRIMARY_DEFAULT_MODEL),
        makeOpenRouterModel('openai/gpt-4o'),
        makeOpenRouterModel('example-provider/model-1'),
      ],
    });

    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_deny_list: [PRIMARY_DEFAULT_MODEL],
          },
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe('openai/gpt-4o');
  });

  test('org-configured default model is returned when not denied', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Test Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('should not be called'));
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            default_model: 'openai/gpt-4o',
            model_deny_list: ['anthropic/claude-3-opus'],
          },
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe('openai/gpt-4o');
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('returns Organization Auto when it is configured as the organization default', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Test Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('should not be called'));
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            default_model: 'kilo-auto/org',
            org_auto_model: {
              routes: {},
              fallback_model: 'kilo-auto/balanced',
            },
          },
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe('kilo-auto/org');
  });

  // Kilo admins and parent-organization owners are authorized for an organization
  // without a membership row; they must not get a 500 from the group-policy lookup.
  test('authorized caller without direct membership resolves organization-level defaults', async () => {
    const owner = await insertTestUser();
    const organization = await createOrganization('Test Org', owner.id);
    const nonMemberAdmin = await insertTestUser();

    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...nonMemberAdmin, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: { ...organization, plan: 'enterprise' as const, settings: {} },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe(PRIMARY_DEFAULT_MODEL);
    expect(mockedGetOrganizationGroupPolicyContext).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: organization.id,
        organization: expect.objectContaining({ id: organization.id }),
        subject: expect.objectContaining({
          type: 'member',
          kiloUserId: nonMemberAdmin.id,
          allowNonMember: true,
        }),
      })
    );
  });

  test('non-enterprise organization skips group-policy context and returns global defaults', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Non-Enterprise Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('should not be called'));
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'teams' as const,
          settings: {},
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      defaultModel: PRIMARY_DEFAULT_MODEL,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
    expect(mockedGetOrganizationGroupPolicyContext).not.toHaveBeenCalled();
    expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
  });

  test('enterprise reads group policy and OpenRouter fallback through readDb', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Enterprise Read Replica Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel('openai/gpt-4o')],
    });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_deny_list: [PRIMARY_DEFAULT_MODEL],
          },
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ defaultModel: 'openai/gpt-4o' });
    expect(mockedGetOrganizationGroupPolicyContext).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: organization.id,
        organization: expect.objectContaining({ id: organization.id }),
        subject: expect.objectContaining({ allowNonMember: true }),
        fromDb: readDb,
      })
    );
    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
      expect.objectContaining({
        countryCode: null,
        fromDb: readDb,
      })
    );
  });

  test('prioritizes non-wildcard organization allow-list candidates before snapshot and OpenRouter scans', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Allow List Priority Org', user.id);

    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([['snapshot/first', new Set(['openai'])]])
    );
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel('snapshot/first')],
    });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_allow_list: ['openai/*', ORG_AUTO_MODEL.id, 'openai/allow-listed'],
          },
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      defaultModel: 'openai/allow-listed',
    });
    expect(mockedGetModelIdToProviderSlugsIndex).not.toHaveBeenCalled();
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('prioritizes selected group-policy allow-list candidates before snapshot scans', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Selected Policy Org', user.id);
    const enterpriseOrganization = { ...organization, plan: 'enterprise' as const, settings: {} };
    mockedGetOrganizationGroupPolicyContext.mockResolvedValueOnce({
      organization: enterpriseOrganization,
      defaultPolicies: [
        {
          type: 'model_access',
          data: {
            mode: 'selected',
            model_allow_list: ['openai/group-allow-listed'],
            provider_allow_list: [],
          },
        },
      ],
      groups: [],
      policyRevision: 1,
    });

    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([['snapshot/first', new Set(['openai'])]])
    );
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: enterpriseOrganization,
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      defaultModel: 'openai/group-allow-listed',
    });
    expect(mockedGetModelIdToProviderSlugsIndex).not.toHaveBeenCalled();
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('batches provider lookups once and deduplicates model ids across fallback stages', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Batched Fallback Org', user.id);

    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([
        [PRIMARY_DEFAULT_MODEL, new Set(['openai'])],
        ['snapshot/blocked', new Set(['openai'])],
        ['snapshot/allowed', new Set(['openai'])],
      ])
    );
    mockedGetProviderSlugsForModels.mockImplementation(async modelIds => {
      return new Map(
        modelIds.map(modelId => [
          modelId,
          modelId === 'snapshot/blocked' ? new Set<string>() : new Set(['openai']),
        ])
      );
    });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_deny_list: [PRIMARY_DEFAULT_MODEL],
          },
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      defaultModel: 'snapshot/allowed',
    });
    expect(mockedGetProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(mockedGetProviderSlugsForModels).toHaveBeenCalledWith([
      'snapshot/blocked',
      'snapshot/allowed',
    ]);
    expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
  });

  test('does not skip a model variant when its normalized sibling is denied earlier', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Variant Fallback Org', user.id);

    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([['example-provider/variant-model', new Set<string>()]])
    );
    mockedGetProviderSlugsForModels.mockImplementation(
      async modelIds =>
        new Map(
          modelIds.map(modelId => [
            modelId,
            modelId === 'example-provider/variant-model' ? new Set<string>() : new Set(['openai']),
          ])
        )
    );
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({
      data: [makeOpenRouterModel('example-provider/variant-model:free')],
    });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_deny_list: [PRIMARY_DEFAULT_MODEL],
          },
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      defaultModel: 'example-provider/variant-model:free',
    });
    expect(mockedGetProviderSlugsForModels).toHaveBeenCalledWith([
      'example-provider/variant-model',
    ]);
    expect(mockedGetProviderSlugsForModels).toHaveBeenCalledWith([
      'example-provider/variant-model:free',
    ]);
  });

  test('does not batch provider lookups when candidates are decided without provider resolution', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Denied Before Lookup Org', user.id);

    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(
      new Map([[PRIMARY_DEFAULT_MODEL, new Set(['openai'])]])
    );
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [] });
    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            model_deny_list: [PRIMARY_DEFAULT_MODEL],
          },
        },
      },
    });

    const response = await GET(new NextRequest('https://example.com'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(409);
    expect(mockedGetProviderSlugsForModels).not.toHaveBeenCalled();
    expect(mockedGetProviderSlugsForModel).not.toHaveBeenCalled();
  });

  test('returns 409 when all available models are blocked by policy', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Test Org', user.id);

    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [] });
    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(new Map());

    mockedGetAuthorizedOrgContext.mockResolvedValue({
      success: true,
      data: {
        user: { ...user, role: 'owner' },
        access: { kind: 'member', role: 'owner' },
        organization: {
          ...organization,
          plan: 'enterprise' as const,
          settings: {
            provider_allow_list: [],
          },
        },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toEqual({
      error:
        "No valid models are available — all models are blocked by this organization's policy.",
    });
  });
});
