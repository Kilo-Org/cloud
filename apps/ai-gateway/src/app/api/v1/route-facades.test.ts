jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/organization-models', () => ({
  handleOrganizationModelsRequest: jest.fn(),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import * as llmProxy from './[...path]/route';
import * as llmProxyV1beta from '../v1beta/[...path]/route';
import * as isolatedInference from './isolated/[...path]/route';
import * as audioTranscriptions from './audio/transcriptions/route';
import * as embeddingModels from './embedding-models/route';
import * as embeddings from './embeddings/route';
import * as modelsByProvider from './models-by-provider/route';
import * as modelEndpoints from './models/[provider]/[model]/endpoints/route';
import * as models from './models/route';
import * as modelValidation from './models/validate/route';
import * as organizationModelValidation from './organizations/[id]/models/validate/route';
import * as profile from './profile/route';
import * as providers from './providers/route';
import * as systemOne from './systemone/route';
import * as transcriptionModels from './transcription-models/route';
import * as autoRoutingDeniedModels from './internal/auto-routing/denied-models/route';
import { handleAutoRoutingDeniedModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/auto-routing-denied-models';
import { handleEmbeddingModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/embedding-models';
import { handleEmbeddingsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/embeddings';
import { handleModelEndpointsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-endpoints';
import { handleModelValidationRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { handleModelsByProviderRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/models-by-provider';
import { handleModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { handleOrganizationModelValidationRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-model-validation';
import { handleOrganizationModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-models';
import { handleGatewayProfileRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/profile';
import { handleProvidersRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/providers';
import { handleTranscriptionModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/transcription-models';
import { handleAudioTranscriptionsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/audio-transcriptions';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  UPSTREAM_POST_RESPONSE_HEADROOM_MS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';

describe('ai-gateway route facades', () => {
  test.each([
    ['embeddings', embeddings.POST, handleEmbeddingsRequest],
    ['embedding-models', embeddingModels.GET, handleEmbeddingModelsRequest],
    ['embedding-models HEAD', embeddingModels.HEAD, handleEmbeddingModelsRequest],
    ['models/[provider]/[model]/endpoints', modelEndpoints.GET, handleModelEndpointsRequest],
    ['models/[provider]/[model]/endpoints HEAD', modelEndpoints.HEAD, handleModelEndpointsRequest],
    ['models/validate', modelValidation.POST, handleModelValidationRequest],
    [
      'organizations/[id]/models/validate',
      organizationModelValidation.POST,
      handleOrganizationModelValidationRequest,
    ],
    [
      'internal/auto-routing/denied-models',
      autoRoutingDeniedModels.POST,
      handleAutoRoutingDeniedModelsRequest,
    ],
  ])('%s exports the implementation handler by identity', (_route, routeHandler, handler) => {
    expect(routeHandler).toBe(handler);
  });

  test.each<[string, unknown, unknown]>([
    ['[...path]', llmProxy.POST, handleLlmProxyRequest],
    ['[...path] GET', llmProxy.GET, handleOrganizationModelsRequest],
    ['v1beta/[...path]', llmProxyV1beta.POST, handleLlmProxyRequest],
    ['isolated/[...path]', isolatedInference.POST, handleLlmProxyRequest],
    ['audio/transcriptions', audioTranscriptions.POST, handleAudioTranscriptionsRequest],
    ['models', models.GET, handleModelsRequest],
    ['models HEAD', models.HEAD, handleModelsRequest],
    ['models-by-provider', modelsByProvider.GET, handleModelsByProviderRequest],
    ['models-by-provider HEAD', modelsByProvider.HEAD, handleModelsByProviderRequest],
    ['profile', profile.GET, handleGatewayProfileRequest],
    ['providers', providers.GET, handleProvidersRequest],
    ['providers HEAD', providers.HEAD, handleProvidersRequest],
    ['transcription-models', transcriptionModels.GET, handleTranscriptionModelsRequest],
    ['transcription-models HEAD', transcriptionModels.HEAD, handleTranscriptionModelsRequest],
  ])(
    '%s wraps the implementation handler with its timing pattern',
    (_route, routeHandler, handler) => {
      expect(typeof routeHandler).toBe('function');
      expect(routeHandler).not.toBe(handler);
    }
  );

  test.each([
    ['[...path]', llmProxy.maxDuration, 1800],
    ['v1beta/[...path]', llmProxyV1beta.maxDuration, 1800],
    ['isolated/[...path]', isolatedInference.maxDuration, 1800],
    ['audio/transcriptions', audioTranscriptions.maxDuration, 1800],
    ['embeddings', embeddings.maxDuration, 1800],
    ['systemone', systemOne.maxDuration, 1800],
  ])('%s keeps its route duration limit', (_route, maxDuration, expected) => {
    expect(maxDuration).toBe(expected);
  });

  test.each([
    ['[...path]', llmProxy.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['v1beta/[...path]', llmProxyV1beta.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['isolated/[...path]', isolatedInference.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['audio/transcriptions', audioTranscriptions.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['embeddings', embeddings.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['systemone', systemOne.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
  ])(
    '%s leaves the post-response headroom after its upstream budget',
    (_route, maxDuration, upstreamBudgetMs) => {
      expect(upstreamBudgetMs + UPSTREAM_POST_RESPONSE_HEADROOM_MS).toBeLessThanOrEqual(
        maxDuration * 1000
      );
    }
  );

  describe('[...path] GET routing', () => {
    const mockOrganizationModels = jest.mocked(handleOrganizationModelsRequest);
    const gatewayRequest = (pathname: string) =>
      new NextRequest(`https://ai-gateway.kilo.ai${pathname}`);

    beforeEach(() => {
      mockOrganizationModels.mockReset();
      mockOrganizationModels.mockImplementation(async () =>
        NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      );
    });

    test.each([
      [
        'lowercase UUID',
        '/api/v1/organizations/0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e/models',
        '0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e',
      ],
      [
        'uppercase UUID',
        '/api/v1/organizations/0F5B1D1C-7E0E-4C3D-9F6A-2B1F4A8C9D0E/models',
        '0F5B1D1C-7E0E-4C3D-9F6A-2B1F4A8C9D0E',
      ],
      ['trailing slash', '/api/v1/organizations/org-1/models/', 'org-1'],
      ['percent-encoded segment', '/api/v1/organizations/org%2Dencoded/models', 'org-encoded'],
    ])('%s routes through the organization models handler', async (_name, pathname, id) => {
      const request = gatewayRequest(pathname);

      const response = await llmProxy.GET(request);

      expect(response.status).toBe(401);
      expect(mockOrganizationModels).toHaveBeenCalledTimes(1);
      const [receivedRequest, context] = mockOrganizationModels.mock.calls[0];
      expect(receivedRequest).toBe(request);
      await expect(context.params).resolves.toEqual({ id });
    });

    test.each([
      '/api/v1/organizations/0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e/models/validate',
      '/api/v1/organizations/0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e/models/extra',
      '/api/v1/chat/completions',
    ])('%s returns the bare 405 of a missing method', async pathname => {
      const response = await llmProxy.GET(gatewayRequest(pathname));

      expect(response.status).toBe(405);
      expect(await response.text()).toBe('');
      expect(response.headers.get('allow')).toBeNull();
      expect(mockOrganizationModels).not.toHaveBeenCalled();
    });

    test('POST /api/v1/organizations/:id/models returns bare 405 without proxying', async () => {
      const response = await llmProxy.POST(
        new NextRequest(
          'https://ai-gateway.kilo.ai/api/v1/organizations/0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e/models',
          { method: 'POST' }
        )
      );

      expect(response.status).toBe(405);
      expect(await response.text()).toBe('');
      expect(response.headers.get('allow')).toBeNull();
      expect(mockOrganizationModels).not.toHaveBeenCalled();
    });

    test('malformed percent-encoding returns 400 without calling the handler', async () => {
      const response = await llmProxy.GET(gatewayRequest('/api/v1/organizations/%E0%A4%A/models'));

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid organization ID' });
      expect(mockOrganizationModels).not.toHaveBeenCalled();
    });

    test('logs the organization models route timing line', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        TRPC_TIMING_FAILURE_SAMPLE_RATE: '1',
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const response = await llmProxy.GET(
          gatewayRequest('/api/v1/organizations/0f5b1d1c-7e0e-4c3d-9f6a-2b1f4a8c9d0e/models')
        );

        expect(response.status).toBe(401);
        const lines = log.mock.calls
          .map(([line]) => {
            try {
              return JSON.parse(String(line)) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .filter((line): line is Record<string, unknown> => line?.type === 'api_timing');
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({
          type: 'api_timing',
          surface: 'rest',
          route: '/api/v1/organizations/[id]/models',
          method: 'GET',
          status: 401,
        });
      } finally {
        log.mockRestore();
        env.restore();
      }
    });
  });

  test("ordinary and isolated inference facades refuse each other's paths", async () => {
    const plain = '/api/v1/chat/completions';
    const isolated = '/api/v1/isolated/chat/completions';
    const request = (path: string) =>
      new Request(`https://ai-gateway.kilo.ai${path}`, { method: 'POST' });
    expect((await llmProxy.POST(request(isolated))).status).toBe(400);
    expect((await isolatedInference.POST(request(plain))).status).toBe(400);
    expect((await isolatedInference.POST(request(`${isolated}?stream=true`))).status).toBe(400);
  });
});
