import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextResponse } from 'next/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { handleEmbeddingModelsRequest } from './embedding-models';
import {
  KILO_DEFAULT_EMBEDDING_MODEL,
  type KiloEmbeddingModelCatalog,
} from '@kilocode/web-shared/lib/ai-gateway/embeddings/kilo-embedding-models';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  getEffectiveModelDecision,
  getProviderLookupForModels,
  resolveOrganizationMemberModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

jest.mock('@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models', () => ({
  getKiloEmbeddingModelCatalogFromDatabase: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    getEffectiveModelDecision: jest.fn(),
    getProviderLookupForModels: jest.fn(),
    resolveOrganizationDefaultModelPolicy: jest.fn(),
    resolveOrganizationMemberModelPolicy: jest.fn(),
  })
);

const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test', { method, headers });
}

const catalog = {
  defaultModel: KILO_DEFAULT_EMBEDDING_MODEL,
  models: [
    {
      id: KILO_DEFAULT_EMBEDDING_MODEL,
      name: 'Mistral Embed 2312',
      dimension: 1024,
      scoreThreshold: 0.35,
      dimensionMode: 'fixed',
    },
    {
      id: 'openai/text-embedding-3-small',
      name: 'OpenAI Text Embedding 3 Small',
      dimension: 1536,
      scoreThreshold: 0.4,
    },
    { id: 'new/embedding-model', name: 'New embedding model', scoreThreshold: 0.35 },
  ],
  aliases: {
    'mistral-embed-2312': KILO_DEFAULT_EMBEDDING_MODEL,
    'text-embedding-3-small': 'openai/text-embedding-3-small',
  },
} satisfies KiloEmbeddingModelCatalog;

const policy = {
  requireModelInCurrentSnapshot: true,
  organizationModelDenyList: [],
  memberGrant: {
    mode: 'selected',
    includeOrganizationBaseline: false,
    modelAllowList: new Set<string>(),
    providerAllowList: new Set<string>(),
  },
  policyRevision: 1,
  customLlmGrantee: { organizationId: 'org-id', groupIds: [] },
} satisfies Awaited<ReturnType<typeof resolveOrganizationMemberModelPolicy>>;

