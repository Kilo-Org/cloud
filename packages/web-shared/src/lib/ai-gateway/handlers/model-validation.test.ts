import { beforeEach, describe, expect, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest, NextResponse } from 'next/server';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { getDirectByokModelsForUser } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import type * as Drizzle from '@kilocode/web-shared/lib/drizzle';
import { handleModelValidationRequest } from './model-validation';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
  buildAutoModelCatalogEntry: (model: { id: string; name: string }) => ({
    id: model.id,
    name: model.name,
  }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.requireActual('@kilocode/web-shared/lib/ai-gateway/byok')
    .addDirectByokCatalogAvailability,
  addUserByokAvailability: jest.fn(async (models: unknown[]) => models),
  getEnabledByokProviders: jest.fn(async () => []),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-routers', () => ({
  listUsableCustomRouters: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-models', () => ({
  addAutoRoutingModels: jest.fn(async (models: unknown[]) => models),
  addCustomRouterModels: jest.requireActual(
    '@kilocode/web-shared/lib/ai-gateway/auto-routing-models'
  ).addCustomRouterModels,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));

const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetDirectByokModelsForUser = jest.mocked(getDirectByokModelsForUser);
const mockedListUsableCustomRouters = jest.mocked(listUsableCustomRouters);
const mockedGetAvailableModelsForOrganization = jest.mocked(getAvailableModelsForOrganization);
const mockedAddAutoRoutingModels = jest.mocked(addAutoRoutingModels);

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
    supported_parameters: ['tools'],
  };
}

function request(modelId: string, headers?: HeadersInit) {
  return new NextRequest('http://localhost:3000/api/openrouter/models/validate', {
    method: 'POST',
    headers,
    body: JSON.stringify({ modelId }),
  });
}

/** A browser session: a request without any credential is never checked for an account. */
const SESSION = { cookie: 'session=fixture' };

