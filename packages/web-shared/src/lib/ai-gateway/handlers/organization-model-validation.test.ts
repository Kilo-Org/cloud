import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleOrganizationCatalogRequest } from '@kilocode/web-shared/lib/organizations/organization-settings-route-handler';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { handleOrganizationModelValidationRequest } from './organization-model-validation';

jest.mock('@kilocode/web-shared/lib/organizations/organization-settings-route-handler', () => ({
  handleOrganizationCatalogRequest: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-small-model-override', () => ({
  getAutoSmallModelOverrideForCatalog: async () => ({ override: null, lookupSucceeded: true }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache', () => ({
  getCachedRoutingTable: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-model/resolution', () => ({
  getAutoFreeCandidates: jest.fn(),
}));

const { getCachedRoutingTable } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-routing-table-cache'
);
const { getAutoFreeCandidates } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/auto-model/resolution'
);

const mockedHandleTRPCRequest = jest.mocked(handleOrganizationCatalogRequest);
const listAvailableModels = jest.fn();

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

function request(modelId: string) {
  return new NextRequest('http://localhost:3000/api/organizations/org-1/models/validate', {
    method: 'POST',
    body: JSON.stringify({ modelId }),
  });
}

describe('POST /api/organizations/[id]/models/validate', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getCachedRoutingTable).mockResolvedValue(null);
    jest.mocked(getAutoFreeCandidates).mockResolvedValue([]);
    listAvailableModels.mockResolvedValue({ data: [makeModel('available/model')] });
    mockedHandleTRPCRequest.mockImplementation(async (request, handler) => {
      const result = await handler(
        { organizations: { settings: { listAvailableModels } } } as never,
        { user: { id: 'user-1' } } as never
      );
      return NextResponse.json(result);
    });
  });

  test('validates against the authorized organization catalog', async () => {
    const response = await handleOrganizationModelValidationRequest(request('available/model'), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(listAvailableModels).toHaveBeenCalledWith({ organizationId: 'org-1' });
    await expect(response.json()).resolves.toEqual({ valid: true });
  });

  test('reports an organization-unavailable model without policy details', async () => {
    const response = await handleOrganizationModelValidationRequest(request('missing/model'), {
      params: Promise.resolve({ id: 'org-1' }),
    });

    await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
  });

  test('rejects an invalid body before invoking organization authorization', async () => {
    const response = await handleOrganizationModelValidationRequest(
      new NextRequest('http://localhost:3000/api/organizations/org-1/models/validate', {
        method: 'POST',
        body: JSON.stringify({ modelId: '' }),
      }),
      { params: Promise.resolve({ id: 'org-1' }) }
    );

    expect(response.status).toBe(400);
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('rejects malformed JSON before invoking organization authorization', async () => {
    const response = await handleOrganizationModelValidationRequest(
      new NextRequest('http://localhost:3000/api/organizations/org-1/models/validate', {
        method: 'POST',
        body: '{not json',
      }),
      { params: Promise.resolve({ id: 'org-1' }) }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid JSON body' });
    expect(mockedHandleTRPCRequest).not.toHaveBeenCalled();
  });

  test('reports an auto-routing model removed by the listing composition as unavailable', async () => {
    listAvailableModels.mockResolvedValue({ data: [makeModel(KILO_AUTO_FREE_MODEL.id)] });

    const response = await handleOrganizationModelValidationRequest(
      request(KILO_AUTO_FREE_MODEL.id),
      { params: Promise.resolve({ id: 'org-1' }) }
    );

    await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
  });

  test('matches the trimmed model ID in the organization catalog', async () => {
    const response = await handleOrganizationModelValidationRequest(
      request('  available/model  '),
      { params: Promise.resolve({ id: 'org-1' }) }
    );

    await expect(response.json()).resolves.toEqual({ valid: true });
  });
});