describe('GET /api/v1/embedding-models', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getKiloEmbeddingModelCatalogFromDatabase).mockResolvedValue(catalog);
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json(failureResult('Unauthorized'), { status: 401 }),
    });
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue(policy);
    jest.mocked(getProviderLookupForModels).mockImplementation(async modelIds => {
      const providers = new Map(modelIds.map(id => [id, new Set([id])]));
      return async modelId => providers.get(modelId) ?? new Set();
    });
    jest.mocked(getEffectiveModelDecision).mockResolvedValue({ allowed: true });
  });

  test('returns the database catalog without an organization', async () => {
    const response = await handleEmbeddingModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    await expect(response.json()).resolves.toEqual(catalog);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(resolveOrganizationMemberModelPolicy).not.toHaveBeenCalled();
  });

  test('keeps the public catalog when optional authentication fails', async () => {
    jest.mocked(getUserFromAuth).mockRejectedValue(new Error('No authentication'));

    const response = await handleEmbeddingModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    await expect(response.json()).resolves.toEqual(catalog);
    expect(getUserFromAuth).not.toHaveBeenCalled();
  });

  test('returns 304 for a matching If-None-Match', async () => {
    const initial = await handleEmbeddingModelsRequest(request());
    const etag = initial.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const response = await handleEmbeddingModelsRequest(
      request({ 'If-None-Match': `"other", ${etag}` })
    );

    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toBe(etag);
  });

  test('HEAD returns the GET headers with an empty body', async () => {
    const get = await handleEmbeddingModelsRequest(request());
    const head = await handleEmbeddingModelsRequest(request(undefined, 'HEAD'));

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('ETag')).toBe(get.headers.get('ETag'));
    expect(head.headers.get('Content-Type')).toBe(get.headers.get('Content-Type'));
    expect(head.headers.get('Content-Length')).toBe(get.headers.get('Content-Length'));
    expect(head.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(head.headers.get('Vary')).toBe('Authorization');
  });

  test('keeps responses private when a non-anonymous Authorization header is sent', async () => {
    jest.mocked(getUserFromAuth).mockRejectedValue(new Error('No authentication'));

    const response = await handleEmbeddingModelsRequest(
      request({ Authorization: 'Bearer some-token' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBeNull();
  });

  test('skips legacy personal bearer authentication while keeping responses private', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: 'user-id' } as NonNullable<Awaited<ReturnType<typeof getUserFromAuth>>['user']>,
      organizationId: 'org-id',
      authFailedResponse: null,
    });

    const response = await handleEmbeddingModelsRequest(
      request({ Authorization: 'Bearer personal-token' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual(catalog);
    expect(getUserFromAuth).not.toHaveBeenCalled();
    expect(resolveOrganizationMemberModelPolicy).not.toHaveBeenCalled();
  });

  test('returns a retryable unavailable response when stored metadata and upstream fallback fail', async () => {
    jest.mocked(getKiloEmbeddingModelCatalogFromDatabase).mockResolvedValue(null);

    const response = await handleEmbeddingModelsRequest(new Request('https://example.test'));

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    await expect(response.json()).resolves.toEqual({
      error: 'Embedding model metadata is temporarily unavailable.',
    });
  });

  describe('organization policies', () => {
    beforeEach(() => {
      jest.mocked(getUserFromAuth).mockResolvedValue({
        user: { id: 'user-id' } as NonNullable<Awaited<ReturnType<typeof getUserFromAuth>>['user']>,
        organizationId: 'org-id',
        authFailedResponse: null,
      });
    });

    test('resolves policy once with readDb and checks every discovered model', async () => {
      const response = await handleEmbeddingModelsRequest(
        request({ [ORGANIZATION_ID_HEADER]: 'org-id' })
      );

      expect(resolveOrganizationMemberModelPolicy).toHaveBeenCalledTimes(1);
      const [policyInput] = jest.mocked(resolveOrganizationMemberModelPolicy).mock.calls[0];
      expect({
        organizationId: policyInput.organizationId,
        kiloUserId: policyInput.kiloUserId,
      }).toEqual({
        organizationId: 'org-id',
        kiloUserId: 'user-id',
      });
      expect(policyInput.fromDb === readDb).toBe(true);
      expect(getProviderLookupForModels).toHaveBeenCalledTimes(1);
      expect(getProviderLookupForModels).toHaveBeenCalledWith(
        catalog.models.map(model => model.id)
      );
      expect(jest.mocked(getEffectiveModelDecision).mock.calls).toEqual(
        catalog.models.map(model => [policy, model.id, expect.any(Function)])
      );
      const providerLookup = jest.mocked(getEffectiveModelDecision).mock.calls[0]?.[2];
      await expect(providerLookup?.(KILO_DEFAULT_EMBEDDING_MODEL)).resolves.toEqual(
        new Set([KILO_DEFAULT_EMBEDDING_MODEL])
      );
      await expect(response.json()).resolves.toEqual(catalog);
    });

    test('filters denied models and aliases and selects the first allowed default', async () => {
      jest.mocked(getEffectiveModelDecision).mockImplementation(async (_policy, modelId) => ({
        allowed: modelId !== KILO_DEFAULT_EMBEDDING_MODEL,
      }));

      const response = await handleEmbeddingModelsRequest(
        request({ [ORGANIZATION_ID_HEADER]: 'org-id' })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-store');
      await expect(response.json()).resolves.toEqual({
        defaultModel: 'openai/text-embedding-3-small',
        models: catalog.models.slice(1),
        aliases: { 'text-embedding-3-small': 'openai/text-embedding-3-small' },
      });
    });

    test('returns 409 when no discovered model is allowed', async () => {
      jest.mocked(getEffectiveModelDecision).mockResolvedValue({ allowed: false });

      const response = await handleEmbeddingModelsRequest(
        request({ [ORGANIZATION_ID_HEADER]: 'org-id' })
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: 'No embedding models are available through your organization groups.',
      });
    });
  });
});
