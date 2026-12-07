import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET } from './route';
import { getAuthorizedOrgContextOrSupport } from '@/lib/organizations/organization-auth';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';

jest.mock('@/lib/organizations/organization-auth');
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getModelIdToProviderSlugsIndex: jest.fn(),
    getProviderSlugsForModel: jest.fn(),
  })
);

const mockedGetAuthorizedOrgContext = jest.mocked(getAuthorizedOrgContextOrSupport);
const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetModelIdToProviderSlugsIndex = jest.mocked(getModelIdToProviderSlugsIndex);
const mockedGetProviderSlugsForModel = jest.mocked(getProviderSlugsForModel);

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
    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(new Map());
    mockedGetProviderSlugsForModel.mockResolvedValue(new Set(['openai']));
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
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('Enterprise without configured restrictions still requires snapshot membership', async () => {
    const user = await insertTestUser();
    const organization = await createOrganization('Enterprise Snapshot Org', user.id);
    mockedGetProviderSlugsForModel.mockResolvedValue(new Set());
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
        organization: { ...organization, settings: {} },
      },
    });

    const response = await GET(new NextRequest('http://localhost:3000'), {
      params: Promise.resolve({ id: organization.id }),
    });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.defaultModel).toBe(PRIMARY_DEFAULT_MODEL);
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
