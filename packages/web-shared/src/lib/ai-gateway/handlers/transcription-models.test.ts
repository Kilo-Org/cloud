import { beforeEach, describe, expect, test } from '@jest/globals';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { handleTranscriptionModelsRequest } from './transcription-models';
import { getOpenRouterTranscriptionModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import {
  getEffectiveModelDecision,
  resolveOrganizationMemberModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getOpenRouterTranscriptionModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    getEffectiveModelDecision: jest.fn(),
    resolveOrganizationMemberModelPolicy: jest.fn(),
  })
);

function makeModel(id: string): OpenRouterCatalogModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: {
      input_modalities: ['audio'],
      output_modalities: ['text'],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
  };
}

const catalog = { data: [makeModel('openai/whisper-1'), makeModel('openai/gpt-4o-transcribe')] };
const PUBLIC_CACHE_CONTROL = 'public, max-age=0, s-maxage=60, stale-while-revalidate=60';

function request(headers?: Record<string, string>, method = 'GET') {
  return new Request('https://example.test', { method, headers });
}

describe('GET /api/gateway/transcription-models', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getOpenRouterTranscriptionModels).mockResolvedValue(catalog);
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: null,
      organizationId: null,
      authFailedResponse: null,
    } as never);
    jest.mocked(resolveOrganizationMemberModelPolicy).mockResolvedValue({} as never);
    jest.mocked(getEffectiveModelDecision).mockResolvedValue({ allowed: true });
  });

  test('returns the public catalog with public cache headers and an ETag', async () => {
    const response = await handleTranscriptionModelsRequest(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toMatch(/^"[0-9a-f]{64}"$/);
    await expect(response.json()).resolves.toEqual(catalog);
    expect(jest.mocked(resolveOrganizationMemberModelPolicy)).not.toHaveBeenCalled();
  });

  test('returns 304 for a matching If-None-Match', async () => {
    const initial = await handleTranscriptionModelsRequest(request());
    const etag = initial.headers.get('ETag');
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

    const response = await handleTranscriptionModelsRequest(
      request({ 'If-None-Match': etag as string })
    );

    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Cache-Control')).toBe(PUBLIC_CACHE_CONTROL);
    expect(response.headers.get('Vary')).toBe('Authorization');
    expect(response.headers.get('ETag')).toBe(etag);
  });

  test('HEAD returns the GET headers with an empty body', async () => {
    const get = await handleTranscriptionModelsRequest(request());
    const head = await handleTranscriptionModelsRequest(request(undefined, 'HEAD'));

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

    const response = await handleTranscriptionModelsRequest(
      request({ Authorization: 'Bearer some-token' })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Vary')).toBeNull();
  });

  test('returns the member catalog with `private, no-store`', async () => {
    jest.mocked(getUserFromAuth).mockResolvedValue({
      user: { id: 'user-id' },
      organizationId: 'org-1',
      authFailedResponse: null,
    } as never);
    jest.mocked(getEffectiveModelDecision).mockImplementation(async (_policy, modelId) => ({
      allowed: modelId === 'openai/whisper-1',
    }));

    const response = await handleTranscriptionModelsRequest(new Request('https://example.test'));

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({ data: [makeModel('openai/whisper-1')] });
    expect(jest.mocked(resolveOrganizationMemberModelPolicy).mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      kiloUserId: 'user-id',
      fromDb: expect.anything(),
    });
  });
});