describe('POST /api/openrouter/models/validate', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [makeModel('available/model')] });
    mockedGetDirectByokModelsForUser.mockResolvedValue([]);
    const byok = jest.requireMock('@kilocode/web-shared/lib/ai-gateway/byok');
    jest.mocked(byok.getEnabledByokProviders).mockResolvedValue([]);
    jest
      .mocked(byok.addUserByokAvailability)
      .mockImplementation(async (models: unknown[]) => models);
    const directByok = jest.requireMock(
      '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
    );
    jest.mocked(directByok.getDirectByokCatalogServingForKeys).mockResolvedValue(new Map());
    mockedListUsableCustomRouters.mockResolvedValue([]);
    mockedGetAvailableModelsForOrganization.mockResolvedValue({ data: [] } as never);
    mockedAddAutoRoutingModels.mockImplementation(async models => models);
  });

  test('confirms a Kilo-eligible catalog model without an account check', async () => {
    const response = await handleModelValidationRequest(request('available/model'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ valid: true });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  test('validates against the catalog for the request country', async () => {
    await handleModelValidationRequest(request('available/model', { 'x-vercel-ip-country': 'CU' }));

    expect(mockedGetEnhancedOpenRouterModels).toHaveBeenCalledWith(
      expect.objectContaining({ countryCode: 'CU' })
    );
    expect(mockedGetEnhancedOpenRouterModels.mock.calls[0]?.[0].fromDb).toBe(readDb);
  });

  test('does not expose details for an unavailable model', async () => {
    const response = await handleModelValidationRequest(request('missing/model'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
  });

  test('uses the public catalog after failed optional authentication', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      organizationId: null,
      authFailedResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never);

    const response = await handleModelValidationRequest(request('available/model', SESSION));

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      expectedAudience: KILO_GATEWAY_AUDIENCE,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ valid: true });
  });

  test('rejects organization-scoped validation through the personal endpoint', async () => {
    const response = await handleModelValidationRequest(
      request('available/model', { [ORGANIZATION_ID_HEADER]: 'organization-id' })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Organization-scoped validation must use /api/organizations/[id]/models/validate',
    });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('returns a service failure when catalog construction fails', async () => {
    mockedGetEnhancedOpenRouterModels.mockRejectedValue(new Error('catalog unavailable'));

    const response = await handleModelValidationRequest(request('available/model'));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Failed to validate model',
      message: 'Error from model catalog',
    });
  });

  test('returns a service failure when a personal router cannot be loaded', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { id: 'router-owner' },
      organizationId: null,
      authFailedResponse: null,
    } as never);
    mockedListUsableCustomRouters.mockRejectedValue(new Error('database unavailable'));

    const response = await handleModelValidationRequest(
      request('kilo-auto/custom/efficient', SESSION)
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Failed to validate model',
      message: 'Error from model catalog',
    });
  });

  test('rejects an invalid body without reading a catalog', async () => {
    const response = await handleModelValidationRequest(
      new NextRequest('http://localhost:3000/api/openrouter/models/validate', {
        method: 'POST',
        body: JSON.stringify({ modelId: '' }),
      })
    );

    expect(response.status).toBe(400);
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('rejects malformed JSON before authentication or catalog reads', async () => {
    const response = await handleModelValidationRequest(
      new NextRequest('http://localhost:3000/api/openrouter/models/validate', {
        method: 'POST',
        body: '{not json',
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
  });

  test('matches the trimmed model ID', async () => {
    const response = await handleModelValidationRequest(request('  available/model  '));

    await expect(response.json()).resolves.toEqual({ valid: true });
  });

  describe('organization-bound credentials', () => {
    function signInAsOrganizationMember() {
      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: 'member-1' },
        organizationId: 'org-1',
        authFailedResponse: null,
      } as never);
    }

    test('answers a member from the organization catalog', async () => {
      signInAsOrganizationMember();
      mockedGetAvailableModelsForOrganization.mockResolvedValue({
        data: [makeModel('org/available')],
      } as never);

      const response = await handleModelValidationRequest(request('org/available', SESSION));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: true });
      const [organizationId, subject, audience, options] =
        mockedGetAvailableModelsForOrganization.mock.calls[0]!;
      expect(organizationId).toBe('org-1');
      expect(subject).toEqual({ type: 'member', kiloUserId: 'member-1' });
      expect(audience).toBe('member');
      expect(options.fromDb).toBe(readDb);
      expect(options.countryCode).toBeNull();
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
      expect(mockedGetDirectByokModelsForUser).not.toHaveBeenCalled();
    });

    test('reports a model the organization catalog omits as unavailable', async () => {
      signInAsOrganizationMember();
      mockedGetAvailableModelsForOrganization.mockResolvedValue({
        data: [makeModel('org/available')],
      } as never);

      const response = await handleModelValidationRequest(request('catalog/denied', SESSION));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
    });

    test('does not fall back to the personal catalog when the organization has no models', async () => {
      signInAsOrganizationMember();

      const response = await handleModelValidationRequest(request('available/model', SESSION));

      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
    });

    test('validates a custom router usable in the organization context', async () => {
      signInAsOrganizationMember();
      mockedListUsableCustomRouters.mockResolvedValue([
        {
          id: '00000000-0000-4000-8000-000000000002',
          ownerType: 'org',
          ownerId: 'org-1',
          slug: 'efficient',
          name: 'Efficient',
          baseRouter: 'efficient',
          mode: 'best_accuracy',
          entries: [{ kind: 'gateway', model: 'openai/gpt-5.4-mini' }],
          defaultEntryKey: 'gateway:openai/gpt-5.4-mini',
        },
      ]);

      const response = await handleModelValidationRequest(
        request('kilo-auto/custom/org/efficient', SESSION)
      );

      await expect(response.json()).resolves.toEqual({ valid: true });
      expect(mockedGetAvailableModelsForOrganization).toHaveBeenCalled();
      expect(mockedListUsableCustomRouters).toHaveBeenCalledWith({
        userId: 'member-1',
        organizationId: 'org-1',
      });
    });

    test('answers unavailable when the organization routers cannot be listed', async () => {
      signInAsOrganizationMember();
      mockedListUsableCustomRouters.mockRejectedValue(new Error('database unavailable'));

      const response = await handleModelValidationRequest(
        request('kilo-auto/custom/org/efficient', SESSION)
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
    });

    test('answers unavailable when the membership is not visible', async () => {
      signInAsOrganizationMember();
      mockedGetAvailableModelsForOrganization.mockRejectedValue(
        new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'You do not have direct access to this organization',
        })
      );

      const response = await handleModelValidationRequest(request('org/available', SESSION));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
      expect(mockedGetEnhancedOpenRouterModels).not.toHaveBeenCalled();
    });

    test('reports unavailable when the organization no longer exists', async () => {
      signInAsOrganizationMember();
      mockedGetAvailableModelsForOrganization.mockRejectedValue(
        new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' })
      );

      const response = await handleModelValidationRequest(request('org/available', SESSION));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
    });

    test('keeps the personal catalog for a personal credential', async () => {
      mockedGetUserFromAuth.mockResolvedValue({
        user: { id: 'personal-1' },
        organizationId: null,
        authFailedResponse: null,
      } as never);

      const response = await handleModelValidationRequest(request('available/model', SESSION));

      await expect(response.json()).resolves.toEqual({ valid: true });
      expect(mockedGetAvailableModelsForOrganization).not.toHaveBeenCalled();
    });
  });
});
